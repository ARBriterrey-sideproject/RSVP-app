/**
 * Opt-in web push (Firebase Cloud Messaging): poll results, and song requests
 * opening for an event. A guest is asked first, on the RSVP done screen and on
 * Today/Upcoming, and changes their mind from the bell in the app header
 * (src/components/push/). Nothing is sent to anyone who didn't say yes.
 *
 * Collections, both sealed to every client in firestore.rules — these
 * functions are the only readers and writers, so no token ever sits in a
 * guest-readable document:
 *
 *   pushSubscriptions/{uid}  { tokens, prefs: {polls, songs, photos}, locale, tier?, updatedAt }
 *                            tokens: FCM registration tokens, deduped, newest
 *                            last, at most MAX_TOKENS_PER_UID. A token lives
 *                            under one uid only: saving it under a new uid
 *                            (anonymous → phone-verified) takes it off the old.
 *                            tier: the invite the guest was on when they saved,
 *                            absent if their device couldn't tell.
 *   notificationLog/{key}    { kind, ..., recipients, sent, failed, pruned }
 *                            One row per notification, created with .create()
 *                            *before* sending. A retried trigger or two
 *                            overlapping schedule runs find it there and send
 *                            nothing: a missed ping is better than a double one.
 *                            A song ping that reached nobody at all gives its
 *                            row back, so the next run can try again.
 *
 * Messages are data-only. public/sw.js turns each into a notification (title,
 * body, the app icon, a deep link it opens or focuses on click), so the copy
 * and the link are decided here and the service worker stays dumb.
 *
 * Who can subscribe: any signed-in account, anonymous included — poll voters
 * and photo uploaders sign in anonymously and never verify a number.
 *
 * A ping never mentions something the guest's invite leaves out. The tier on
 * their reply decides which events they hear about, else the tier saved with
 * the subscription, and the link carries it (`/polls?tier=w`), because /polls
 * trusts the link. With neither (a walk-in from the venue QR, who never had an
 * invite link) they hear about everything and get a bare link.
 *
 * ── Photos of you (not built) ─────────────────────────────────────────────
 * `prefs.photos` is stored (always false today; the toggle is hidden) so the
 * third notification can be added without a migration. Selfies are never
 * stored, so sending it means first deciding to remember which indexed faces
 * belong to which guest — a privacy call the owner hasn't made. When it is
 * made, the sender is: resolve the matching uids, then
 *   const subs = (await loadSubscribers("photos")).filter((s) => uids.has(s.uid));
 *   sendToSubscribers(subs, (sub) => payload, transport)
 * behind a notificationLog key per (uid, photo batch), and show the third
 * toggle in PushBell. No face logic lives here. See docs/Push_Notifications.md.
 */

import { createHash } from "node:crypto";
import { FieldValue, type DocumentData, type Firestore } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";
import { onDocumentUpdated } from "firebase-functions/v2/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { logger } from "firebase-functions/v2";
import {
  ENFORCE_APP_CHECK,
  EVENT_START_TIMES,
  REGION,
  SONG_REQUEST_CUTOFF_MS,
  SONG_REQUEST_EVENT_ID,
  assert,
  db,
  effectiveHiddenIds,
  rejectDjIfGuestOff,
  rejectPhotographer,
} from "./shared";
import {
  isPushLocale,
  pollResultsText,
  songsOpenText,
  type PushLocale,
} from "./pushCatalogue";
import { isTier, tierHref, tierIncludes, type Tier } from "./tiers";

export const PUSH_TYPES = ["polls", "songs", "photos"] as const;
export type PushType = (typeof PUSH_TYPES)[number];
export type PushPrefs = Record<PushType, boolean>;

export const MAX_TOKENS_PER_UID = 5;
/** sendEachForMulticast's own ceiling. */
export const FCM_BATCH_SIZE = 500;

/**
 * FCM registration tokens are opaque, but they are always URL-safe base64
 * plus ":" — typically ~160 characters. The bound is generous; the shape check
 * is what keeps arbitrary strings out of the collection.
 */
const TOKEN_SHAPE = /^[A-Za-z0-9_:.-]{20,1024}$/;

