import { createRequire } from "node:module";
import path from "node:path";
import { createHash } from "node:crypto";
import type { DocumentData } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyOverlay } from "@/content/overlay";
import { weddingWindow } from "@/content/wedding";
import { weddingConfig } from "@wedding/config";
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
  locale = "en",
  tier?: string
) {
  await adminDb()
    .collection(SUBS)
    .doc(uid)
    .set({
      tokens,
      prefs: { polls: false, songs: false, photos: false, ...prefs },
      locale,
      ...(tier ? { tier } : {}),
      updatedAt: new Date(),
    });
}

/** Each token's label (see fcmToken) and the link it was sent. */
const linksSent = (transport: RecordingTransport) =>
  Object.fromEntries(
    transport.calls.flatMap((call) => call.tokens.map((token) => [token.split(":")[0], call.payload.link]))
  );

async function seedReply(
  uid: string,
  perEventAttendance: Record<string, boolean>,
  tier: "full" | "wedding_only" | "reception_only" = "full"
) {
  await adminDb().collection("rsvps").doc(uid).set({ ownerUid: uid, tier, perEventAttendance });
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
      { ...good, tier: "r" }, // the link's letter, not the tier
      { ...good, tier: "vip" },
      { ...good, tier: "" },
      { ...good, tier: ["full"] },
      { ...good, tier: 1 },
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

  it("keeps the invite's tier through a save that doesn't name one, and updates it with one that does", async () => {
    const uid = freshUid("push-tier");
    const auth = forgedToken(uid, ANON);
    const save = async (extra: object) => {
      expect((await callFunction("savePushSubscription", { ...valid(), ...extra }, auth)).status).toBe(200);
      return (await subscription(uid))?.tier;
    };
    expect(await save({})).toBeUndefined();
    expect(await save({ tier: "reception_only" })).toBe("reception_only");
    expect(await save({})).toBe("reception_only");
    expect(await save({ tier: null, prefs: { polls: false, songs: true } })).toBe("reception_only");
    expect(await save({ tier: "wedding_only" })).toBe("wedding_only");

    // A refused save changes nothing.
    const bad = await callFunction("savePushSubscription", { ...valid(), tier: "everything" }, auth);
    expect(bad.error?.status).toBe("INVALID_ARGUMENT");
    expect((await subscription(uid))?.tier).toBe("wedding_only");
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
    const sub = (uid: string, songs = true, savedTier: "full" | "reception_only" | null = null) => ({
      uid,
      tokens: [fcmToken(uid)],
      prefs: { polls: true, songs, photos: false },
      locale: "en" as const,
      savedTier,
    });
    const replies = new Map<string, DocumentData | null>([
      ["coming", { tier: "full", perEventAttendance: { sangeet: true } }],
      ["declined", { tier: "full", perEventAttendance: { sangeet: false, wedding: true } }],
      ["reception-only", { tier: "reception_only", perEventAttendance: { reception: true } }],
      // A stored yes to an event their invite doesn't include: the invite wins.
      ["not-invited", { tier: "reception_only", perEventAttendance: { sangeet: true, reception: true } }],
      ["walk-in", null],
      ["coming-polls-only", { tier: "full", perEventAttendance: { sangeet: true } }],
    ]);
    const picked = songRecipients(
      [
        sub("coming"),
        sub("declined"),
        sub("reception-only"),
        sub("not-invited"),
        sub("walk-in"),
        sub("never-looked-up"),
        sub("coming-polls-only", false),
        sub("no-reply-full", true, "full"),
        sub("no-reply-reception", true, "reception_only"),
      ],
      replies,
      "sangeet"
    ).map((s) => [s.uid, s.tier]);
    expect(picked).toEqual([
      ["coming", "full"],
      ["walk-in", null],
      ["never-looked-up", null],
      ["no-reply-full", "full"],
    ]);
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
    // A guest with a reply carries their invite's code; a walk-in has none.
    expect(hi.payload.link).toBe("/today?tier=f");
    const replied = transport.calls.find((c) => c.tokens.includes(fcmToken("coming-1")))!;
    expect(replied.payload).toEqual({ ...en.payload, link: "/today?tier=f" });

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

  it("goes by the invite link of a guest who hasn't replied, and by the reply once there is one", async () => {
    const { runSongRequestNotifications } = lib();
    await setLive({});
    // No reply: a reception-only invite doesn't include the Sangeet.
    await seedSub(freshUid("saved-r"), [fcmToken("savedReception")], { songs: true }, "en", "reception_only");
    await seedSub(freshUid("saved-f"), [fcmToken("savedFull")], { songs: true }, "en", "full");
    await seedSub(freshUid("saved-none"), [fcmToken("walkIn")], { songs: true });
    // Replied on the full invite after subscribing from a narrower link.
    const widened = freshUid("saved-r-replied-f");
    await seedReply(widened, { sangeet: true }, "full");
    await seedSub(widened, [fcmToken("repliedFull")], { songs: true }, "en", "reception_only");
    // And the other way round.
    const narrowed = freshUid("saved-f-replied-r");
    await seedReply(narrowed, { reception: true }, "reception_only");
    await seedSub(narrowed, [fcmToken("repliedReception")], { songs: true }, "en", "full");

    const transport = new RecordingTransport();
    await runSongRequestNotifications(SANGEET_START - 2 * HOUR, transport);
    expect(linksSent(transport)).toEqual({
      savedFull: "/today?tier=f",
      walkIn: "/today",
      repliedFull: "/today?tier=f",
    });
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

  it("tries again when FCM took none of it, but not when some may have gone out", async () => {
    const { runSongRequestNotifications } = lib();
    await setLive({});
    const token = fcmToken("retry");
    await seedSub(freshUid("song-retry"), [token], { songs: true });
    const at = (minutes: number) => SANGEET_START - 2 * HOUR + minutes * MIN;

    // FCM is switched off for the project: every token refused.
    const refused = new RecordingTransport({ [token]: "messaging/third-party-auth-error" });
    const [first] = await runSongRequestNotifications(at(0), refused);
    expect(first.summary).toMatchObject({ sent: 0, failed: 1, uncertain: 0, pruned: 0 });
    // Fixed five minutes later: this run sends it, and the next one doesn't.
    const [second] = await runSongRequestNotifications(at(5), new RecordingTransport());
    expect(second.summary?.sent).toBe(1);
    const [third] = await runSongRequestNotifications(at(10), new RecordingTransport());
    expect(third.summary).toBeNull();

    // The connection dropped mid-batch: it may have gone out, so once is enough.
    await clear(LOG);
    const dropped = { send: async () => Promise.reject(new Error("session closed")) };
    const [fourth] = await runSongRequestNotifications(at(0), dropped);
    expect(fourth.summary).toMatchObject({ sent: 0, failed: 1, uncertain: 1 });
    const after = new RecordingTransport();
    const [fifth] = await runSongRequestNotifications(at(5), after);
    expect(fifth.summary).toBeNull();
    expect(after.calls).toEqual([]);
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

  it("tells the polls subscribers, in their language, once per close", async () => {
    const { notifyPollClosed } = lib();
    await setLive({});
    // Said no to this event but is coming to another: /polls still shows it.
    const declined = freshUid("poll-declined");
    await seedReply(declined, { sangeet: false, wedding: true });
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

  it("only tells guests whose invite shows them the poll, with their own invite's link", async () => {
    const { notifyPollClosed } = lib();
    await setLive({});
    const guests = {
      full: ["full", { sangeet: true, wedding: true, reception: true }],
      weddingOnly: ["wedding_only", { wedding: true }],
      receptionOnly: ["reception_only", { reception: true }],
      // Declined everything: /polls shows them a note instead of any poll.
      remote: ["full", { sangeet: false, wedding: false, reception: false }],
    } as const;
    for (const [name, [tier, attendance]] of Object.entries(guests)) {
      const uid = freshUid(`tier-${name}`);
      await seedReply(uid, attendance, tier);
      await seedSub(uid, [fcmToken(name)], { polls: true });
    }
    // No reply, on a reception-only link; no reply and no link at all.
    await seedSub(freshUid("tier-link"), [fcmToken("linkReception")], { polls: true }, "en", "reception_only");
    await seedSub(freshUid("tier-noreply"), [fcmToken("walkIn")], { polls: true });
    // Subscribed from a full link, then replied on a reception-only one: the reply wins.
    const replied = freshUid("tier-replied");
    await seedReply(replied, { reception: true }, "reception_only");
    await seedSub(replied, [fcmToken("repliedReception")], { polls: true }, "en", "full");

    const linksFor = async (eventId: string) => {
      const transport = new RecordingTransport();
      await notifyPollClosed(freshUid("poll-tier"), { status: "open" }, after({ eventId }), 0, transport);
      return linksSent(transport);
    };

    expect(await linksFor("sangeet")).toEqual({ full: "/polls?tier=f", walkIn: "/polls" });
    expect(await linksFor("wedding")).toEqual({
      full: "/polls?tier=f",
      weddingOnly: "/polls?tier=w",
      walkIn: "/polls",
    });
    expect(await linksFor("reception")).toEqual({
      full: "/polls?tier=f",
      receptionOnly: "/polls?tier=r",
      linkReception: "/polls?tier=r",
      repliedReception: "/polls?tier=r",
      walkIn: "/polls",
    });
  });

  it("claims nothing when no subscriber's invite includes the event", async () => {
    const { notifyPollClosed } = lib();
    await setLive({});
    const uid = freshUid("tier-only-reception");
    await seedReply(uid, { reception: true }, "reception_only");
    await seedSub(uid, [fcmToken("only-reception")], { polls: true });
    const transport = new RecordingTransport();
    expect(await notifyPollClosed(freshUid("poll-nobody"), { status: "open" }, after(), 0, transport)).toBeNull();
    expect(transport.calls).toEqual([]);
    expect((await adminDb().collection(LOG).get()).empty).toBe(true);
  });

  it("stops when /polls does: six hours after the last visible event ends", async () => {
    const { notifyPollClosed, guestWindowEndMs } = lib();
    const lives: DocumentData[] = [
      {},
      { hiddenEventIds: ["reception"] },
      { events: { reception: { startsAt: "2026-12-30T19:30:00+05:30", endsAt: "2026-12-30T23:30:00+05:30" } } },
    ];
    // The same instant the app's own isWeddingLive uses.
    for (const live of lives) {
      const end = weddingWindow(applyOverlay(weddingConfig, live as never)).endsAt.getTime();
      expect(guestWindowEndMs(live), JSON.stringify(live)).toBe(end);
    }

    await setLive({});
    await seedSub(freshUid("poll-late"), [fcmToken("poll-late")], { polls: true });
    const end = guestWindowEndMs({});
    const close = (ms: number, transport: RecordingTransport) =>
      notifyPollClosed(freshUid("poll-late"), { status: "open" }, after({ closedAt: closedAt(ms) }), 0, transport);
    const late = new RecordingTransport();
    expect(await close(end + 1, late)).toBeNull();
    expect(late.calls).toEqual([]);
    expect((await close(end, new RecordingTransport()))?.sent).toBe(1);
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
    // A poll with no event, or one /polls doesn't know: the page leaves both out.
    for (const eventId of [null, undefined, "after-party"]) {
      expect(await notifyPollClosed(id, { status: "open" }, after({ eventId }), 0, transport)).toBeNull();
    }
    // Nobody voted, so there are no results.
    expect(await notifyPollClosed(id, { status: "open" }, after({ voteCount: 0 }), 0, transport)).toBeNull();
    expect(transport.calls).toEqual([]);
  });

  it("prunes tokens FCM calls dead, keeps ones that merely failed, and drops an emptied doc", async () => {
    const { notifyPollClosed } = lib();
    await setLive({});
    const mixed = freshUid("prune-mixed");
    const allDead = freshUid("prune-dead");
    const [dead, invalid, flaky, good, gone] = ["dead", "invalid", "flaky", "good", "gone"].map(fcmToken);
    await seedSub(mixed, [dead, invalid, flaky, good], { polls: true });
    await seedSub(allDead, [gone], { polls: true }, "kn");

    const transport = new RecordingTransport({
      [dead]: "messaging/registration-token-not-registered",
      [invalid]: "messaging/invalid-registration-token",
      [flaky]: "messaging/internal-error",
      [gone]: "messaging/registration-token-not-registered",
    });
    const summary = await notifyPollClosed(freshUid("poll-prune"), { status: "open" }, after(), 0, transport);
    expect(summary).toMatchObject({ recipients: 2, tokens: 5, sent: 1, failed: 4, pruned: 3 });
    expect((await subscription(mixed))?.tokens).toEqual([flaky, good]);
    expect(await subscription(allDead)).toBeUndefined();
  });

  it("keeps every subscription when FCM refuses the message itself", async () => {
    const { notifyPollClosed } = lib();
    await setLive({});
    const [one, two] = [freshUid("reject-1"), freshUid("reject-2")];
    const tokens = ["reject-a", "reject-b", "reject-c"].map(fcmToken);
    await seedSub(one, tokens.slice(0, 2), { polls: true, songs: true });
    await seedSub(two, tokens.slice(2), { polls: true, songs: true });

    const transport = new RecordingTransport(
      Object.fromEntries(tokens.map((token) => [token, "messaging/invalid-argument"]))
    );
    const pollId = freshUid("poll-reject");
    const summary = await notifyPollClosed(pollId, { status: "open" }, after(), 0, transport);
    expect(summary).toMatchObject({ tokens: 3, sent: 0, failed: 3, rejected: 3, pruned: 0 });
    expect((await subscription(one))?.tokens).toEqual(tokens.slice(0, 2));
    expect((await subscription(two))?.tokens).toEqual(tokens.slice(2));

    // The log says what happened, without a token in it.
    const [log] = (await adminDb().collection(LOG).where("pollId", "==", pollId).get()).docs;
    expect(log.data()).toMatchObject({ rejected: 3, pruned: 0 });
    expect(JSON.stringify(log.data())).not.toContain("APA91b");
  });

  it("sends a long question whole-character, even with an emoji or a conjunct at the cut", async () => {
    const { notifyPollClosed } = lib();
    await setLive({});
    await seedSub(freshUid("poll-long"), [fcmToken("poll-long")], { polls: true });
    // [question, the body that should go out]: the 119th unit falls inside the
    // emoji, the Devanagari "क्ष" and the Kannada "ಕ್ಷ".
    const cases = [
      [`${"a".repeat(118)}🎉 and then some`, `${"a".repeat(118)}…`],
      [`${"क".repeat(117)}क्षत्रिय नृत्य`, `${"क".repeat(117)}…`],
      [`${"ಕ".repeat(117)}ಕ್ಷೇತ್ರ ನೃತ್ಯ`, `${"ಕ".repeat(117)}…`],
    ];
    for (const [question, body] of cases) {
      const transport = new RecordingTransport();
      await notifyPollClosed(freshUid("poll-long"), { status: "open" }, after({ question }), 0, transport);
      expect(transport.calls[0].payload.body).toBe(body);
    }
  });

  it("sends in batches of at most 500 tokens", async () => {
    const { sendToSubscribers, FCM_BATCH_SIZE } = lib();
    const subscribers = Array.from({ length: 1201 }, (_, i) => ({
      uid: `batch-${i}`,
      tokens: [fcmToken(`batch-${i}`)],
      prefs: { polls: true, songs: false, photos: false },
      locale: "en" as const,
      savedTier: null,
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
    // Closed at the real "now", so keep the wedding ahead of whenever this runs.
    const soon = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
    await setLive({ events: { reception: { startsAt: soon(24), endsAt: soon(27) } } });
    const token = fcmToken("trigger");
    const uid = freshUid("trigger-sub");
    await seedReply(uid, { sangeet: true });
    await seedSub(uid, [token], { polls: true });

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
      link: "/polls?tier=f",
    });
    // The outbox holds tags, never the token itself.
    expect(JSON.stringify(sent[0])).not.toContain(token);

    const logs = await adminDb().collection(LOG).where("pollId", "==", pollRef.id).get();
    expect(logs.size).toBe(1);
    await pollRef.delete();
  });
});
