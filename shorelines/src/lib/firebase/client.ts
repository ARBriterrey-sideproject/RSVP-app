"use client";

import { getApp, getApps, initializeApp, type FirebaseApp } from "firebase/app";
import { initializeAppCheck, ReCaptchaV3Provider } from "firebase/app-check";
import { connectAuthEmulator, getAuth, type Auth } from "firebase/auth";
import {
  connectFirestoreEmulator,
  getFirestore,
  type Firestore,
} from "firebase/firestore";
import {
  connectFunctionsEmulator,
  getFunctions,
  type Functions,
} from "firebase/functions";
import {
  connectStorageEmulator,
  getStorage,
  type FirebaseStorage,
} from "firebase/storage";

/**
 * Browser-side Firebase. Everything here is lazy: nothing initialises at import
 * time, so this module is safe to pull into a Server Component's dependency
 * graph without trying to boot Firebase during SSR.
 */

const USE_EMULATOR =
  process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATOR === "true";

const FIRESTORE_EMULATOR_PORT = Number.parseInt(
  process.env.NEXT_PUBLIC_FIRESTORE_EMULATOR_PORT ?? "8080",
  10
);

/**
 * With the emulator these values are never validated, so any non-empty string
 * works. That is what lets the whole app run before a real project exists.
 */
const config = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY ?? "demo-api-key",
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN ?? "localhost",
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? "demo-shorelines",
  /*
   * The fallback is the Storage emulator's *default* bucket name, not the bare
   * project id: Storage triggers (processGalleryPhoto) listen on the default
   * bucket, and an upload to "demo-shorelines" landed in a bucket nothing was
   * watching. `||` rather than `??` so an empty value copied from
   * .env.example falls back too. Production sets the real bucket explicitly.
   */
  storageBucket:
    process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ||
    `${process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? "demo-shorelines"}.appspot.com`,
  messagingSenderId:
    process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID ?? "000000000000",
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID ?? "demo-app-id",
};

/**
 * Hosts that run Google sign-in on their own domain instead of on
 * `<project>.firebaseapp.com`. Comma-separated, e.g. "rsvp-staging.arbriterrey.com".
 *
 * Why: with the default auth domain, sign-in relies on a firebaseapp.com
 * iframe inside our page keeping its own storage. Safari (always in private
 * mode, and with ITP) and current Chrome partition or block that storage, so
 * the popup or redirect comes back and the guest is still signed out, with no
 * error. Firebase's fix ("redirect best practices", option 3) is to serve its
 * sign-in pages from the site's own domain, which next.config.ts does by
 * proxying /__/auth/* and /__/firebase/*.
 *
 * A host goes on this list only once https://<host>/__/auth/handler is an
 * authorised redirect URI on the project's OAuth web client (Google Cloud
 * console, APIs & Services, Credentials). Listed without that, Google refuses
 * the sign-in with redirect_uri_mismatch. Hosts not listed, such as one-off
 * Vercel preview URLs, keep the default auth domain, so an unset variable
 * changes nothing.
 */
const SAME_SITE_AUTH_HOSTS = (process.env.NEXT_PUBLIC_FIREBASE_AUTH_PROXY_HOSTS ?? "")
  .split(",")
  .map((host) => host.trim().toLowerCase())
  .filter(Boolean);

function authDomain(): string {
  if (USE_EMULATOR || typeof window === "undefined") return config.authDomain;
  const host = window.location.host.toLowerCase();
  return SAME_SITE_AUTH_HOSTS.includes(host) ? host : config.authDomain;
}

let emulatorsConnected = false;

function app(): FirebaseApp {
  return getApps().length ? getApp() : initializeApp({ ...config, authDomain: authDomain() });
}

/**
 * Connecting an emulator twice throws. Next's Fast Refresh re-runs modules
 * freely, so this guard is load-bearing in dev, not defensive clutter.
 */
function connectEmulatorsOnce(
  auth: Auth,
  db: Firestore,
  fns: Functions,
  storage: FirebaseStorage
) {
  if (!USE_EMULATOR || emulatorsConnected) return;
  emulatorsConnected = true;

  connectAuthEmulator(auth, "http://127.0.0.1:9099", {
    disableWarnings: true,
  });
  // Port overridable for the same reason the rules suites allow it (see
  // tests/rules/env.ts): 8080 is a popular port, and someone else's container
  // sitting on it shouldn't make the app unrunnable locally. Move it here
  // and in firebase.json together. (The Functions port, 5001, is also
  // hardcoded in src/lib/wedding/live.ts, which reads config/live through the
  // getWeddingLive function.)
  connectFirestoreEmulator(db, "127.0.0.1", FIRESTORE_EMULATOR_PORT);
  connectFunctionsEmulator(fns, "127.0.0.1", 5001);
  connectStorageEmulator(storage, "127.0.0.1", 9199);
}

let appCheckInitialized = false;

/**
 * Skipped under the emulator: there's no App Check emulator wired up (see
 * firebase.json), the callables don't enforce it there either (see
 * ENFORCE_APP_CHECK in functions/src/index.ts), and calling out to a real
 * reCAPTCHA endpoint would break the "fully offline" emulator workflow.
 *
 * Skipped for real, too, until NEXT_PUBLIC_FIREBASE_RECAPTCHA_SITE_KEY is
 * set — that means a reCAPTCHA v3 site key registered against this Firebase
 * project's App Check config in the console, a manual step this can't do.
 * Same double-init guard as connectEmulatorsOnce: Fast Refresh re-runs this
 * module, and initializeAppCheck throws if called twice on one app.
 */
function initAppCheckOnce(instance: FirebaseApp) {
  if (USE_EMULATOR || appCheckInitialized) return;
  const siteKey = process.env.NEXT_PUBLIC_FIREBASE_RECAPTCHA_SITE_KEY;
  if (!siteKey) return;
  appCheckInitialized = true;

  initializeAppCheck(instance, {
    provider: new ReCaptchaV3Provider(siteKey),
    isTokenAutoRefreshEnabled: true,
  });
}

export function getFirebase() {
  const instance = app();
  const auth = getAuth(instance);
  const db = getFirestore(instance);
  // Functions region must match the region the callables are deployed to.
  const functions = getFunctions(instance, "asia-south1");
  const storage = getStorage(instance);

  connectEmulatorsOnce(auth, db, functions, storage);
  initAppCheckOnce(instance);

  return { app: instance, auth, db, functions, storage };
}

export { USE_EMULATOR };