/**
 * Send results that mean "this token is dead": remove it. Not
 * `invalid-argument`: FCM says that about a malformed *message* too, and one
 * bad payload would then delete every subscription it was sent to.
 */
export const PRUNE_CODES: ReadonlySet<string> = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
]);

/** FCM refused the message as sent. Logged as our mistake; never prunes. */
const MESSAGE_REJECTED_CODE = "messaging/invalid-argument";

/** Song-request ping goes out once now falls in [start − 3 h, start − cutoff). */
export const SONG_NOTIFY_LEAD_MS = 3 * 60 * 60 * 1000;

/**
 * Events whose queue takes requests. submitSongRequest refuses every event but
 * the Sangeet, so announcing "song requests are open" for any other would send
 * guests to a queue that turns them away.
 */
export const SONG_REQUEST_EVENT_IDS: readonly string[] = [SONG_REQUEST_EVENT_ID];

const POLL_TTL_SECONDS = 6 * 60 * 60;

/**
 * How long guests keep the live screens after the last event ends. Mirrors
 * WEDDING_WINDOW_GRACE_MS in src/content/wedding.ts.
 */
const WEDDING_WINDOW_GRACE_MS = 6 * 60 * 60 * 1000;

export const SUBSCRIPTIONS = "pushSubscriptions";
export const NOTIFICATION_LOG = "notificationLog";

// ── Transport ──────────────────────────────────────────────────────────────

export interface PushPayload {
  title: string;
  body: string;
  /** Same-origin path the notification opens, e.g. "/polls?tier=w". */
  link: string;
  /** A notification with the same tag replaces the last one. */
  tag: string;
  /** How long FCM keeps trying a phone that's offline. */
  ttlSeconds: number;
}

export interface PushResult {
  ok: boolean;
  /** FCM error code when !ok, e.g. "messaging/registration-token-not-registered". */
  code?: string;
}

/**
 * The one seam between "who gets what" and FCM. The emulator has no FCM, so
 * tests hand in their own; the emulator itself gets FakePushTransport.
 */
export interface PushTransport {
  /** One data-only message to at most FCM_BATCH_SIZE tokens. One result per token, in order. */
  send(tokens: string[], payload: PushPayload): Promise<PushResult[]>;
}

export const fcmTransport: PushTransport = {
  async send(tokens, payload) {
    const response = await getMessaging().sendEachForMulticast({
      tokens,
      // Data-only: no `notification` block, so the browser never draws one on
      // its own and the service worker's `push` handler always decides.
      data: {
        title: payload.title,
        body: payload.body,
        link: payload.link,
        tag: payload.tag,
      },
      webpush: {
        headers: { TTL: String(payload.ttlSeconds), Urgency: "high" },
      },
    });
    return response.responses.map((r) =>
      r.success ? { ok: true } : { ok: false, code: r.error?.code }
    );
  },
};

/** A short, one-way tag for a token: safe to store or compare, useless to send to. */
export function tokenTag(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 12);
}

export const FAKE_PUSH_OUTBOX = "_fakePushOutbox";

/**
 * Under the Functions emulator, which must stay offline (the `demo-` project
 * rule): each send is written to `_fakePushOutbox` instead — token *tags*, not
 * tokens, plus the payload. Tokens starting "dead-" fail the way FCM fails a
 * stale token (pruned), and "bad-" the way it refuses a message (kept).
 * Never used in production.
 */
export class FakePushTransport implements PushTransport {
  constructor(private readonly firestore: Firestore) {}

  async send(tokens: string[], payload: PushPayload): Promise<PushResult[]> {
    const results = tokens.map((token): PushResult => {
      if (token.startsWith("dead-")) {
        return { ok: false, code: "messaging/registration-token-not-registered" };
      }
      if (token.startsWith("bad-")) return { ok: false, code: "messaging/invalid-argument" };
      return { ok: true };
    });
    await this.firestore.collection(FAKE_PUSH_OUTBOX).add({
      tokenTags: tokens.filter((_, i) => results[i].ok).map(tokenTag),
      ...payload,
      createdAt: FieldValue.serverTimestamp(),
    });
    return results;
  }
}

function defaultTransport(): PushTransport {
  return process.env.FUNCTIONS_EMULATOR === "true" ? new FakePushTransport(db) : fcmTransport;
}

