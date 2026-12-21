import { createRequire } from "node:module";
import path from "node:path";
import { createHash } from "node:crypto";
import type { DocumentData } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { adminDb, callFunction, forgedToken, freshUid } from "./env";

/**
 * Push notifications (functions/src/notifications.ts).
 *
 * The callables are hit over HTTP on the Functions emulator like every other
 * hostile-case suite. The senders — the poll trigger's body and the scheduled
 * song job — are loaded from the compiled functions and run in this process
 * with a recording transport in place of FCM (the emulator has none), the
 * same way cameraRelay.test.ts runs its scheduled job. One test closes a real
 * poll through the emulator to prove the trigger is wired, reading what the
 * emulator's FakePushTransport recorded.
 */

const functionsRequire = createRequire(
  path.join(__dirname, "..", "..", "functions", "package.json")
);
type NotificationsLib = typeof import("../../functions/src/notifications");
const lib = () => functionsRequire("./lib/notifications.js") as NotificationsLib;

const ANON = { firebase: { sign_in_provider: "anonymous", identities: {} } };
const PHONE = (phone: string) => ({
  phone_number: phone,
  firebase: { sign_in_provider: "phone", identities: {} },
});

/** A plausible FCM token: URL-safe base64 with a colon, ~160 chars. */
function fcmToken(label: string): string {
  const body = createHash("sha256").update(label).digest("base64url");
  return `${label}:APA91b${body}${body}${body}`.slice(0, 163);
}

const SUBS = "pushSubscriptions";
const LOG = "notificationLog";
const OUTBOX = "_fakePushOutbox";

async function clear(collection: string) {
  const snap = await adminDb().collection(collection).get();
  await Promise.all(snap.docs.map((doc) => doc.ref.delete()));
}

async function subscription(uid: string) {
  return (await adminDb().collection(SUBS).doc(uid).get()).data();
}

/** Seeds a subscription directly, bypassing the callable. */
async function seedSub(
  uid: string,
  tokens: string[],
  prefs: { polls?: boolean; songs?: boolean; photos?: boolean },
  locale = "en"
) {
  await adminDb()
    .collection(SUBS)
    .doc(uid)
    .set({
      tokens,
      prefs: { polls: false, songs: false, photos: false, ...prefs },
      locale,
      updatedAt: new Date(),
    });
}

async function seedReply(uid: string, perEventAttendance: Record<string, boolean>) {
  await adminDb().collection("rsvps").doc(uid).set({ ownerUid: uid, tier: "full", perEventAttendance });
}

interface Call {
  tokens: string[];
  payload: { title: string; body: string; link: string; tag: string; ttlSeconds: number };
}

/** Stands in for FCM: records every batch, fails the tokens it's told to. */
class RecordingTransport {
  calls: Call[] = [];
  constructor(private readonly failures: Record<string, string> = {}) {}
  async send(tokens: string[], payload: Call["payload"]) {
    this.calls.push({ tokens: [...tokens], payload });
    return tokens.map((token) =>
      this.failures[token] ? { ok: false, code: this.failures[token] } : { ok: true }
    );
  }
  tokens(): string[] {
    return this.calls.flatMap((call) => call.tokens).sort();
  }
}

// config/live is shared with the other suites: keep a copy and put it back.
let savedLive: DocumentData | undefined;
const liveRef = () => adminDb().collection("config").doc("live");
async function setLive(data: DocumentData) {
  await liveRef().set(data);
}

beforeAll(async () => {
  savedLive = (await liveRef().get()).data();
});

afterAll(async () => {
  if (savedLive) await liveRef().set(savedLive);
  else await liveRef().delete();
  await Promise.all([clear(SUBS), clear(LOG), clear(OUTBOX)]);
});

beforeEach(async () => {
  await Promise.all([clear(SUBS), clear(LOG), clear(OUTBOX)]);
});

// ── Callables ──────────────────────────────────────────────────────────────

