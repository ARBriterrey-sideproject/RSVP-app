/**
 * Helpers shared by every Cloud Functions module: the Admin SDK handles, the
 * region and App Check switch, the staff rank table, event ids and windows,
 * input checks, and the gallery's Storage URL helpers.
 *
 * They live here, not in index.ts, so feature modules (faceSearch.ts and the
 * rest) can import them without a circular import through index.ts. Anything
 * importing this module gets `initializeApp()` run first, exactly once.
 */

import { randomUUID } from "node:crypto";
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { HttpsError } from "firebase-functions/v2/https";
import { logger } from "firebase-functions/v2";

initializeApp();
export const db = getFirestore();

// asia-south1 (Mumbai) — guests and the couple are in India; this is the
// nearest region and it must match getFunctions(app, region) on the client.
export const REGION = "asia-south1";

// Set by the Functions emulator itself (firebase-tools), not something this
// repo configures. App Check is enforced everywhere except under the
// emulator, since there is no App Check emulator wired up (see
// firebase.json) and the client skips initializeAppCheck for the same
// reason — see the USE_EMULATOR branch in src/lib/firebase/client.ts.
// Off under the emulator (no App Check emulator) and on the staging project,
// which has no reCAPTCHA v3 key registered. Production stays enforced.
export const ENFORCE_APP_CHECK =
  process.env.FUNCTIONS_EMULATOR !== "true" && process.env.GCLOUD_PROJECT !== "rsvp-staging-arb";

export const EVENT_IDS = [
  "engagement",
  "mehendi",
  "haldi",
  "sangeet",
  "wedding",
  "reception",
] as const;

/**
 * Events hidden from guests until a `hiddenEventIds` saved to `config/live`
 * replaces this list. Mirrors `hiddenEventIds` in src/content/wedding.config.ts
 * — functions don't import the config, so change both together.
 */
export const DEFAULT_HIDDEN_EVENT_IDS: readonly string[] = ["mehendi"];

/**
 * The last day the gallery stays online (the couple's 3-month base after the
 * wedding; an admin moves it when an extension is bought). Mirrors
 * `photos.keepUntil` in src/content/wedding.config.ts. After it, guests lose
 * the gallery, search and downloads; the photos themselves are deleted by
 * functions/scripts/purge-gallery.mjs, run by hand — never automatically.
 */
export const DEFAULT_GALLERY_KEEP_UNTIL = "2027-03-30";

/**
 * The day face-search data is deleted (lawyer-confirmed, 23 Dec 2026). Not
 * movable from the dashboard: unlike the gallery, it is never extended.
 * Mirrors `photos.faceSearch.retainUntil` in src/content/wedding.config.ts.
 */
export const DEFAULT_FACE_RETAIN_UNTIL = "2027-01-29";