// ── Subscribers ────────────────────────────────────────────────────────────

export interface Subscriber {
  uid: string;
  tokens: string[];
  prefs: PushPrefs;
  locale: PushLocale;
  /** The invite saved with the subscription. Only counts until they reply. */
  savedTier: Tier | null;
}

export function parseSubscriber(uid: string, data: DocumentData | undefined): Subscriber | null {
  if (!data) return null;
  const tokens = Array.isArray(data.tokens)
    ? data.tokens.filter((t): t is string => typeof t === "string" && TOKEN_SHAPE.test(t))
    : [];
  if (tokens.length === 0) return null;
  const raw = (data.prefs ?? {}) as Record<string, unknown>;
  const prefs = Object.fromEntries(PUSH_TYPES.map((type) => [type, raw[type] === true])) as PushPrefs;
  return {
    uid,
    tokens,
    prefs,
    locale: isPushLocale(data.locale) ? data.locale : "en",
    savedTier: isTier(data.tier) ? data.tier : null,
  };
}

/** Everyone who said yes to `type`, with at least one live token. */
export async function loadSubscribers(type: PushType): Promise<Subscriber[]> {
  const snap = await db.collection(SUBSCRIPTIONS).where(`prefs.${type}`, "==", true).get();
  return snap.docs
    .map((doc) => parseSubscriber(doc.id, doc.data()))
    .filter((s): s is Subscriber => s !== null && s.prefs[type]);
}

/** A subscriber matched to the invite they're on, null when nothing says which. */
export interface Recipient extends Subscriber {
  tier: Tier | null;
}

/** Each subscriber's reply, null where there is none. */
async function loadReplies(uids: readonly string[]): Promise<Map<string, DocumentData | null>> {
  const replies = new Map<string, DocumentData | null>();
  for (let i = 0; i < uids.length; i += 300) {
    const refs = uids.slice(i, i + 300).map((uid) => db.collection("rsvps").doc(uid));
    if (refs.length === 0) continue;
    const snaps = await db.getAll(...refs);
    for (const snap of snaps) replies.set(snap.id, snap.exists ? snap.data() ?? null : null);
  }
  return replies;
}

/** Their own reply always decides; the saved invite only stands in for a missing one. */
function tierOf(sub: Subscriber, reply: DocumentData | null | undefined): Tier | null {
  if (!reply) return sub.savedTier;
  return isTier(reply.tier) ? reply.tier : null;
}

function attendanceOf(reply: DocumentData): Record<string, unknown> {
  return (reply.perEventAttendance ?? {}) as Record<string, unknown>;
}

// ── Sending ────────────────────────────────────────────────────────────────

export interface SendSummary {
  recipients: number;
  tokens: number;
  sent: number;
  failed: number;
  pruned: number;
  /** Of `failed`: FCM refused the message itself. A bug on our side. */
  rejected: number;
  /** Of `failed`: in a batch that threw, so some may have gone out after all. */
  uncertain: number;
}

/**
 * Sends each subscriber's payload to every one of their tokens, in batches of
 * FCM_BATCH_SIZE; removes the tokens FCM says are dead. Subscribers whose
 * payload is the same (same language, same link) share a batch. A batch that
 * throws (FCM down) counts as failed and the rest still go. Tokens are never
 * logged.
 */