describe("savePushSubscription", () => {
  const valid = (token = fcmToken("valid")) => ({
    token,
    prefs: { polls: true, songs: false, photos: false },
    locale: "hi",
  });

  it("refuses a caller with no session", async () => {
    const res = await callFunction("savePushSubscription", valid());
    expect(res.status).toBe(401);
    expect(res.error?.status).toBe("UNAUTHENTICATED");
  });

  it("accepts an anonymous session and stores tokens, prefs, locale and updatedAt", async () => {
    const uid = freshUid("push-anon");
    const token = fcmToken("anon");
    const res = await callFunction("savePushSubscription", valid(token), forgedToken(uid, ANON));
    expect(res.status).toBe(200);
    expect(res.result).toEqual({ ok: true });

    const doc = await subscription(uid);
    expect(doc?.tokens).toEqual([token]);
    expect(doc?.prefs).toEqual({ polls: true, songs: false, photos: false });
    expect(doc?.locale).toBe("hi");
    expect(doc?.updatedAt).toBeTruthy();
    expect(Object.keys(doc ?? {}).sort()).toEqual(["locale", "prefs", "tokens", "updatedAt"]);
  });

  it("refuses malformed input and writes nothing", async () => {
    const uid = freshUid("push-bad");
    const token = forgedToken(uid, ANON);
    const good = valid();
    const cases: unknown[] = [
      null,
      { ...good, token: undefined },
      { ...good, token: 42 },
      { ...good, token: "short" },
      { ...good, token: `${fcmToken("x")} with spaces` },
      { ...good, token: "a".repeat(1025) },
      { ...good, prefs: undefined },
      { ...good, prefs: "polls" },
      { ...good, prefs: [true, true] },
      { ...good, prefs: { songs: true } },
      { ...good, prefs: { polls: "yes", songs: true } },
      { ...good, prefs: { polls: true, songs: true, photos: "yes" } },
      { ...good, prefs: { polls: true, songs: true, chat: true } },
      { ...good, locale: "fr" },
      { ...good, locale: undefined },
    ];
    for (const data of cases) {
      const res = await callFunction("savePushSubscription", data, token);
      expect(res.error?.status, JSON.stringify(data)).toBe("INVALID_ARGUMENT");
    }
    expect(await subscription(uid)).toBeUndefined();
  });

  it("refuses a photographer account (guest features only)", async () => {
    const uid = freshUid("push-photog");
    const res = await callFunction(
      "savePushSubscription",
      valid(),
      forgedToken(uid, { role: "photographer", email: "p@example.com", email_verified: true })
    );
    expect(res.error?.status).toBe("PERMISSION_DENIED");
    expect(await subscription(uid)).toBeUndefined();
  });

  it("treats a missing photos pref as off (it's hidden in the app)", async () => {
    const uid = freshUid("push-nophotos");
    const res = await callFunction(
      "savePushSubscription",
      { token: fcmToken("np"), prefs: { polls: false, songs: true }, locale: "en" },
      forgedToken(uid, ANON)
    );
    expect(res.status).toBe(200);
    expect((await subscription(uid))?.prefs).toEqual({ polls: false, songs: true, photos: false });
  });

  it("dedupes tokens and keeps the newest five", async () => {
    const uid = freshUid("push-five");
    const auth = forgedToken(uid, ANON);
    const tokens = [1, 2, 3, 4, 5, 6].map((n) => fcmToken(`t${n}`));
    for (const token of tokens) {
      expect((await callFunction("savePushSubscription", valid(token), auth)).status).toBe(200);
    }
    expect((await subscription(uid))?.tokens).toEqual(tokens.slice(1));

    // Saving one it already has moves it to newest, without a duplicate.
    await callFunction("savePushSubscription", valid(tokens[2]), auth);
    expect((await subscription(uid))?.tokens).toEqual([
      tokens[1],
      tokens[3],
      tokens[4],
      tokens[5],
      tokens[2],
    ]);
  });

  it("moves a device's token to the account that saved it last (anonymous → phone-verified)", async () => {
    const anon = freshUid("push-was-anon");
    const verified = freshUid("push-now-verified");
    const token = fcmToken("moving");
    const other = fcmToken("anon-other-device");
    await callFunction("savePushSubscription", valid(other), forgedToken(anon, ANON));
    await callFunction("savePushSubscription", valid(token), forgedToken(anon, ANON));
    await callFunction("savePushSubscription", valid(token), forgedToken(verified, PHONE("+919800000001")));

    expect((await subscription(verified))?.tokens).toEqual([token]);
    expect((await subscription(anon))?.tokens).toEqual([other]);

    // And the old account's doc goes when its last token does.
    await callFunction("savePushSubscription", valid(other), forgedToken(verified, PHONE("+919800000001")));
    expect(await subscription(anon)).toBeUndefined();
  });
});

