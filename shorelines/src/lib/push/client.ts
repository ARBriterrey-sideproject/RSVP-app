"use client";

/**
 * Push notifications, the browser half: the service worker registration, the
 * FCM token, and the two callables. Everything Firebase Messaging is imported
 * on demand, so a guest who never turns notifications on never downloads it.
 */

import { signInAnonymously, type User } from "firebase/auth";
import { httpsCallable } from "firebase/functions";
import type { Tier } from "@/content/wedding";
import { getFirebase } from "@/lib/firebase/client";
import { detectIOS, isStandaloneDisplay } from "@/lib/guest/platform";
import { VAPID_KEY, pushSupport, type Permission, type PlatformFacts, type PushPrefs, type PushSupport } from "./state";

export function platformFacts(): PlatformFacts {
  return {
    isIOS: detectIOS(navigator.userAgent, navigator.maxTouchPoints),
    standalone: isStandaloneDisplay(
      window.matchMedia("(display-mode: standalone)").matches,
      (navigator as { standalone?: boolean }).standalone
    ),
    userAgent: navigator.userAgent,
    hasServiceWorker: "serviceWorker" in navigator,
    hasPushManager: "PushManager" in window,
    hasNotification: "Notification" in window,
  };
}

export function currentSupport(): PushSupport {
  return pushSupport(platformFacts());
}

export function currentPermission(): Permission {
  return typeof Notification === "undefined" ? "default" : Notification.permission;
}

/**
 * Asks the browser. Must be the first await in a tap handler: Safari only
 * shows the prompt while the tap's user activation is still live, so nothing
 * (no import, no network) may run before it.
 */
export function requestPermission(): Promise<Permission> {
  if (typeof Notification === "undefined") return Promise.resolve("denied");
  return Notification.requestPermission();
}

const READY_TIMEOUT_MS = 15_000;

/**
 * The app's own `/sw.js` is what receives pushes — not a second
 * firebase-messaging-sw.js. Production registers it on every page
 * (ServiceWorkerRegister); `next dev` doesn't, so here it's registered on
 * opt-in as `/sw.js?push-only=1`, which skips the offline cache (see sw.js).
 */
export async function ensureRegistration(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration("/");
  if (!existing) {
    const url = process.env.NODE_ENV === "production" ? "/sw.js" : "/sw.js?push-only=1";
    await navigator.serviceWorker.register(url);
  }
  return Promise.race([
    navigator.serviceWorker.ready,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("service worker never became ready")), READY_TIMEOUT_MS)
    ),
  ]);
}

/** This device's FCM token. Needs permission already granted; never prompts. */
export async function fetchToken(registration: ServiceWorkerRegistration): Promise<string> {
  const { getMessaging, getToken, isSupported } = await import("firebase/messaging");
  if (!(await isSupported())) throw new Error("push is not supported in this browser");
  const { app } = getFirebase();
  return getToken(getMessaging(app), {
    vapidKey: VAPID_KEY,
    serviceWorkerRegistration: registration,
  });
}

const DROP_TIMEOUT_MS = 3_000;

/**
 * Stops this browser receiving pushes at all, whatever the server still has
 * saved: with its push subscription gone the old token is dead, and the server
 * drops it at the next send. Best effort, and never waits long. Not Firebase's
 * `deleteToken`, which registers a firebase-messaging-sw.js we don't have when
 * nothing has asked for a token this visit. The next `getToken` makes a new one.
 */
export async function dropDevice(): Promise<void> {
  const drop = async () => {
    const registration = await navigator.serviceWorker?.getRegistration("/");
    const subscription = await registration?.pushManager?.getSubscription();
    await subscription?.unsubscribe();
  };
  await Promise.race([
    drop().catch(() => {}),
    new Promise<void>((resolve) => setTimeout(resolve, DROP_TIMEOUT_MS)),
  ]);
}

/**
 * The account the subscription is saved under. Anyone signed in will do,
 * anonymous included; a guest with no session at all (landing straight on
 * Today) gets an anonymous one, as /polls and /photos would give them.
 */
export async function ensureUser(): Promise<User> {
  const { auth } = getFirebase();
  await auth.authStateReady();
  if (auth.currentUser) return auth.currentUser;
  return (await signInAnonymously(auth)).user;
}

export async function currentUser(): Promise<User | null> {
  const { auth } = getFirebase();
  await auth.authStateReady();
  return auth.currentUser;
}

/** With no `tier`, the server keeps whichever one it already has. */
export async function saveSubscription(
  token: string,
  prefs: PushPrefs,
  locale: string,
  tier: Tier | null
): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable(functions, "savePushSubscription")({
    token,
    prefs,
    locale,
    ...(tier ? { tier } : {}),
  });
}

export async function removeSubscription(token: string): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable(functions, "removePushSubscription")({ token });
}