export async function sendToSubscribers<S extends Subscriber>(
  subscribers: readonly S[],
  build: (subscriber: S) => PushPayload,
  transport: PushTransport
): Promise<SendSummary> {
  const groups = new Map<string, { payload: PushPayload; targets: { uid: string; token: string }[] }>();
  const seen = new Set<string>();
  for (const sub of subscribers) {
    const payload = build(sub);
    const key = JSON.stringify(payload);
    const group = groups.get(key) ?? { payload, targets: [] };
    groups.set(key, group);
    for (const token of sub.tokens) {
      if (seen.has(token)) continue;
      seen.add(token);
      group.targets.push({ uid: sub.uid, token });
    }
  }

  const summary: SendSummary = {
    recipients: subscribers.length,
    tokens: seen.size,
    sent: 0,
    failed: 0,
    pruned: 0,
    rejected: 0,
    uncertain: 0,
  };
  const dead = new Map<string, string[]>();
  const failures: Record<string, number> = {};

  for (const { payload, targets } of groups.values()) {
    for (let i = 0; i < targets.length; i += FCM_BATCH_SIZE) {
      const batch = targets.slice(i, i + FCM_BATCH_SIZE);
      let results: PushResult[];
      try {
        results = await transport.send(
          batch.map((t) => t.token),
          payload
        );
      } catch (error) {
        logger.error("push: batch failed", {
          tag: payload.tag,
          size: batch.length,
          error: String(error),
        });
        summary.failed += batch.length;
        summary.uncertain += batch.length;
        continue;
      }
      batch.forEach((target, index) => {
        const result = results[index];
        if (result?.ok) {
          summary.sent += 1;
          return;
        }
        const code = result?.code ?? "unknown";
        summary.failed += 1;
        failures[code] = (failures[code] ?? 0) + 1;
        if (code === MESSAGE_REJECTED_CODE) summary.rejected += 1;
        if (PRUNE_CODES.has(code)) {
          dead.set(target.uid, [...(dead.get(target.uid) ?? []), target.token]);
        }
      });
    }
  }

  const tag = groups.values().next().value?.payload.tag;
  if (summary.rejected > 0) {
    logger.error("push: FCM rejected the message, not the tokens; none removed for it", {
      tag,
      rejected: summary.rejected,
      tokens: summary.tokens,
    });
  }
  if (Object.keys(failures).length > 0) logger.warn("push: failures by code", { tag, failures });

  for (const [uid, tokens] of dead) {
    summary.pruned += tokens.length;
    await removeTokens(uid, tokens);
  }
  return summary;
}

/** Takes tokens off one subscriber; deletes the doc once none are left. */
async function removeTokens(uid: string, tokens: readonly string[]): Promise<void> {
  const ref = db.collection(SUBSCRIPTIONS).doc(uid);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const current = (snap.get("tokens") as unknown[] | undefined) ?? [];
    const left = current.filter((t) => typeof t === "string" && !tokens.includes(t));
    if (left.length === 0) tx.delete(ref);
    else tx.update(ref, { tokens: left });
  });
}

/**
 * Claims a notification: true the first time for `key`, false ever after.
 * `.create()` fails on an existing doc, so two runs can't both win.
 */
async function claim(key: string, fields: Record<string, unknown>): Promise<boolean> {
  try {
    await db
      .collection(NOTIFICATION_LOG)
      .doc(key)
      .create({ ...fields, createdAt: FieldValue.serverTimestamp() });
    return true;
  } catch (error) {
    // gRPC ALREADY_EXISTS. Anything else is a real failure and should surface.
    if ((error as { code?: unknown }).code === 6) return false;
    throw error;
  }
}

async function record(key: string, summary: SendSummary): Promise<void> {
  await db.collection(NOTIFICATION_LOG).doc(key).update({ ...summary });
}

/** Gives a claim back, so a later run can send it. */
async function release(key: string): Promise<void> {
  await db.collection(NOTIFICATION_LOG).doc(key).delete();
}

/** FCM answered for every token and accepted none: sending again can't double up. */
function reachedNobody(summary: SendSummary): boolean {
  return summary.sent === 0 && summary.uncertain === 0;
}

// ── Poll results ───────────────────────────────────────────────────────────

/**
 * A poll's results came out: it was open and now it's closed. A poll staff
 * close before it ever opened has no results to announce.
 */
export function pollJustClosed(before: DocumentData | undefined, after: DocumentData | undefined): boolean {
  return before?.status === "open" && after?.status === "closed";
}

/** A Firestore Timestamp's millis, duck-typed so any SDK copy's Timestamp counts. */
function millisOf(value: unknown): number | null {
  const toMillis = (value as { toMillis?: unknown } | null)?.toMillis;
  return typeof toMillis === "function" ? (toMillis.call(value) as number) : null;
}

/**
 * When /polls stops being the live page (`isWeddingLive` on the client): the
 * last visible event's end, as the couple last set it, plus the grace period.
 */