describe("removePushSubscription", () => {
  it("refuses a caller with no session, and a malformed token", async () => {
    const unauth = await callFunction("removePushSubscription", { token: fcmToken("x") });
    expect(unauth.error?.status).toBe("UNAUTHENTICATED");
    const bad = await callFunction(
      "removePushSubscription",
      { token: "nope" },
      forgedToken(freshUid("push-rm"), ANON)
    );
    expect(bad.error?.status).toBe("INVALID_ARGUMENT");
  });

  it("removes only the caller's own token, and the doc with its last token", async () => {
    const owner = freshUid("push-owner");
    const stranger = freshUid("push-stranger");
    const [a, b] = [fcmToken("rm-a"), fcmToken("rm-b")];
    await seedSub(owner, [a, b], { polls: true });

    // Someone else can't take a token off another guest's list.
    const res = await callFunction("removePushSubscription", { token: a }, forgedToken(stranger, ANON));
    expect(res.status).toBe(200);
    expect((await subscription(owner))?.tokens).toEqual([a, b]);

    await callFunction("removePushSubscription", { token: a }, forgedToken(owner, ANON));
    expect((await subscription(owner))?.tokens).toEqual([b]);
    await callFunction("removePushSubscription", { token: b }, forgedToken(owner, ANON));
    expect(await subscription(owner)).toBeUndefined();
  });
});

// ── Song requests opening ──────────────────────────────────────────────────

// The compiled Sangeet: 29 Dec 2026, 18:30 IST. Requests close at 18:00.
const SANGEET_START = Date.parse("2026-12-29T18:30:00+05:30");
const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;

describe("songEventsDue", () => {
  it("is due from three hours before the start until the 30-minute cutoff", () => {
    const { songEventsDue } = lib();
    const ids = (now: number, live: DocumentData = {}) => songEventsDue(live, now).map((e) => e.eventId);
    expect(ids(SANGEET_START - 3 * HOUR - 1)).toEqual([]);
    expect(ids(SANGEET_START - 3 * HOUR)).toEqual(["sangeet"]);
    expect(ids(SANGEET_START - 31 * MIN)).toEqual(["sangeet"]);
    expect(ids(SANGEET_START - 30 * MIN)).toEqual([]);
    expect(ids(SANGEET_START + HOUR)).toEqual([]);
    const [due] = songEventsDue({}, SANGEET_START - HOUR);
    expect(due.cutoffMs).toBe(SANGEET_START - 30 * MIN);
  });

  it("skips a hidden event and one whose queue is switched off", () => {
    const { songEventsDue } = lib();
    const now = SANGEET_START - HOUR;
    expect(songEventsDue({ hiddenEventIds: ["sangeet"] }, now)).toEqual([]);
    expect(songEventsDue({ songQueueOffEventIds: ["sangeet"] }, now)).toEqual([]);
    expect(songEventsDue({ hiddenEventIds: ["mehendi"], songQueueOffEventIds: ["wedding"] }, now)).toHaveLength(1);
  });

  it("follows the overlay's start time, not the compiled one", () => {
    const { songEventsDue } = lib();
    const moved = { events: { sangeet: { startsAt: "2026-12-29T20:30:00+05:30", endsAt: "2026-12-29T23:00:00+05:30" } } };
    const movedStart = Date.parse("2026-12-29T20:30:00+05:30");
    // Inside the compiled window but before the moved one.
    expect(songEventsDue(moved, SANGEET_START - 2 * HOUR - 1)).toEqual([]);
    const [due] = songEventsDue(moved, movedStart - HOUR);
    expect(due.startsAtMs).toBe(movedStart);
  });

  it("only announces events that take requests (the Sangeet), unless told otherwise", () => {
    const { songEventsDue } = lib();
    const weddingStart = Date.parse("2026-12-30T10:00:00+05:30");
    expect(songEventsDue({}, weddingStart - HOUR)).toEqual([]);
    expect(songEventsDue({}, weddingStart - HOUR, ["wedding"]).map((e) => e.eventId)).toEqual(["wedding"]);
  });
});

