"use client";

/**
 * Push notification state shared by the opt-in card and the header bell: one
 * module-level store (same pattern as useInstall), backed by localStorage, so
 * turning notifications on from the card updates the bell at once and a
 * choice made in one tab reaches the others.
 *
 * The server keeps only tokens and prefs (sealed to clients), so this device's
 * own memory of what the guest chose lives here.
 */

import { useSyncExternalStore } from "react";
import { currentInviteTier } from "@/lib/guest/inviteTier";
import {
  currentPermission,
  currentSupport,
  currentUser,
  dropDevice,
  ensureRegistration,
  ensureUser,
  fetchToken,
  removeSubscription,
  requestPermission,
  saveSubscription,
} from "./client";
import {
  EMPTY_LOCAL,
  NO_PREFS,
  PUSH_ENABLED,
  STORAGE_KEY,
  anyOn,
  needsResave,
  parseLocal,
  type Permission,
  type PushLocal,
  type PushPrefs,
  type PushSupport,
} from "./state";

export interface PushSnapshot {
  /** Null until checked on the client: the server render shows nothing. */
  support: PushSupport | null;
  permission: Permission;
  local: PushLocal;
  busy: boolean;
  error: boolean;
  /** The "blocked in your browser" note is open this session (until OK). */
  deniedNoticeOpen: boolean;
}

const SERVER_SNAPSHOT: PushSnapshot = {
  support: null,
  permission: "default",
  local: EMPTY_LOCAL,
  busy: false,
  error: false,
  deniedNoticeOpen: false,
};

let snapshot: PushSnapshot = SERVER_SNAPSHOT;
let initialised = false;
const listeners = new Set<() => void>();

function set(patch: Partial<PushSnapshot>) {
  snapshot = { ...snapshot, ...patch };
  listeners.forEach((listener) => listener());
}

function setLocal(local: PushLocal) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(local));
  } catch {
    // Private mode or storage full: the choice holds for this visit only.
  }
  set({ local });
}

function readLocal(): PushLocal {
  try {
    return parseLocal(localStorage.getItem(STORAGE_KEY));
  } catch {
    return EMPTY_LOCAL;
  }
}

function init() {
  if (initialised || typeof window === "undefined" || !PUSH_ENABLED) return;
  initialised = true;
  set({ support: currentSupport(), permission: currentPermission(), local: readLocal() });

  // A change in the browser's site settings, or a choice made in another tab.
  navigator.permissions
    ?.query({ name: "notifications" as PermissionName })
    .then((status) => {
      status.addEventListener("change", () => set({ permission: currentPermission() }));
    })
    .catch(() => {});
  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEY) set({ local: parseLocal(event.newValue) });
  });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  init();
  return () => {
    listeners.delete(listener);
  };
}

export function usePush(): PushSnapshot {
  return useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => SERVER_SNAPSHOT
  );
}

/**
 * The `resync` in flight, if any (it never rejects). A change of mind waits
 * for it: a re-save landing after the guest turned something off would quietly
 * put the old choice back on the server.
 */
let resyncRun: Promise<void> | null = null;

/**
 * Saves this device under the current account, and remembers what was saved.
 * The invite is the one this visit shows, else the one saved before: a visit
 * that doesn't say (a bare link, the venue QR) never loses it, even when the
 * guest has since signed in as someone new.
 */
async function saveDevice(prefs: PushPrefs, locale: string): Promise<void> {
  const token = await fetchToken(await ensureRegistration());
  const user = await ensureUser();
  const clean: PushPrefs = { ...prefs, photos: false };
  const tier = currentInviteTier() ?? snapshot.local.tier;
  await saveSubscription(token, clean, locale, tier);
  setLocal({
    ...snapshot.local,
    decision: "on",
    prefs: clean,
    token,
    uid: user.uid,
    locale,
    tier,
    savedAt: Date.now(),
  });
}

export type TurnOnOutcome = "on" | "denied" | "dismissed" | "failed";

/**
 * The tap on "Turn on" (or a bell toggle while off). Call it straight from the
 * click handler: the permission prompt is the first thing it does.
 */
export async function turnOn(prefs: PushPrefs, locale: string): Promise<TurnOnOutcome> {
  if (snapshot.busy) return "failed";
  const asked = requestPermission();
  set({ busy: true, error: false });
  try {
    const permission = await asked;
    set({ permission });
    if (permission !== "granted") {
      set({ busy: false });
      return permission === "denied" ? "denied" : "dismissed";
    }
    await saveDevice(prefs, locale);
    set({ busy: false });
    return "on";
  } catch {
    set({ busy: false, error: true });
    return "failed";
  }
}