export function guestWindowEndMs(live: DocumentData): number {
  const hidden = effectiveHiddenIds(live.hiddenEventIds);
  const events = live.events as Record<string, { endsAt?: unknown } | undefined> | undefined;
  const ends = Object.keys(EVENT_START_TIMES)
    .filter((id) => !hidden.includes(id))
    .map((id) => {
      const saved = events?.[id]?.endsAt;
      return Date.parse(typeof saved === "string" ? saved : EVENT_START_TIMES[id].endsAt);
    });
  return Math.max(...ends) + WEDDING_WINDOW_GRACE_MS;
}

/**
 * Who hears a poll's results: the polls subscribers /polls would show it to.
 * That page lists the polls of the events on the guest's invite, and shows a
 * guest who declined every ceremony a note instead of any poll (isRemoteGuest
 * in src/lib/guest/remote.ts). With no reply it goes by the invite link alone.
 */
export function pollRecipients(
  subscribers: readonly Subscriber[],
  replies: ReadonlyMap<string, DocumentData | null>,
  eventId: string
): Recipient[] {
  const recipients: Recipient[] = [];
  for (const sub of subscribers) {
    if (!sub.prefs.polls) continue;
    const reply = replies.get(sub.uid);
    const tier = tierOf(sub, reply);
    if (!tierIncludes(tier, eventId)) continue;
    if (reply) {
      const answers = Object.values(attendanceOf(reply));
      if (answers.length > 0 && answers.every((answer) => answer === false)) continue;
    }
    recipients.push({ ...sub, tier });
  }
  return recipients;
}

/**
 * Notify the guests who can see a poll that it closed. Once per close: the key
 * carries the close time, so a reopened and re-closed poll announces again.
 *
 * Skipped when nobody could see any results: the poll is on a hidden event or
 * none (/polls leaves it out), nobody voted, or it was closed after the
 * wedding, when /polls is locked again. The other end of that window isn't
 * checked. Before the wedding guests can't reach /polls to vote, so the
 * no-votes rule covers it, and a preview deployment, where the page is always
 * live, can still be used to test a real ping.
 */
export async function notifyPollClosed(
  pollId: string,
  before: DocumentData | undefined,
  after: DocumentData | undefined,
  fallbackCloseMs: number,
  transport: PushTransport = defaultTransport()
): Promise<SendSummary | null> {
  if (!pollJustClosed(before, after)) return null;
  const question = typeof after?.question === "string" ? after.question.trim() : "";
  const eventId = after?.eventId;
  if (!question || typeof eventId !== "string") return null;
  if (after?.voteCount === 0) return null;

  const live = (await db.collection("config").doc("live").get()).data() ?? {};
  if (effectiveHiddenIds(live.hiddenEventIds).includes(eventId)) return null;
  const closedAtMs = millisOf(after?.closedAt) ?? fallbackCloseMs;
  if (closedAtMs > guestWindowEndMs(live)) return null;

  const subscribers = await loadSubscribers("polls");
  const replies = await loadReplies(subscribers.map((s) => s.uid));
  const recipients = pollRecipients(subscribers, replies, eventId);
  if (recipients.length === 0) return null;

  const key = `polls_${pollId}_${closedAtMs}`;
  if (!(await claim(key, { kind: "polls", pollId }))) return null;

  const summary = await sendToSubscribers(
    recipients,
    ({ locale, tier }) => ({
      ...pollResultsText(locale, question),
      link: tierHref("/polls", tier),
      tag: `poll-${pollId}`,
      ttlSeconds: POLL_TTL_SECONDS,
    }),
    transport
  );
  await record(key, summary);
  return summary;
}

export const notifyPollResults = onDocumentUpdated(
  // Firestore triggers run where the database lives; asia-south1, same as
  // the callables (see FIRESTORE_TRIGGER_REGION in galleryExtras.ts).
  { document: "polls/{pollId}", region: REGION },
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!pollJustClosed(before, after)) return;
    const fallback = event.data?.after.updateTime?.toMillis() ?? Date.parse(event.time);
    try {
      const summary = await notifyPollClosed(event.params.pollId, before, after, fallback);
      if (summary) logger.info("push: poll results", { pollId: event.params.pollId, ...summary });
    } catch (error) {
      logger.error("push: poll results failed", { pollId: event.params.pollId, error: String(error) });
    }
  }
);

// ── Song requests opening ──────────────────────────────────────────────────

