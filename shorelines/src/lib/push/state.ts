/**
 * Push notifications, client side — the pure part: what the browser can do,
 * what the device remembers, and which card (if any) to show. No `window`, no
 * Firebase, so it's unit-tested in Node (tests/unit/push.test.ts). The browser
 * half is ./client.ts, the shared React state ./usePush.ts.
 *
 * Server side: functions/src/notifications.ts.
 */

import { isTier, type Tier } from "@/content/wedding";
import { iosVersion } from "@/lib/guest/platform";

/**
 * The whole feature hangs off this key. Unset — as it is until the owner
 * creates a Web Push certificate for the Firebase project — and there is no
 * card and no bell anywhere. Read literally so Next inlines it at build time.
 */
export const VAPID_KEY = process.env.NEXT_PUBLIC_FIREBASE_VAPID_KEY ?? "";
export const PUSH_ENABLED = VAPID_KEY.length > 0;

/** Mirrors PUSH_TYPES in functions/src/notifications.ts. */
export interface PushPrefs {
  polls: boolean;
  songs: boolean;
  /** Photos of you: stored for later, hidden in the UI, always false today. */
  photos: boolean;
}

export const DEFAULT_PREFS: PushPrefs = { polls: true, songs: true, photos: false };
export const NO_PREFS: PushPrefs = { polls: false, songs: false, photos: false };

/**
 * - `supported` — this browser can subscribe now.
 * - `ios-install` — iPhone/iPad in Safari (or another iOS browser) not opened
 *   from the Home Screen. iOS only allows web push for a Home Screen app
 *   (16.4+), so the guest has to add it first.
 * - `unsupported` — nothing to offer (iOS before 16.4, browsers without the
 *   Push API): no card, no bell.
 */
export type PushSupport = "supported" | "ios-install" | "unsupported";

export interface PlatformFacts {
  isIOS: boolean;
  standalone: boolean;
  userAgent: string;
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  hasNotification: boolean;
}

export function pushSupport(facts: PlatformFacts): PushSupport {
  if (facts.isIOS) {
    const version = iosVersion(facts.userAgent);
    // Before 16.4 there is no web push on iOS at all, installed or not.
    if (version && (version[0] < 16 || (version[0] === 16 && version[1] < 4))) {
      return "unsupported";
    }
    if (!facts.standalone) return "ios-install";
  }
  return facts.hasServiceWorker && facts.hasPushManager && facts.hasNotification
    ? "supported"
    : "unsupported";
}

export type Permission = "default" | "granted" | "denied";

/**
 * What this guest decided, on this device.
 * - `on` — subscribed (prefs say for what).
 * - `off` — turned everything off from the bell.
 * - `later` — "Not now" on the card. The card stays away; the bell still works.
 */
export type Decision = "on" | "off" | "later";

export interface PushLocal {
  decision: Decision | null;
  prefs: PushPrefs;
  /** The FCM token last saved, the uid and locale it was saved under, and when. */
  token: string | null;
  uid: string | null;
  locale: string | null;
  savedAt: number | null;
  /** The invite last saved with it (lib/guest/inviteTier.ts); null if none was ever known. */
  tier: Tier | null;
  /** The "notifications are blocked — here's how to allow them" note has been shown. */
  deniedNoticeShown: boolean;
}

export const EMPTY_LOCAL: PushLocal = {
  decision: null,
  prefs: NO_PREFS,
  token: null,
  uid: null,
  locale: null,
  savedAt: null,
  tier: null,
  deniedNoticeShown: false,
};

export const STORAGE_KEY = "shorelines_push";

function bool(value: unknown): boolean {
  return value === true;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Whatever is in localStorage, made safe: a corrupt value is an undecided guest. */
export function parseLocal(raw: string | null): PushLocal {
  if (!raw) return EMPTY_LOCAL;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return EMPTY_LOCAL;
  }
  if (typeof data !== "object" || data === null) return EMPTY_LOCAL;
  const d = data as Record<string, unknown>;
  const prefs = (typeof d.prefs === "object" && d.prefs !== null ? d.prefs : {}) as Record<
    string,
    unknown
  >;
  const decision =
    d.decision === "on" || d.decision === "off" || d.decision === "later" ? d.decision : null;
  return {
    decision,
    prefs: { polls: bool(prefs.polls), songs: bool(prefs.songs), photos: bool(prefs.photos) },
    token: str(d.token),
    uid: str(d.uid),
    locale: str(d.locale),
    savedAt: typeof d.savedAt === "number" ? d.savedAt : null,
    tier: isTier(d.tier) ? d.tier : null,
    deniedNoticeShown: bool(d.deniedNoticeShown),
  };
}

export type CardState = "hidden" | "ask" | "ios-install" | "denied";

/**
 * The opt-in card on the RSVP done screen and Today/Upcoming. It asks until
 * the guest decides; a decision (any of them) is final for the card. The one
 * exception is a block in the browser's own settings: that is explained once,
 * and then never again.
 */
export function cardState(input: {
  enabled: boolean;
  /** Null until the browser has been checked (first client render). */
  support: PushSupport | null;
  permission: Permission;
  local: Pick<PushLocal, "decision" | "deniedNoticeShown">;
}): CardState {
  const { enabled, support, permission, local } = input;
  if (!enabled || support === null || support === "unsupported") return "hidden";
  if (support === "ios-install") return local.decision === null ? "ios-install" : "hidden";

  if (permission === "denied") {
    const relevant = local.decision === null || local.decision === "on";
    return relevant && !local.deniedNoticeShown ? "denied" : "hidden";
  }
  return local.decision === null ? "ask" : "hidden";
}

/** The bell shows wherever the guest could act on it. */
export function bellVisible(enabled: boolean, support: PushSupport | null): boolean {
  return enabled && support !== null && support !== "unsupported";
}

/** A saved subscription goes stale after a week: re-save so the server's token stays fresh. */
export const RESAVE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Whether an "on" device should save its subscription again: the token rotated,
 * the guest is now someone else (anonymous → phone-verified), they switched
 * language, they're on a different invite, or it's been a week. A visit that
 * names no invite (`tier` null) isn't a change of invite.
 */
export function needsResave(
  local: Pick<PushLocal, "decision" | "token" | "uid" | "locale" | "savedAt" | "tier">,
  current: { token: string; uid: string; locale: string; tier: Tier | null; nowMs: number }
): boolean {
  if (local.decision !== "on") return false;
  return (
    local.token !== current.token ||
    local.uid !== current.uid ||
    local.locale !== current.locale ||
    (current.tier !== null && local.tier !== current.tier) ||
    local.savedAt === null ||
    current.nowMs - local.savedAt > RESAVE_AFTER_MS
  );
}

/** The prefs to save when a toggle flips; all off means "turn it off". */
export function withPref(prefs: PushPrefs, type: "polls" | "songs", value: boolean): PushPrefs {
  return { ...prefs, [type]: value, photos: false };
}

export function anyOn(prefs: PushPrefs): boolean {
  return prefs.polls || prefs.songs;
}
