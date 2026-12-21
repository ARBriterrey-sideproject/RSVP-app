import { describe, expect, it } from "vitest";
import { detectIOS, iosVersion, isStandaloneDisplay } from "@/lib/guest/platform";
import {
  EMPTY_LOCAL,
  RESAVE_AFTER_MS,
  anyOn,
  bellVisible,
  cardState,
  needsResave,
  parseLocal,
  pushSupport,
  withPref,
  type PlatformFacts,
} from "@/lib/push/state";

/**
 * The pure half of push notifications (src/lib/push/state.ts) and the
 * platform sniffing it shares with the install prompts. Everything a browser
 * would decide is passed in, so each case is one line of facts.
 */

const IPHONE_17 =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1";
const IPHONE_16_3 =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 16_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.3 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15";
const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

const browser = (overrides: Partial<PlatformFacts> = {}): PlatformFacts => ({
  isIOS: false,
  standalone: false,
  userAgent: ANDROID_CHROME,
  hasServiceWorker: true,
  hasPushManager: true,
  hasNotification: true,
  ...overrides,
});

describe("platform sniffing", () => {
  it("knows an iPhone, and an iPad passing itself off as a Mac", () => {
    expect(detectIOS(IPHONE_17, 5)).toBe(true);
    expect(detectIOS(IPAD_DESKTOP, 5)).toBe(true);
    expect(detectIOS(IPAD_DESKTOP, 0)).toBe(false); // a real Mac
    expect(detectIOS(ANDROID_CHROME, 5)).toBe(false);
  });

  it("is standalone from either signal", () => {
    expect(isStandaloneDisplay(true, undefined)).toBe(true);
    expect(isStandaloneDisplay(false, true)).toBe(true);
    expect(isStandaloneDisplay(false, false)).toBe(false);
    expect(isStandaloneDisplay(false, undefined)).toBe(false);
  });

  it("reads the iOS version from either user-agent shape", () => {
    expect(iosVersion(IPHONE_17)).toEqual([17, 2]);
    expect(iosVersion(IPHONE_16_3)).toEqual([16, 3]);
    expect(iosVersion(IPAD_DESKTOP)).toEqual([17, 1]);
    expect(iosVersion("Mozilla/5.0 (iPhone)")).toBeNull();
  });
});

describe("pushSupport", () => {
  it("iOS Safari in a tab must add the app to the Home Screen first", () => {
    expect(
      pushSupport(browser({ isIOS: true, userAgent: IPHONE_17, hasPushManager: false }))
    ).toBe("ios-install");
  });

  it("an iOS Home Screen app on 16.4+ can subscribe", () => {
    expect(pushSupport(browser({ isIOS: true, standalone: true, userAgent: IPHONE_17 }))).toBe(
      "supported"
    );
  });

  it("iOS before 16.4 has no web push at all, installed or not", () => {
    expect(pushSupport(browser({ isIOS: true, userAgent: IPHONE_16_3 }))).toBe("unsupported");
    expect(
      pushSupport(browser({ isIOS: true, standalone: true, userAgent: IPHONE_16_3 }))
    ).toBe("unsupported");
  });

  it("Android Chrome can subscribe; a browser without the Push API can't", () => {
    expect(pushSupport(browser())).toBe("supported");
    expect(pushSupport(browser({ hasPushManager: false }))).toBe("unsupported");
    expect(pushSupport(browser({ hasServiceWorker: false }))).toBe("unsupported");
    expect(pushSupport(browser({ hasNotification: false }))).toBe("unsupported");
  });
});