describe("songRecipients", () => {
  it("is songs subscribers coming to the event, plus those with no reply at all", () => {
    const { songRecipients } = lib();
    const sub = (uid: string, songs = true) => ({
      uid,
      tokens: [fcmToken(uid)],
      prefs: { polls: true, songs, photos: false },
      locale: "en" as const,
    });
    const replies = new Map<string, DocumentData | null>([
      ["coming", { perEventAttendance: { sangeet: true } }],
      ["declined", { perEventAttendance: { sangeet: false, wedding: true } }],
      ["reception-only", { perEventAttendance: { reception: true } }],
      ["walk-in", null],
      ["coming-polls-only", { perEventAttendance: { sangeet: true } }],
    ]);
    const picked = songRecipients(
      [sub("coming"), sub("declined"), sub("reception-only"), sub("walk-in"), sub("never-looked-up"), sub("coming-polls-only", false)],
      replies,
      "sangeet"
    ).map((s) => s.uid);
    expect(picked).toEqual(["coming", "walk-in", "never-looked-up"]);
  });
});

describe("runSongRequestNotifications", () => {
  it("sends once to the right people in their language, and again when the event is moved", async () => {
    const { runSongRequestNotifications, NOTIFICATION_LOG } = lib();
    await setLive({});

    const coming = freshUid("song-coming");
    const declined = freshUid("song-declined");
    const walkIn = freshUid("song-walkin");
    const pollsOnly = freshUid("song-pollsonly");
    const hindi = freshUid("song-hindi");
    await Promise.all([
      seedReply(coming, { sangeet: true }),
      seedReply(declined, { sangeet: false, wedding: true }),
      seedReply(pollsOnly, { sangeet: true }),
      seedReply(hindi, { sangeet: true }),
    ]);
    await Promise.all([
      seedSub(coming, [fcmToken("coming-1"), fcmToken("coming-2")], { songs: true }),
      seedSub(declined, [fcmToken("declined")], { songs: true, polls: true }),
      seedSub(walkIn, [fcmToken("walkin")], { songs: true }),
      seedSub(pollsOnly, [fcmToken("pollsonly")], { polls: true }),
      seedSub(hindi, [fcmToken("hindi")], { songs: true }, "hi"),
    ]);

    // Before the window: nothing.
    const early = new RecordingTransport();
    expect(await runSongRequestNotifications(SANGEET_START - 4 * HOUR, early)).toEqual([]);
    expect(early.calls).toEqual([]);

    const transport = new RecordingTransport();
    const [result] = await runSongRequestNotifications(SANGEET_START - 2 * HOUR, transport);
    expect(result.eventId).toBe("sangeet");
    expect(result.key).toBe(`songs_sangeet_${SANGEET_START}`);
    expect(result.summary).toMatchObject({ recipients: 3, tokens: 4, sent: 4, failed: 0, pruned: 0 });
    expect(transport.tokens()).toEqual(
      [fcmToken("coming-1"), fcmToken("coming-2"), fcmToken("walkin"), fcmToken("hindi")].sort()
    );

    const en = transport.calls.find((c) => c.tokens.includes(fcmToken("walkin")))!;
    expect(en.payload.title).toBe("Song requests are open for Sangeet");
    expect(en.payload.body).toMatch(/^Add yours before 6:00\s?pm$/i);
    expect(en.payload.link).toBe("/today");
    expect(en.payload.ttlSeconds).toBe(90 * 60);
    const hi = transport.calls.find((c) => c.tokens.includes(fcmToken("hindi")))!;
    expect(hi.payload.title).toBe("संगीत के लिए गाने के अनुरोध शुरू हो गए हैं");
    expect(hi.payload.link).toBe("/today");

    const log = await adminDb().collection(NOTIFICATION_LOG).doc(result.key).get();
    expect(log.data()).toMatchObject({ kind: "songs", eventId: "sangeet", sent: 4, recipients: 3 });
    // No token ever lands in the log.
    expect(JSON.stringify(log.data())).not.toContain("APA91b");

    // Five minutes later, still in the window: already sent.
    const again = new RecordingTransport();
    const [second] = await runSongRequestNotifications(SANGEET_START - 2 * HOUR + 5 * MIN, again);
    expect(second.summary).toBeNull();
    expect(again.calls).toEqual([]);

    // The couple move the Sangeet an hour later: a new start, a new ping.
    const movedStart = SANGEET_START + HOUR;
    await setLive({
      events: { sangeet: { startsAt: "2026-12-29T19:30:00+05:30", endsAt: "2026-12-29T22:30:00+05:30" } },
    });
    const moved = new RecordingTransport();
    const [third] = await runSongRequestNotifications(movedStart - HOUR, moved);
    expect(third.key).toBe(`songs_sangeet_${movedStart}`);
    expect(third.summary?.sent).toBe(4);
    expect(moved.calls.find((c) => c.tokens.includes(fcmToken("walkin")))!.payload.body).toMatch(/7:00\s?pm/i);
  });

  it("sends nothing for a hidden event or a switched-off queue", async () => {
    const { runSongRequestNotifications } = lib();
    await seedSub(freshUid("song-any"), [fcmToken("any")], { songs: true });
    for (const live of [{ hiddenEventIds: ["sangeet"] }, { songQueueOffEventIds: ["sangeet"] }]) {
      await setLive(live);
      const transport = new RecordingTransport();
      expect(await runSongRequestNotifications(SANGEET_START - HOUR, transport)).toEqual([]);
      expect(transport.calls).toEqual([]);
    }
  });

  it("doesn't claim the ping while nobody is subscribed, so a later subscriber still hears", async () => {
    const { runSongRequestNotifications } = lib();
    await setLive({});
    const none = new RecordingTransport();
    const [first] = await runSongRequestNotifications(SANGEET_START - 2 * HOUR, none);
    expect(first.summary).toBeNull();
    expect(none.calls).toEqual([]);

    await seedSub(freshUid("song-late"), [fcmToken("late")], { songs: true });
    const later = new RecordingTransport();
    const [second] = await runSongRequestNotifications(SANGEET_START - 2 * HOUR + 5 * MIN, later);
    expect(second.summary?.sent).toBe(1);
  });
});