export interface SongEventDue {
  eventId: string;
  /** The overlay-adjusted start, as stored. */
  startsAt: string;
  startsAtMs: number;
  cutoffMs: number;
}

/**
 * The start time guests see: config/live's `events.{id}.startsAt` when the
 * couple moved it, else the compiled one — the same source as songQueueOpen
 * in index.ts.
 */
export function overlayStartsAt(live: DocumentData, eventId: string): string {
  const events = live.events as Record<string, { startsAt?: unknown } | undefined> | undefined;
  const saved = events?.[eventId]?.startsAt;
  return typeof saved === "string" ? saved : EVENT_START_TIMES[eventId].startsAt;
}

/**
 * Song events whose ping is due now: taking requests, not hidden, queue not
 * switched off on the dashboard, and now in [start − 3 h, start − cutoff).
 */
export function songEventsDue(
  live: DocumentData,
  nowMs: number,
  eventIds: readonly string[] = SONG_REQUEST_EVENT_IDS
): SongEventDue[] {
  const hidden = effectiveHiddenIds(live.hiddenEventIds);
  const queueOff: unknown[] = Array.isArray(live.songQueueOffEventIds) ? live.songQueueOffEventIds : [];
  const due: SongEventDue[] = [];
  for (const eventId of eventIds) {
    if (!Object.prototype.hasOwnProperty.call(EVENT_START_TIMES, eventId)) continue;
    if (hidden.includes(eventId) || queueOff.includes(eventId)) continue;
    const startsAt = overlayStartsAt(live, eventId);
    const startsAtMs = Date.parse(startsAt);
    if (Number.isNaN(startsAtMs)) continue;
    const cutoffMs = startsAtMs - SONG_REQUEST_CUTOFF_MS;
    if (nowMs >= startsAtMs - SONG_NOTIFY_LEAD_MS && nowMs < cutoffMs) {
      due.push({ eventId, startsAt, startsAtMs, cutoffMs });
    }
  }
  return due;
}

/**
 * Who hears that an event's song requests are open: songs subscribers coming
 * to it per their reply, plus subscribers with no reply at all, who can use the
 * queue without an RSVP. Nobody whose invite leaves the event out, replied or
 * not, and nobody whose reply says no to it.
 */
export function songRecipients(
  subscribers: readonly Subscriber[],
  replies: ReadonlyMap<string, DocumentData | null>,
  eventId: string
): Recipient[] {
  const recipients: Recipient[] = [];
  for (const sub of subscribers) {
    if (!sub.prefs.songs) continue;
    const reply = replies.get(sub.uid);
    const tier = tierOf(sub, reply);
    if (!tierIncludes(tier, eventId)) continue;
    if (reply && attendanceOf(reply)[eventId] !== true) continue;
    recipients.push({ ...sub, tier });
  }
  return recipients;
}

export interface SongRunResult {
  eventId: string;
  key: string;
  summary: SendSummary | null;
}

/**
 * The scheduled job's body, callable directly from tests (there's no Pub/Sub
 * emulator). The dedupe key carries the start time, so a rescheduled event
 * announces again at its new time.
 */
export async function runSongRequestNotifications(
  nowMs: number,
  transport: PushTransport = defaultTransport()
): Promise<SongRunResult[]> {
  const live = (await db.collection("config").doc("live").get()).data() ?? {};
  const due = songEventsDue(live, nowMs);
  if (due.length === 0) return [];

  const subscribers = await loadSubscribers("songs");
  const replies = await loadReplies(subscribers.map((s) => s.uid));
  const results: SongRunResult[] = [];

  for (const event of due) {
    const key = `songs_${event.eventId}_${event.startsAtMs}`;
    const recipients = songRecipients(subscribers, replies, event.eventId);
    // Nobody to tell yet: don't claim, so someone subscribing in the next few
    // minutes of the window still hears.
    if (recipients.length === 0) {
      results.push({ eventId: event.eventId, key, summary: null });
      continue;
    }
    if (!(await claim(key, { kind: "songs", eventId: event.eventId, startsAt: event.startsAt }))) {
      results.push({ eventId: event.eventId, key, summary: null });
      continue;
    }
    const ttlSeconds = Math.max(60, Math.floor((event.cutoffMs - nowMs) / 1000));
    const summary = await sendToSubscribers(
      recipients,
      ({ locale, tier }) => ({
        ...songsOpenText(locale, event.eventId, event.cutoffMs),
        link: tierHref("/today", tier),
        tag: `songs-${event.eventId}`,
        ttlSeconds,
      }),
      transport
    );
    // Nobody got it (FCM off, a permission missing): the window is hours long,
    // so give the claim back and let the next run try. Not when a batch threw:
    // part of it may have gone out.
    if (reachedNobody(summary)) await release(key);
    else await record(key, summary);
    results.push({ eventId: event.eventId, key, summary });
  }
  return results;
}