/** A bell toggle. All off is the same as turning notifications off. */
export async function changePrefs(prefs: PushPrefs, locale: string): Promise<void> {
  if (!anyOn(prefs)) {
    await turnOff();
    return;
  }
  if (snapshot.local.decision !== "on" || snapshot.permission !== "granted") {
    await turnOn(prefs, locale);
    return;
  }
  if (snapshot.busy) return;
  set({ busy: true, error: false });
  try {
    await resyncRun;
    await saveDevice(prefs, locale);
    set({ busy: false });
  } catch {
    set({ busy: false, error: true });
  }
}

/**
 * Off from the bell: this device leaves the server's list, and stops receiving
 * pushes itself, so a copy of its token still saved under an earlier account
 * (an anonymous session from before the number was verified) is dead too.
 */
export async function turnOff(): Promise<void> {
  if (snapshot.busy) return;
  set({ busy: true, error: false });
  try {
    await resyncRun;
    if (snapshot.local.token) await removeSubscription(snapshot.local.token);
    await dropDevice();
    setLocal({ ...snapshot.local, decision: "off", prefs: NO_PREFS, token: null, savedAt: null });
    set({ busy: false });
  } catch {
    set({ busy: false, error: true });
  }
}

/** "Not now" on the card. The card stays away on this device; the bell remains. */
export function notNow() {
  setLocal({ ...snapshot.local, decision: snapshot.local.decision ?? "later" });
}

/**
 * The blocked-in-browser note is shown once: marked as shown the moment it
 * first appears, and kept open for the rest of the visit until OK.
 */
export function openDeniedNotice() {
  if (snapshot.local.deniedNoticeShown && !snapshot.deniedNoticeOpen) return;
  if (!snapshot.local.deniedNoticeShown) setLocal({ ...snapshot.local, deniedNoticeShown: true });
  if (!snapshot.deniedNoticeOpen) set({ deniedNoticeOpen: true });
}

export function closeDeniedNotice() {
  set({ deniedNoticeOpen: false });
}

/** uid|locale|invite last checked this page load: a client-side navigation doesn't re-check. */
let lastChecked = "";

/**
 * Keeps an "on" device's server entry current: re-saves when the FCM token
 * rotated, when the guest became someone else (an anonymous voter verifying a
 * number moves the token to their phone uid), when they switched language, when
 * they came in on a different invite, or weekly. Silent: permission is already granted, so nothing prompts.
 */
export async function resync(locale: string): Promise<void> {
  if (resyncRun || snapshot.busy) return;
  if (snapshot.local.decision !== "on" || snapshot.permission !== "granted") return;
  if (snapshot.support !== "supported") return;
  resyncRun = resave(locale);
  await resyncRun;
  resyncRun = null;
}

async function resave(locale: string): Promise<void> {
  try {
    const user = await currentUser();
    if (!user) return;
    const tier = currentInviteTier();
    const key = `${user.uid}|${locale}|${tier}`;
    if (key === lastChecked) return;
    lastChecked = key;
    const token = await fetchToken(await ensureRegistration());
    const current = { token, uid: user.uid, locale, tier, nowMs: Date.now() };
    if (!needsResave(snapshot.local, current)) return;
    const saving = tier ?? snapshot.local.tier;
    await saveSubscription(token, snapshot.local.prefs, locale, saving);
    setLocal({ ...snapshot.local, token, uid: user.uid, locale, tier: saving, savedAt: Date.now() });
  } catch {
    // Offline or FCM unreachable: the next page load tries again.
  }
}

const SIGN_OUT_WAIT_MS = 3_000;

/**
 * "Not you? Sign out": the pings this phone was set up for belonged to the
 * guest leaving, so the device comes off their list and forgets the choice.
 * Best effort — a failure or a stalled connection never holds up signing out,
 * and `dropDevice` stops the pings on this phone even when the server can't be
 * told.
 */
export async function forgetOnSignOut(): Promise<void> {
  if (!PUSH_ENABLED) return;
  const local = readLocal();
  if (local.token) {
    await Promise.all([
      Promise.race([
        removeSubscription(local.token).catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, SIGN_OUT_WAIT_MS)),
      ]),
      dropDevice(),
    ]);
  }
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {}
  if (initialised) set({ local: EMPTY_LOCAL });
}