// ── Poll results ───────────────────────────────────────────────────────────

describe("notifyPollClosed", () => {
  const closedAt = (ms: number) => ({ toMillis: () => ms });
  const after = (extra: DocumentData = {}) => ({
    status: "closed",
    question: "Who danced best at the Sangeet?",
    eventId: "sangeet",
    closedAt: closedAt(1_000),
    ...extra,
  });

  it("tells every polls subscriber, in their language, once per close", async () => {
    const { notifyPollClosed } = lib();
    await setLive({});
    const declined = freshUid("poll-declined");
    await seedReply(declined, { sangeet: false });
    await Promise.all([
      seedSub(freshUid("poll-en"), [fcmToken("poll-en")], { polls: true }),
      seedSub(declined, [fcmToken("poll-declined")], { polls: true }),
      seedSub(freshUid("poll-or"), [fcmToken("poll-or")], { polls: true }, "or"),
      seedSub(freshUid("poll-songs-only"), [fcmToken("poll-songs")], { songs: true }),
    ]);
    const pollId = freshUid("poll");

    const transport = new RecordingTransport();
    const summary = await notifyPollClosed(pollId, { status: "open" }, after(), 0, transport);
    expect(summary).toMatchObject({ recipients: 3, sent: 3 });
    expect(transport.tokens()).toEqual(
      [fcmToken("poll-en"), fcmToken("poll-declined"), fcmToken("poll-or")].sort()
    );
    const en = transport.calls.find((c) => c.tokens.includes(fcmToken("poll-en")))!;
    expect(en.payload).toMatchObject({
      title: "Poll results are in",
      body: "Who danced best at the Sangeet?",
      link: "/polls",
      tag: `poll-${pollId}`,
    });
    expect(transport.calls.find((c) => c.tokens.includes(fcmToken("poll-or")))!.payload.title).toBe(
      "ପୋଲ୍ ଫଳାଫଳ ଆସିଗଲା"
    );

    // The trigger retried: nothing more.
    const retry = new RecordingTransport();
    expect(await notifyPollClosed(pollId, { status: "open" }, after(), 0, retry)).toBeNull();
    expect(retry.calls).toEqual([]);

    // Reopened and closed again: a new close, a new ping.
    const reclosed = new RecordingTransport();
    const second = await notifyPollClosed(pollId, { status: "open" }, after({ closedAt: closedAt(2_000) }), 0, reclosed);
    expect(second?.sent).toBe(3);
  });

  it("ignores updates that aren't a poll's results coming out", async () => {
    const { notifyPollClosed } = lib();
    await setLive({});
    await seedSub(freshUid("poll-any"), [fcmToken("poll-any")], { polls: true });
    const transport = new RecordingTransport();
    const id = freshUid("poll-noop");
    // Closed by staff before it ever opened: no results to announce.
    expect(await notifyPollClosed(id, { status: "scheduled" }, after(), 0, transport)).toBeNull();
    // Already closed, something else changed.
    expect(await notifyPollClosed(id, { status: "closed" }, after(), 0, transport)).toBeNull();
    // Opened, not closed.
    expect(await notifyPollClosed(id, { status: "scheduled" }, { ...after(), status: "open" }, 0, transport)).toBeNull();
    // A poll on a hidden event (the Mehendi is hidden by default).
    expect(await notifyPollClosed(id, { status: "open" }, after({ eventId: "mehendi" }), 0, transport)).toBeNull();
    expect(transport.calls).toEqual([]);
  });

  it("prunes tokens FCM calls dead, keeps ones that merely failed, and drops an emptied doc", async () => {
    const { notifyPollClosed } = lib();
    await setLive({});
    const mixed = freshUid("prune-mixed");
    const allDead = freshUid("prune-dead");
    const [dead, malformed, flaky, good, gone] = ["dead", "malformed", "flaky", "good", "gone"].map(fcmToken);
    await seedSub(mixed, [dead, malformed, flaky, good], { polls: true });
    await seedSub(allDead, [gone], { polls: true }, "kn");

    const transport = new RecordingTransport({
      [dead]: "messaging/registration-token-not-registered",
      [malformed]: "messaging/invalid-argument",
      [flaky]: "messaging/internal-error",
      [gone]: "messaging/registration-token-not-registered",
    });
    const summary = await notifyPollClosed(freshUid("poll-prune"), { status: "open" }, after(), 0, transport);
    expect(summary).toMatchObject({ recipients: 2, tokens: 5, sent: 1, failed: 4, pruned: 3 });
    expect((await subscription(mixed))?.tokens).toEqual([flaky, good]);
    expect(await subscription(allDead)).toBeUndefined();
  });

  it("sends in batches of at most 500 tokens", async () => {
    const { sendToSubscribers, FCM_BATCH_SIZE } = lib();
    const subscribers = Array.from({ length: 1201 }, (_, i) => ({
      uid: `batch-${i}`,
      tokens: [fcmToken(`batch-${i}`)],
      prefs: { polls: true, songs: false, photos: false },
      locale: "en" as const,
    }));
    const transport = new RecordingTransport();
    const summary = await sendToSubscribers(
      subscribers,
      () => ({ title: "t", body: "b", link: "/polls", tag: "x", ttlSeconds: 60 }),
      transport
    );
    expect(FCM_BATCH_SIZE).toBe(500);
    expect(transport.calls.map((c) => c.tokens.length)).toEqual([500, 500, 201]);
    expect(summary.sent).toBe(1201);
  });
});