describe("cardState", () => {
  const undecided = { decision: null, deniedNoticeShown: false } as const;
  const base = { enabled: true, support: "supported" as const, permission: "default" as const };

  it("shows nothing when push isn't configured (no VAPID key)", () => {
    expect(cardState({ ...base, enabled: false, local: undecided })).toBe("hidden");
  });

  it("shows nothing before the browser has been checked, or where push can't work", () => {
    expect(cardState({ ...base, support: null, local: undecided })).toBe("hidden");
    expect(cardState({ ...base, support: "unsupported", local: undecided })).toBe("hidden");
  });

  it("asks an undecided guest", () => {
    expect(cardState({ ...base, local: undecided })).toBe("ask");
    // Permission granted at the browser level but never subscribed here: still ask.
    expect(cardState({ ...base, permission: "granted", local: undecided })).toBe("ask");
  });

  it("stops asking once the guest decides, whichever way", () => {
    for (const decision of ["on", "off", "later"] as const) {
      expect(cardState({ ...base, local: { decision, deniedNoticeShown: false } })).toBe("hidden");
    }
  });

  it("tells iOS Safari to add to the Home Screen, until Not now", () => {
    expect(cardState({ ...base, support: "ios-install", local: undecided })).toBe("ios-install");
    expect(
      cardState({ ...base, support: "ios-install", local: { decision: "later", deniedNoticeShown: false } })
    ).toBe("hidden");
  });

  it("explains a browser block once, then never again", () => {
    expect(cardState({ ...base, permission: "denied", local: undecided })).toBe("denied");
    expect(
      cardState({ ...base, permission: "denied", local: { decision: null, deniedNoticeShown: true } })
    ).toBe("hidden");
    // Turned on, then blocked in site settings: explained once as well.
    expect(
      cardState({ ...base, permission: "denied", local: { decision: "on", deniedNoticeShown: false } })
    ).toBe("denied");
    // Said Not now or Off: a block is their own doing, nothing to explain.
    expect(
      cardState({ ...base, permission: "denied", local: { decision: "later", deniedNoticeShown: false } })
    ).toBe("hidden");
  });
});

describe("bellVisible", () => {
  it("shows wherever the guest could act on it", () => {
    expect(bellVisible(true, "supported")).toBe(true);
    expect(bellVisible(true, "ios-install")).toBe(true);
    expect(bellVisible(true, "unsupported")).toBe(false);
    expect(bellVisible(true, null)).toBe(false);
    expect(bellVisible(false, "supported")).toBe(false);
  });
});

describe("parseLocal", () => {
  it("treats nothing, junk and the wrong shape as an undecided guest", () => {
    expect(parseLocal(null)).toEqual(EMPTY_LOCAL);
    expect(parseLocal("{not json")).toEqual(EMPTY_LOCAL);
    expect(parseLocal("42")).toEqual(EMPTY_LOCAL);
    expect(parseLocal(JSON.stringify({ decision: "maybe" })).decision).toBeNull();
  });

  it("round-trips a saved choice", () => {
    const saved = {
      decision: "on",
      prefs: { polls: true, songs: false, photos: false },
      token: "tok",
      uid: "u1",
      locale: "hi",
      savedAt: 123,
      tier: "reception_only",
      deniedNoticeShown: true,
    };
    expect(parseLocal(JSON.stringify(saved))).toEqual(saved);
    expect(parseLocal(JSON.stringify({ ...saved, tier: "r" })).tier).toBeNull();
  });
});

describe("needsResave", () => {
  const local = {
    decision: "on" as const,
    token: "tok",
    uid: "u1",
    locale: "en",
    savedAt: 1_000,
    tier: "wedding_only" as const,
  };
  const same = { token: "tok", uid: "u1", locale: "en", tier: "wedding_only" as const, nowMs: 2_000 };

  it("leaves a fresh, matching subscription alone", () => {
    expect(needsResave(local, same)).toBe(false);
  });

  it("re-saves on a new token, a new uid, a new language, or after a week", () => {
    expect(needsResave(local, { ...same, token: "tok2" })).toBe(true);
    expect(needsResave(local, { ...same, uid: "phone-uid" })).toBe(true);
    expect(needsResave(local, { ...same, locale: "or" })).toBe(true);
    expect(needsResave(local, { ...same, nowMs: 1_000 + RESAVE_AFTER_MS + 1 })).toBe(true);
  });

  it("re-saves on a different invite, but not on a visit that names none", () => {
    expect(needsResave(local, { ...same, tier: "full" })).toBe(true);
    expect(needsResave({ ...local, tier: null }, same)).toBe(true);
    expect(needsResave(local, { ...same, tier: null })).toBe(false);
  });

  it("never saves for a guest who isn't on", () => {
    expect(needsResave({ ...local, decision: "off" }, { ...same, token: "tok2" })).toBe(false);
  });
});

describe("withPref / anyOn", () => {
  it("flips one type, never photos, and all-off means off", () => {
    const both = { polls: true, songs: true, photos: false };
    const pollsOnly = withPref(both, "songs", false);
    expect(pollsOnly).toEqual({ polls: true, songs: false, photos: false });
    expect(anyOn(pollsOnly)).toBe(true);
    expect(anyOn(withPref(pollsOnly, "polls", false))).toBe(false);
    expect(withPref({ polls: false, songs: false, photos: true }, "polls", true).photos).toBe(false);
  });
});