export const notifySongRequestsOpen = onSchedule(
  { region: REGION, schedule: "every 5 minutes", timeZone: "Asia/Kolkata" },
  async () => {
    const results = await runSongRequestNotifications(Date.now());
    for (const { eventId, summary } of results) {
      if (summary) logger.info("push: song requests open", { eventId, ...summary });
    }
  }
);

// ── Callables ──────────────────────────────────────────────────────────────

function parseToken(value: unknown): string {
  assert(typeof value === "string" && TOKEN_SHAPE.test(value), "token is not a push token");
  return value as string;
}

function parsePrefs(value: unknown): PushPrefs {
  assert(typeof value === "object" && value !== null && !Array.isArray(value), "prefs must be an object");
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    assert((PUSH_TYPES as readonly string[]).includes(key), `prefs.${key} is not a notification type`);
  }
  assert(typeof raw.polls === "boolean", "prefs.polls must be a boolean");
  assert(typeof raw.songs === "boolean", "prefs.songs must be a boolean");
  // Hidden in the app until photos-of-you is decided; absent means off.
  assert(raw.photos === undefined || typeof raw.photos === "boolean", "prefs.photos must be a boolean");
  return { polls: raw.polls as boolean, songs: raw.songs as boolean, photos: raw.photos === true };
}

/**
 * Saves this device's token and the guest's choices under their uid. Any
 * signed-in account, anonymous included. The token moves off any other uid it
 * was saved under, so one phone never hears the same thing twice after its
 * guest verifies a number.
 *
 * `tier` is the invite the guest is on, sent only when their device knows it.
 * A save without one keeps the one already stored. Client-claimed, so it can
 * only ever choose which pings they get; submitRsvp never reads it.
 */
export const savePushSubscription = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "Sign in first.");
    rejectPhotographer(request.auth);
    await rejectDjIfGuestOff(request.auth);

    const { token: rawToken, prefs: rawPrefs, locale, tier } = (request.data ?? {}) as {
      token?: unknown;
      prefs?: unknown;
      locale?: unknown;
      tier?: unknown;
    };
    const token = parseToken(rawToken);
    const prefs = parsePrefs(rawPrefs);
    assert(isPushLocale(locale), "locale must be en, hi, kn or or");
    const claimedTier = tier ?? null;
    assert(claimedTier === null || isTier(claimedTier), "tier is not a recognised invite tier");

    const ref = db.collection(SUBSCRIPTIONS).doc(uid);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = ((snap.get("tokens") as unknown[] | undefined) ?? []).filter(
        (t): t is string => typeof t === "string" && t !== token
      );
      const tokens = [...current, token].slice(-MAX_TOKENS_PER_UID);
      const knownTier = claimedTier ?? (snap.get("tier") as unknown);
      tx.set(ref, {
        tokens,
        prefs,
        locale,
        ...(isTier(knownTier) ? { tier: knownTier } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      });
    });

    const elsewhere = await db.collection(SUBSCRIPTIONS).where("tokens", "array-contains", token).get();
    await Promise.all(
      elsewhere.docs.filter((doc) => doc.id !== uid).map((doc) => removeTokens(doc.id, [token]))
    );

    return { ok: true };
  }
);

/** Takes this device off the caller's subscription; the doc goes when its last token does. */
export const removePushSubscription = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "Sign in first.");
    const { token: rawToken } = (request.data ?? {}) as { token?: unknown };
    const token = parseToken(rawToken);
    await removeTokens(uid, [token]);
    return { ok: true };
  }
);