describe("notifyPollResults trigger (through the emulator)", { timeout: 30_000 }, () => {
  it("fires when staff close an open poll, and only once", async () => {
    const { tokenTag } = lib();
    await setLive({});
    const token = fcmToken("trigger");
    await seedSub(freshUid("trigger-sub"), [token], { polls: true });

    const pollRef = adminDb().collection("polls").doc(freshUid("trigger-poll"));
    await pollRef.set({
      question: "Best toast of the night?",
      options: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
      eventId: "sangeet",
      settings: {},
      status: "open",
      openedAt: new Date(),
      createdAt: new Date(),
      createdBy: "test",
    });

    const close = await callFunction(
      "setPollState",
      { pollId: pollRef.id, action: "close" },
      forgedToken(freshUid("coord"), { role: "coordinator" })
    );
    expect(close.status).toBe(200);

    const tag = tokenTag(token);
    let sent: DocumentData[] = [];
    for (let i = 0; i < 40 && sent.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const outbox = await adminDb().collection(OUTBOX).get();
      sent = outbox.docs.map((d) => d.data()).filter((d) => (d.tokenTags as string[]).includes(tag));
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      title: "Poll results are in",
      body: "Best toast of the night?",
      link: "/polls",
    });
    // The outbox holds tags, never the token itself.
    expect(JSON.stringify(sent[0])).not.toContain(token);

    const logs = await adminDb().collection(LOG).where("pollId", "==", pollRef.id).get();
    expect(logs.size).toBe(1);
    await pollRef.delete();
  });
});