/** Today's date in India, `YYYY-MM-DD`. */
export function indiaDate(now = Date.now()): string {
  return new Date(now + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** `config/live`'s keep-until date when valid, else the compiled default. */
export function galleryKeepUntil(live: Record<string, unknown>): string {
  const saved = live.galleryKeepUntil;
  return typeof saved === "string" && /^\d{4}-\d{2}-\d{2}$/.test(saved)
    ? saved
    : DEFAULT_GALLERY_KEEP_UNTIL;
}

/** Past the end of the keep-until day, India time. */
export function galleryExpired(live: Record<string, unknown>, now = Date.now()): boolean {
  return now > Date.parse(`${galleryKeepUntil(live)}T23:59:59+05:30`);
}

/** What guests are shown: the couple's switch, and only until the keep-until date. */
export function galleryVisibleToGuests(live: Record<string, unknown>): boolean {
  return live.galleryOpen === true && !galleryExpired(live);
}

/** The overlay's saved list when there is one, else the compiled default. */
export function effectiveHiddenIds(saved: unknown): readonly unknown[] {
  return Array.isArray(saved) ? saved : DEFAULT_HIDDEN_EVENT_IDS;
}

/**
 * Staff roles: a nested ladder plus a lane.
 *
 * ── STAFF RANKS ── the same table lives in FOUR places that change together:
 * src/lib/auth/roles.ts, this file, and roleRank() in firestore.rules and
 * storage.rules.
 *
 *   coordinator  2   ┐
 *   couple       3   ├ the ladder: each rank holds everything below it
 *   admin        4   ┘
 *
 *   photographer     a lane, not a rung: review, slideshow and hiding shown
 *                    photos. It ranks 0 on the ladder, and each
 *                    lane check reads "photographer OR coordinator and up".
 *   dj               a lane too: the song queue and the DJ display, nothing
 *                    about guests. Checks read "dj OR coordinator and up"
 *                    (isDj below).
 *
 * Callables compare symbolic ranks (RANK.couple), never numbers.
 */
export const STAFF_ROLES = ["photographer", "dj", "coordinator", "couple", "admin"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

/** Roles on the ladder. A lane role isn't one, so it has no entry. */
export const RANK = {
  coordinator: 2,
  couple: 3,
  admin: 4,
} as const;

export function rankOf(role: unknown): number {
  return typeof role === "string" && role in RANK
    ? RANK[role as keyof typeof RANK]
    : 0;
}

export function isPhotographer(role: unknown): boolean {
  return role === "photographer";
}

/** The DJ lane: the dj role itself, or coordinator and up. */
export function isDj(role: unknown): boolean {
  return role === "dj" || rankOf(role) >= RANK.coordinator;
}

/**
 * The DJ is often a guest helping out, so a DJ account keeps guest features
 * unless the couple/admin switch `djGuestFeatures` off in config/live (absent
 * means on). Called by every guest callable; mirrors isSignedIn() in
 * firestore.rules and storage.rules.
 */
export async function rejectDjIfGuestOff(
  auth: { token?: Record<string, unknown> } | undefined
): Promise<void> {
  if (auth?.token?.role !== "dj") return;
  const live = await db.collection("config").doc("live").get();
  if (live.get("djGuestFeatures") === false) {
    throw new HttpsError(
      "permission-denied",
      "The DJ account can't use guest features right now."
    );
  }
}

/** A camera's folder name; the same shape `PHOTOGRAPHER_SLUG` checks at ingest. */
export const CAMERA_SLUG = /^[a-z0-9-]{1,32}$/;
export const MAX_CAMERAS_PER_ACCOUNT = 10;

/**
 * The cameras a photographer account may review, from its `cameras` claim.
 * Only the photographer rank is scoped: coordinator and up see every camera.
 * A photographer with no cameras assigned sees none (fail closed).
 */
export function camerasOf(token: Record<string, unknown> | undefined): string[] {
  const raw = token?.cameras;
  if (!Array.isArray(raw)) return [];
  return raw.filter((c): c is string => typeof c === "string" && CAMERA_SLUG.test(c));
}

/** The custom-claims object for a role: `cameras` rides along for photographers only. */
export function claimsFor(role: StaffRole | null, cameras: readonly string[] | null | undefined) {
  if (!role) return {};
  return role === "photographer" && cameras?.length ? { role, cameras: [...cameras] } : { role };
}

/**
 * Photographers use a staff account for review and gallery tasks. Guest
 * features (RSVP, chat, polls, songs, gallery hearts/credits/downloads, face
 * search) refuse it, so a photographer account can't take part as a guest.
 * Mirrors isSignedIn() in both .rules files.
 */
export function rejectPhotographer(auth: { token?: Record<string, unknown> } | undefined): void {
  if (isPhotographer(auth?.token?.role)) {
    throw new HttpsError(
      "permission-denied",
      "Photographer accounts can't use guest features."
    );
  }
}

/**
 * One identity string per person, whichever way they sign in:
 * `email:<lowercased>` or `phone:<e164>`. Both rosters above, the approval
 * collection below, and `staffPhotoAccess` all key off this same space, so a
 * coordinator who switches from a password to Google keeps everything.
 *
 * Email is preferred over phone when a token carries both, matching the branch
 * order in `syncRole`.
 */
export function rosterIdentity(
  auth: { token: { email?: unknown; phone_number?: unknown } } | undefined
): string | null {
  const email = String(auth?.token.email ?? "").trim().toLowerCase();
  if (email) return `email:${email}`;
  const phone = String(auth?.token.phone_number ?? "").trim();
  if (phone) return `phone:${phone}`;
  return null;
}

/**
 * A coordinator has no photo access by default (see the tightened `photos/`
 * rule in storage.rules) — the couple opts specific people in, one at a time,
 * via `setStaffPhotoAccess`. Couple and admin never need an entry: they pass
 * by rank.
 */
export async function hasPhotoAccess(identity: string | null): Promise<boolean> {
  if (!identity) return false;
  const snap = await db.collection("staffPhotoAccess").doc(identity).get();
  return snap.get("allowed") === true;
}

export function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new HttpsError("invalid-argument", message);
}

/**
 * ISO 8601 instant with an explicit offset, e.g. 2026-12-29T11:28:00+05:30.
 *
 * `Date.parse` alone is far too permissive — it accepts "December 29" and
 * resolves it against the current year in the *server's* zone, so a half-typed
 * value would be stored as a real timestamp in the wrong place instead of being
 * rejected. The shape has to be checked before the value is.
 */
export const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?([+-]\d{2}:\d{2}|Z)$/;

export function parseInstant(value: unknown, field: string): string {
  assert(typeof value === "string", `${field} must be a string`);
  assert(INSTANT.test(value as string), `${field} must be an ISO 8601 instant`);
  assert(!Number.isNaN(Date.parse(value as string)), `${field} is not a real date`);
  return value as string;
}

/**
 * Fallback event windows, duplicated from wedding.config.ts because Functions
 * is a separate npm package with no import path into src/content — same
 * precedent as RANK/STAFF_ROLES above, which duplicate src/lib/auth/roles.ts
 * for the same reason. Overridden by config/live's events.{eventId} when the
 * couple has moved a time, same overlay-first-then-literal order the client
 * reads through. A schedule change in wedding.config.ts needs a matching edit
 * here or the song-request cutoff silently desyncs from what guests see.
 */
export const EVENT_START_TIMES: Record<string, { startsAt: string; endsAt: string }> = {
  engagement: { startsAt: "2026-12-28T17:00:00+05:30", endsAt: "2026-12-28T18:30:00+05:30" },
  mehendi: { startsAt: "2026-12-29T13:00:00+05:30", endsAt: "2026-12-29T15:00:00+05:30" },
  haldi: { startsAt: "2026-12-29T08:00:00+05:30", endsAt: "2026-12-29T10:00:00+05:30" },
  sangeet: { startsAt: "2026-12-29T18:30:00+05:30", endsAt: "2026-12-29T21:30:00+05:30" },
  wedding: { startsAt: "2026-12-30T10:00:00+05:30", endsAt: "2026-12-30T14:00:00+05:30" },
  reception: { startsAt: "2026-12-30T18:30:00+05:30", endsAt: "2026-12-30T21:00:00+05:30" },
};

/**
 * The song queue: which events take requests, and when they stop. Requests
 * close 30 minutes before the event's real, overlay-adjusted start — guests
 * should be dancing, not on their phones. Used by the queue callables in
 * index.ts and by the "song requests are open" push in notifications.ts.
 */
export const SONG_REQUEST_CUTOFF_MS = 30 * 60 * 1000;
/** DJ requests are a Sangeet thing only — no other ceremony has a DJ. */
export const SONG_REQUEST_EVENT_ID = "sangeet";

export const GALLERY_PHOTO_ID = /^[A-Za-z0-9_-]{8,64}$/;

export type Bucket = ReturnType<ReturnType<typeof getStorage>["bucket"]>;

export function parseHttpsUrl(value: unknown, field: string): string {
  assert(typeof value === "string", `${field} must be a string`);
  const text = (value as string).trim();
  assert(text.length <= 500, `${field} is too long`);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new HttpsError("invalid-argument", `${field} must be a web address`);
  }
  assert(url.protocol === "https:", `${field} must start with https://`);
  return url.toString();
}

/**
 * Firebase download-token URLs — the same shape `getDownloadURL()` returns.
 * Not `getSignedUrl()`: signing needs a service-account key or IAM signBlob
 * permission on the runtime service account, which neither the Storage
 * emulator nor a default Gen2 function has. A token is plain object metadata,
 * so it works the same in both places. A token URL is
 * served without consulting storage.rules, which is the point: the rules close
 * `gallery-derived/` to every client, and whoever holds the URL can fetch
 * that one copy. Hiding a photo replaces the token, so links already handed
 * out stop working.
 */
export function storageTokenUrl(bucketName: string, path: string, token: string): string {
  const emulatorHost = process.env.STORAGE_EMULATOR_HOST;
  const base = emulatorHost
    ? `${emulatorHost.replace(/\/$/, "")}/v0`
    : "https://firebasestorage.googleapis.com/v0";
  return `${base}/b/${encodeURIComponent(bucketName)}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
}

export async function saveDerivedCopy(
  bucket: Bucket,
  path: string,
  data: Buffer
): Promise<string> {
  const token = randomUUID();
  await bucket.file(path).save(data, {
    resumable: false,
    contentType: "image/jpeg",
    metadata: {
      // Private: a hidden photo's old URL must not live on in a shared cache.
      cacheControl: "private, max-age=86400",
      metadata: { firebaseStorageDownloadTokens: token },
    },
  });
  return storageTokenUrl(bucket.name, path, token);
}

/**
 * A fresh token for a derived copy, with every old one gone.
 *
 * Not `setMetadata`: `firebaseStorageDownloadTokens` is a comma-separated list,
 * and the Storage emulator *appends* a new value to it rather than replacing
 * it — the old URL went on working after a "rotation" (caught by
 * tests/functions/gallery.test.ts). Re-creating the object leaves no room for
 * either behaviour: the copy is at most a few hundred KB, so it is downloaded,
 * deleted and saved again carrying only the new token.
 */
export async function rotateDownloadToken(
  bucket: Bucket,
  path: unknown
): Promise<string | null> {
  if (typeof path !== "string" || !path) return null;
  const file = bucket.file(path);
  try {
    const [data] = await file.download();
    await file.delete();
    return await saveDerivedCopy(bucket, path, data);
  } catch (error) {
    logger.warn("gallery token rotation failed", { path, error: String(error) });
    return null;
  }
}
