/**
 * "Your photos" — face search, server side. docs/Face_Search_Build.md (v3).
 *
 * v3 is opt-in, after the lawyer's advice of 26 Dec 2026:
 *
 * - **Face data exists only for adults who switch face search on.** Opting in
 *   (`acceptFaceSearchConsent`) and then taking a selfie (`enrolFace`) stores
 *   one face for that guest in the Rekognition collection. The selfie itself
 *   lives in memory for the length of the call and is never written anywhere.
 * - **Gallery faces are compared, never kept.** `scanGalleryFaces` finds each
 *   shown photo's faces with an age estimate, leaves out anyone who looks
 *   under 18 before any comparison, compares each adult face with the
 *   opted-in guests' faces, and records a match only for a guest who matches.
 *   Nothing about a face that matches nobody is kept — only where the adult
 *   faces sit in the photo, so a later re-check needn't look at it again.
 * - **Guests who opt in later are caught up in batches.** Each re-check costs
 *   a Rekognition call per adult face in the gallery, so
 *   `faceSearchHousekeeping` re-checks the photos compared before the newest
 *   opt-in at most every FACE_RESCAN_MIN_MINUTES. New photos are checked
 *   against everyone as they arrive.
 * - **"Delete my data"** (`acceptFaceSearchConsent` with `withdraw`) removes
 *   the guest's face, matches, consent, limits and log rows straight away.
 *   The hourly sweep deletes any face no opted-in guest's record names, so a
 *   failed delete can't leave one behind.
 * - **Everything goes on the retention date** (`purgeFaceSearchData`).
 *
 * Collections, all closed to clients (firestore.rules):
 *   faceSearchConsents/{uid}   { version, adult, acceptedAt, faceId?, enrolled?,
 *                                enrolledAt?, enrollingAt? }
 *   faceMatches/{uid}__{photo} { uid, photoId, similarity, matchedAt }
 *   faceSearchState/scan       { lastEnrolledAt, rescanStartedAt, lastSweepAt }
 *   faceSearchState/purge      { purgedAt, retainUntil } — the retention run
 *   faceSearchQuota/{uid}      { windowStart, attempts, hideDay, hides }
 *   faceSearchLog/{auto}       { uid, matches, threshold, createdAt } — counts only
 * Retired by v3 and emptied by the housekeeping: galleryFaces and
 * faceDeletionQueue (v2 stored every adult's face from every photo).
 */

import { getStorage } from "firebase-admin/storage";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { onDocumentWritten } from "firebase-functions/v2/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { logger } from "firebase-functions/v2";
import sharp from "sharp";
import { faceMinAge, isMinorFace } from "./faceAge";
import {
  FakeFaceIndex,
  MIN_FACE_PX,
  RekognitionFaceIndex,
  cropFace,
  workingCopy,
  type FaceBox,
  type FaceIndex,
} from "./faceIndex";
import { eventAt, liveWindows } from "./gallerySort";
import {
  DEFAULT_FACE_RETAIN_UNTIL,
  ENFORCE_APP_CHECK,
  EVENT_START_TIMES,
  GALLERY_PHOTO_ID,
  RANK,
  REGION,
  assert,
  db,
  effectiveHiddenIds,
  galleryVisibleToGuests,
  indiaDate,
  rankOf,
  rejectPhotographer,
  rotateDownloadToken,
} from "./shared";

/**
 * Mirrors `photos.faceSearch.consentVersion` in src/content/wedding.config.ts.
 * Bump both when the notice or its facts change; everyone is asked again.
 * v2: adults only. v3: opt-in — face data only for guests who switch it on.
 */
export const FACE_CONSENT_VERSION = "v3";

/**
 * Stamped on `galleryPhotos.faceScanVersion` when a photo is checked. v2
 * indexed gallery faces; a photo below 3 is checked again and never returned.
 */
const FACE_SCAN_VERSION = 3;

/** Setup doc §5.3 starting points — tune on the labelled test set (§9). */
const MATCH_THRESHOLD = Number(process.env.FACE_MATCH_THRESHOLD ?? 90);
const MATCH_THRESHOLD_LOW = Number(process.env.FACE_MATCH_THRESHOLD_LOW ?? 80);
/** Selfie attempts an hour: each one is a paid Rekognition call. */
const ENROL_ATTEMPTS_PER_HOUR = Number(process.env.FACE_ENROLS_PER_HOUR ?? 15);
/** A guest hiding photos of themselves; generous, but not unbounded. */
const HIDES_PER_DAY = 50;
const MAX_SCAN_ATTEMPTS = 5;
/** A 1280 px selfie is ~300 KB; this leaves room for a phone that ignored us. */
const MAX_SELFIE_BYTES = 4 * 1024 * 1024;
/**
 * The shortest gap between catch-up re-checks for guests who opted in after
 * photos were checked. Each one costs a Rekognition call per adult face in the
 * gallery (about $1 per 1,000), so it is batched.
 */
const RESCAN_MIN_MS = Number(process.env.FACE_RESCAN_MIN_MINUTES ?? 120) * 60_000;
/** How often the sweep reconciles the collection with the consent records. */
const SWEEP_EVERY_MS = 60 * 60_000;
/** A selfie being stored right now; the sweep leaves that guest's face alone. */
const ENROLLING_GRACE_MS = 10 * 60_000;

const REKOGNITION_SECRETS = ["REKOGNITION_ACCESS_KEY_ID", "REKOGNITION_SECRET_ACCESS_KEY"];
const IS_EMULATOR = process.env.FUNCTIONS_EMULATOR === "true";
/**
 * The offline stand-in: under the Functions emulator, or when a test loads
 * this module against the emulators of a `demo-` project. Never AWS there.
 */
const USE_FAKE_INDEX =
  IS_EMULATOR ||
  (!!process.env.FIRESTORE_EMULATOR_HOST && String(process.env.GCLOUD_PROJECT ?? "").startsWith("demo-"));

/**
 * Firestore triggers must run in a region compatible with the database's
 * location. CHECK the production database location before deploying.
 */
const FACE_TRIGGER_REGION = REGION;

const UID = /^[A-Za-z0-9_-]{1,128}$/;

let cachedIndex: FaceIndex | null = null;

function faceIndexConfigured(): boolean {
  return (
    USE_FAKE_INDEX ||
    (!!process.env.REKOGNITION_ACCESS_KEY_ID && !!process.env.REKOGNITION_SECRET_ACCESS_KEY)
  );
}

function faceIndex(): FaceIndex {
  if (cachedIndex) return cachedIndex;
  if (USE_FAKE_INDEX) {
    cachedIndex = new FakeFaceIndex(db);
    return cachedIndex;
  }
  const accessKeyId = process.env.REKOGNITION_ACCESS_KEY_ID;
  const secretAccessKey = process.env.REKOGNITION_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) {
    throw new HttpsError("failed-precondition", "Face search isn't set up yet.");
  }
  cachedIndex = new RekognitionFaceIndex(
    process.env.REKOGNITION_COLLECTION ?? "wedding-amrutashubham-2026",
    {
      region: process.env.REKOGNITION_REGION ?? "ap-south-1",
      accessKeyId,
      secretAccessKey,
    }
  );
  return cachedIndex;
}

/** Throttling and outages are worth another go; a bad image isn't. */
function isTransient(error: unknown): boolean {
  const name = (error as { name?: string })?.name ?? "";
  return [
    "ThrottlingException",
    "ProvisionedThroughputExceededException",
    "InternalServerError",
    "ServiceUnavailableException",
    "LimitExceededException",
  ].includes(name);
}

/**
 * Rekognition refusing us, not the photo: a wrong or expired key, a missing
 * permission, a collection that isn't there. The photo is left "failed" until
 * `requeueSetupFailures` sees a check succeed.
 */
const SETUP_ERRORS = [
  "UnrecognizedClientException",
  "InvalidSignatureException",
  "ExpiredTokenException",
  "AccessDeniedException",
  "ResourceNotFoundException",
];

/** On, and not yet at the retention date (from which nothing new is made). */
export function faceSearchActive(live: Record<string, unknown>, now = Date.now()): boolean {
  return live.faceSearchEnabled === true && indiaDate(now) < DEFAULT_FACE_RETAIN_UNTIL;
}

async function liveConfig(): Promise<Record<string, unknown>> {
  return (await db.collection("config").doc("live").get()).data() ?? {};
}

const consentRef = (uid: string) => db.collection("faceSearchConsents").doc(uid);
const matchRef = (uid: string, photoId: string) =>
  db.collection("faceMatches").doc(`${uid}__${photoId}`);
const scanStateRef = () => db.collection("faceSearchState").doc("scan");

function validConsent(snap: FirebaseFirestore.DocumentSnapshot): boolean {
  return snap.exists && snap.get("version") === FACE_CONSENT_VERSION && snap.get("adult") === true;
}

async function deleteWhere(collection: string, field: string, value: string): Promise<number> {
  const snap = await db.collection(collection).where(field, "==", value).get();
  for (let i = 0; i < snap.docs.length; i += 400) {
    const batch = db.batch();
    for (const doc of snap.docs.slice(i, i + 400)) batch.delete(doc.ref);
    await batch.commit();
  }
  return snap.size;
}

async function anyoneEnrolled(): Promise<boolean> {
  const snap = await db.collection("faceSearchConsents").where("enrolled", "==", true).limit(1).get();
  return !snap.empty;
}

/* -------------------------------------------------------------------------
 * Checking gallery photos
 * ---------------------------------------------------------------------- */

/**
 * Checks a photo when it becomes visible and ready (or is queued again), and
 * drops its matches when it is deleted.
 *
 * Its own writes re-trigger it, so every branch is keyed off `faceStatus`:
 * absent or "pending" means "check me", anything else means "done or in hand".
 * The claim is a transaction, so two deliveries can't both check.
 *
 * Nothing is checked while the couple's switch is off; `backfillGalleryFaces`
 * catches up when it goes on.
 */
export const scanGalleryFaces = onDocumentWritten(
  {
    document: "galleryPhotos/{photoId}",
    region: FACE_TRIGGER_REGION,
    memory: "1GiB",
    timeoutSeconds: 300,
    // Keeps Rekognition under its per-account rate during a bulk approval.
    maxInstances: 5,
    concurrency: 2,
    secrets: REKOGNITION_SECRETS,
  },
  async (event) => {
    const photoId = event.params.photoId;
    const after = event.data?.after;
    if (!after?.exists) {
      await deleteWhere("faceMatches", "photoId", photoId);
      return;
    }
    const photo = after.data() ?? {};
    const wanted =
      photo.visible === true &&
      photo.status === "ready" &&
      (photo.faceStatus === undefined || photo.faceStatus === "pending") &&
      Number(photo.faceAttempts ?? 0) < MAX_SCAN_ATTEMPTS;
    if (!wanted) return;
    if (!faceSearchActive(await liveConfig())) return;
    await scanPhoto(photoId);
  }
);

/** Adult face boxes saved by an earlier check of this photo, if usable. */
function savedBoxes(photo: Record<string, unknown>): FaceBox[] | null {
  if (photo.faceBoxesVersion !== FACE_SCAN_VERSION || !Array.isArray(photo.faceBoxes)) return null;
  const boxes: FaceBox[] = [];
  for (const raw of photo.faceBoxes as unknown[]) {
    const b = raw as Partial<FaceBox> | null;
    if (
      !b ||
      typeof b.left !== "number" ||
      typeof b.top !== "number" ||
      typeof b.width !== "number" ||
      typeof b.height !== "number"
    ) {
      return null;
    }
    boxes.push({ left: b.left, top: b.top, width: b.width, height: b.height });
  }
  return boxes;
}

async function scanPhoto(photoId: string): Promise<void> {
  const ref = db.collection("galleryPhotos").doc(photoId);
  // A guest who opted in before this moment is in the collection for every
  // comparison below; one who opts in later is caught up by the re-check.
  const startedAt = Timestamp.now();
  const photo = await db.runTransaction(async (tx) => {
    const fresh = await tx.get(ref);
    const status = fresh.get("faceStatus");
    if (!fresh.exists || (status !== undefined && status !== "pending")) return null;
    tx.update(ref, { faceStatus: "scanning", faceAttempts: FieldValue.increment(1) });
    return fresh.data() ?? {};
  });
  if (!photo) return;

  const attempts = Number(photo.faceAttempts ?? 0) + 1;
  try {
    const path = photo.originalPath;
    assert(typeof path === "string" && path !== "", "photo has no original");
    const [original] = await getStorage().bucket().file(path).download();
    const jpeg = await workingCopy(original);
    const meta = await sharp(jpeg).metadata();
    const size = { width: meta.width ?? 0, height: meta.height ?? 0 };
    assert(size.width > 0 && size.height > 0, "unreadable working copy");

    let boxes = savedBoxes(photo);
    let minorsSkipped = Number(photo.faceMinorsSkipped ?? 0);
    if (!boxes) {
      // Adults only: a face estimated under 18 is dropped here, before any
      // comparison, and nothing about it is kept but the count.
      const detected = await faceIndex().detect(photoId, jpeg);
      boxes = detected.adults.filter(
        (box) => box.width * size.width >= MIN_FACE_PX && box.height * size.height >= MIN_FACE_PX
      );
      minorsSkipped = detected.minorsSkipped;
      if (minorsSkipped > 0) logger.info("children's faces left out", { photoId, minorsSkipped });
    }

    const best = new Map<string, { faceId: string; similarity: number }>();
    if (boxes.length && (await anyoneEnrolled())) {
      for (const box of boxes) {
        const crop = await cropFace(jpeg, size, box);
        for (const match of (await faceIndex().searchFace(photoId, crop, MATCH_THRESHOLD_LOW)) ?? []) {
          const held = best.get(match.uid);
          if (!held || match.similarity > held.similarity) {
            best.set(match.uid, { faceId: match.faceId, similarity: match.similarity });
          }
        }
      }
    }
    await recordMatches(photoId, best);

    await ref.update({
      faceStatus: boxes.length ? "scanned" : "no_faces",
      faceBoxes: boxes,
      faceBoxesVersion: FACE_SCAN_VERSION,
      faceCount: boxes.length,
      faceMinorsSkipped: minorsSkipped,
      faceScanVersion: FACE_SCAN_VERSION,
      faceScannedAt: startedAt,
      faceError: FieldValue.delete(),
      // v2's fields, if this photo was indexed under it.
      faceIndexVersion: FieldValue.delete(),
      faceIndexedAt: FieldValue.delete(),
    });
    await requeueSetupFailures();
  } catch (error) {
    const retry = isTransient(error) && attempts < MAX_SCAN_ATTEMPTS;
    logger.warn("face check failed", { photoId, attempts, retry, error: String(error) });
    if (retry) await new Promise((resolve) => setTimeout(resolve, 2000 * attempts));
    // The doc may have been deleted while we worked; nothing to record then.
    await ref
      .update({
        faceStatus: retry ? "pending" : "failed",
        faceError: String((error as Error)?.name ?? error).slice(0, 200),
      })
      .catch(() => {});
  }
}

/**
 * Replaces this photo's matches with what this check found. A match counts
 * only for a guest whose current consent record names the very face that
 * matched: read in the same transaction, so a guest who has just deleted
 * their data (consent first) can never gain a match afterwards.
 */
async function recordMatches(
  photoId: string,
  best: Map<string, { faceId: string; similarity: number }>
): Promise<void> {
  const existing = await db.collection("faceMatches").where("photoId", "==", photoId).get();
  const uids = [...best.keys()].filter((uid) => UID.test(uid));
  if (!uids.length && existing.empty) return;
  await db.runTransaction(async (tx) => {
    const consents = uids.length ? await tx.getAll(...uids.map((uid) => consentRef(uid))) : [];
    const keep = new Set<string>();
    for (const snap of consents) {
      const match = best.get(snap.id);
      if (!match || !validConsent(snap) || snap.get("faceId") !== match.faceId) continue;
      keep.add(snap.id);
      tx.set(matchRef(snap.id, photoId), {
        uid: snap.id,
        photoId,
        similarity: Math.round(match.similarity * 10) / 10,
        matchedAt: FieldValue.serverTimestamp(),
      });
    }
    for (const doc of existing.docs) {
      if (!keep.has(String(doc.get("uid")))) tx.delete(doc.ref);
    }
  });
}

/**
 * A photo just checked, so the AWS setup works: give the photos an earlier
 * setup fault left "failed" another go. Never throws.
 */
async function requeueSetupFailures(): Promise<void> {
  try {
    const failed = await db
      .collection("galleryPhotos")
      .where("faceStatus", "==", "failed")
      .where("faceError", "in", SETUP_ERRORS)
      .limit(100)
      .get();
    if (failed.empty) return;
    const results = await Promise.allSettled(
      failed.docs.map((doc) =>
        // Only if untouched since the read, so a photo is never checked twice.
        doc.ref.update(
          { faceStatus: "pending", faceAttempts: 0, faceQueuedAt: FieldValue.serverTimestamp() },
          { lastUpdateTime: doc.updateTime }
        )
      )
    );
    const count = results.filter((result) => result.status === "fulfilled").length;
    logger.info("face checks work again: requeued failed photos", { count });
  } catch (error) {
    logger.warn("could not requeue failed photos", { error: String(error) });
  }
}

/**
 * Queues every shown photo that hasn't been checked by this version (or
 * failed, or was queued while the switch was off). `scanGalleryFaces` picks
 * each up from its "pending"; `faceQueuedAt` makes sure the write is a change.
 */
async function queueUncheckedPhotos(): Promise<number> {
  const photos = await db
    .collection("galleryPhotos")
    .where("visible", "==", true)
    .where("status", "==", "ready")
    .get();
  const todo = photos.docs.filter((doc) => {
    const status = doc.get("faceStatus");
    if (status === "scanning") return false;
    if (status === undefined || status === "pending" || status === "failed") return true;
    return Number(doc.get("faceScanVersion") ?? 0) < FACE_SCAN_VERSION;
  });
  for (let i = 0; i < todo.length; i += 400) {
    const batch = db.batch();
    for (const doc of todo.slice(i, i + 400)) {
      batch.update(doc.ref, {
        faceStatus: "pending",
        faceAttempts: 0,
        faceQueuedAt: FieldValue.serverTimestamp(),
      });
    }
    await batch.commit();
  }
  return todo.length;
}

/** When the couple turn face search on, check every shown photo not yet checked. */
export const backfillGalleryFaces = onDocumentWritten(
  { document: "config/live", region: FACE_TRIGGER_REGION, timeoutSeconds: 300 },
  async (event) => {
    const before = event.data?.before?.get("faceSearchEnabled") === true;
    const after = event.data?.after?.get("faceSearchEnabled") === true;
    if (before || !after) return;
    const count = await queueUncheckedPhotos();
    logger.info("face search on: queued shown photos", { count });
  }
);

/** Staff's "check again" for a photo, from scratch. Couple rank. */
export const rescanGalleryFaces = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    // manageGallery = couple. Keep in sync with src/lib/auth/roles.ts.
    if (rankOf(request.auth?.token.role) < RANK.couple) {
      throw new HttpsError("permission-denied", "Only the couple can change the gallery.");
    }
    const { photoId } = (request.data ?? {}) as { photoId?: unknown };
    assert(
      typeof photoId === "string" && GALLERY_PHOTO_ID.test(photoId),
      "photoId is not valid"
    );
    const ref = db.collection("galleryPhotos").doc(photoId as string);
    const snap = await ref.get();
    if (!snap.exists) throw new HttpsError("not-found", "That photo no longer exists.");
    assert(snap.get("visible") === true, "Approve the photo first.");
    assert(faceSearchActive(await liveConfig()), "Turn face search on first.");
    await ref.update({
      faceStatus: "pending",
      faceAttempts: 0,
      faceBoxes: FieldValue.delete(),
      faceBoxesVersion: FieldValue.delete(),
      faceQueuedAt: FieldValue.serverTimestamp(),
    });
    return { ok: true };
  }
);

/* -------------------------------------------------------------------------
 * Housekeeping: catch-up re-checks, the sweep, and retiring v2's data
 * ---------------------------------------------------------------------- */

export const faceSearchHousekeeping = onSchedule(
  {
    schedule: "every 15 minutes",
    timeZone: "Asia/Kolkata",
    region: REGION,
    timeoutSeconds: 540,
    memory: "512MiB",
    secrets: REKOGNITION_SECRETS,
  },
  async () => {
    const result = await runFaceHousekeeping();
    logger.info("face search housekeeping", result);
  }
);

/**
 * The scheduled job's body, exported so tests can run it (there's no Pub/Sub
 * emulator). Stops at the retention date: `runFaceRetention` takes over.
 */
export async function runFaceHousekeeping(now = Date.now()): Promise<{
  legacy: number;
  swept: { faces: number; matches: number } | null;
  requeued: number;
}> {
  if (indiaDate(now) >= DEFAULT_FACE_RETAIN_UNTIL) return { legacy: 0, swept: null, requeued: 0 };

  const legacy = await retireLegacyFaceData();
  const state = (await scanStateRef().get()).data() ?? {};
  const lastSweep = state.lastSweepAt instanceof Timestamp ? state.lastSweepAt.toMillis() : 0;
  let swept: { faces: number; matches: number } | null = null;
  if (legacy > 0 || now - lastSweep >= SWEEP_EVERY_MS) {
    // A sweep that fails (an outage, a missing ListFaces permission) is
    // retried on the next run; it must not hold up the re-checks below.
    try {
      swept = await sweepFaceData(now);
      await scanStateRef().set({ lastSweepAt: Timestamp.fromMillis(now) }, { merge: true });
    } catch (error) {
      logger.error("face data sweep failed; the next run retries", { error: String(error) });
    }
  }
  const requeued = faceSearchActive(await liveConfig(), now) ? await catchUpRescan(now) : 0;
  return { legacy, swept, requeued };
}

/**
 * Re-checks the photos compared before the newest opt-in, so a guest who
 * switched face search on after photos were checked finds those too. At most
 * every RESCAN_MIN_MS. Boxes are kept, so no photo is looked at for faces
 * again — only its adult faces are compared once more.
 */
async function catchUpRescan(now: number): Promise<number> {
  const since = await db.runTransaction(async (tx) => {
    const snap = await tx.get(scanStateRef());
    const lastEnrolled = snap.get("lastEnrolledAt");
    const started = snap.get("rescanStartedAt");
    if (!(lastEnrolled instanceof Timestamp)) return null;
    if (started instanceof Timestamp) {
      if (started.toMillis() >= lastEnrolled.toMillis()) return null; // already covered
      if (now - started.toMillis() < RESCAN_MIN_MS) return null; // too soon
    }
    tx.set(scanStateRef(), { rescanStartedAt: Timestamp.fromMillis(now) }, { merge: true });
    return lastEnrolled.toMillis();
  });
  if (since === null) return 0;

  const photos = await db.collection("galleryPhotos").where("faceStatus", "==", "scanned").get();
  const todo = photos.docs.filter((doc) => {
    const at = doc.get("faceScannedAt");
    return (
      doc.get("visible") === true &&
      doc.get("status") === "ready" &&
      (!(at instanceof Timestamp) || at.toMillis() < since)
    );
  });
  for (let i = 0; i < todo.length; i += 400) {
    const batch = db.batch();
    for (const doc of todo.slice(i, i + 400)) {
      batch.update(doc.ref, {
        faceStatus: "pending",
        faceAttempts: 0,
        faceQueuedAt: FieldValue.serverTimestamp(),
      });
    }
    await batch.commit();
  }
  logger.info("face search: re-checking photos for newly opted-in guests", { count: todo.length });
  return todo.length;
}

/**
 * Keeps the collection to opted-in guests' faces only, whatever failed along
 * the way: deletes every face that no current consent record names (a failed
 * delete, an interrupted selfie, v2's gallery faces), and every match for a
 * guest with no face on record or a photo that's gone.
 *
 * The faces are listed before the records are read: a selfie stored after
 * the list can't be mistaken for a stray, and one stored before it has its
 * `enrollingAt` written already.
 */
async function sweepFaceData(now: number): Promise<{ faces: number; matches: number }> {
  const stored = faceIndexConfigured() ? await faceIndex().listFaces() : [];

  const consents = await db.collection("faceSearchConsents").get();
  const owner = new Map<string, string>();
  const enrolled = new Set<string>();
  const enrolling = new Set<string>();
  for (const doc of consents.docs) {
    if (!validConsent(doc)) continue;
    const faceId = doc.get("faceId");
    if (typeof faceId === "string") {
      owner.set(faceId, doc.id);
      enrolled.add(doc.id);
    }
    const at = doc.get("enrollingAt");
    if (at instanceof Timestamp && now - at.toMillis() < ENROLLING_GRACE_MS) enrolling.add(doc.id);
  }

  const stray = stored
    .filter((face) => owner.get(face.faceId) !== face.uid && !(face.uid && enrolling.has(face.uid)))
    .map((face) => face.faceId);
  if (stray.length) {
    try {
      await faceIndex().deleteFaces(stray);
    } catch (error) {
      logger.error("sweep could not delete every stray face; next run retries", {
        count: stray.length,
        error: String(error),
      });
    }
  }

  const matches = await db.collection("faceMatches").select("uid", "photoId").get();
  const photoIds = [...new Set(matches.docs.map((doc) => String(doc.get("photoId"))))];
  const present = new Set<string>();
  for (let i = 0; i < photoIds.length; i += 300) {
    const snaps = await db.getAll(
      ...photoIds.slice(i, i + 300).map((id) => db.collection("galleryPhotos").doc(id))
    );
    for (const snap of snaps) if (snap.exists) present.add(snap.id);
  }
  const orphans = matches.docs.filter(
    (doc) => !enrolled.has(String(doc.get("uid"))) || !present.has(String(doc.get("photoId")))
  );
  for (let i = 0; i < orphans.length; i += 400) {
    const batch = db.batch();
    for (const doc of orphans.slice(i, i + 400)) batch.delete(doc.ref);
    await batch.commit();
  }
  if (stray.length || orphans.length) {
    logger.info("face data swept", { faces: stray.length, matches: orphans.length });
  }
  return { faces: stray.length, matches: orphans.length };
}

/**
 * v2 stored a face for every adult in every shown photo. v3 keeps none of
 * them: empty v2's records (the sweep then deletes their faces from the
 * collection, since no consent names them), drop consents given to an older
 * notice (none holds a face), and queue v2's photos to be checked afresh.
 * Returns how much it found; 0 once it's done.
 */
async function retireLegacyFaceData(): Promise<number> {
  let found = 0;
  for (const name of ["galleryFaces", "faceDeletionQueue"]) {
    const count = (await db.collection(name).count().get()).data().count;
    if (count > 0) {
      found += count;
      await db.recursiveDelete(db.collection(name));
    }
  }

  const consents = await db.collection("faceSearchConsents").get();
  const stale = consents.docs.filter((doc) => doc.get("version") !== FACE_CONSENT_VERSION);
  for (let i = 0; i < stale.length; i += 400) {
    const batch = db.batch();
    for (const doc of stale.slice(i, i + 400)) batch.delete(doc.ref);
    await batch.commit();
  }
  found += stale.length;

  const active = faceSearchActive(await liveConfig());
  const photos = await db
    .collection("galleryPhotos")
    .where("faceStatus", "in", ["indexed", "indexing"])
    .get();
  for (let i = 0; i < photos.docs.length; i += 400) {
    const batch = db.batch();
    for (const doc of photos.docs.slice(i, i + 400)) {
      const shown = doc.get("visible") === true && doc.get("status") === "ready";
      batch.update(doc.ref, {
        // Queued only while the switch is on; otherwise left for the backfill.
        faceStatus: active && shown ? "pending" : FieldValue.delete(),
        faceAttempts: 0,
        faceQueuedAt: FieldValue.serverTimestamp(),
        faceIndexVersion: FieldValue.delete(),
        faceIndexedAt: FieldValue.delete(),
      });
    }
    await batch.commit();
  }
  found += photos.size;
  if (found) logger.info("retired face search v2 data", { found });
  return found;
}

/* -------------------------------------------------------------------------
 * The retention date
 * ---------------------------------------------------------------------- */

/** Late on the retention date, India time: every piece of face data goes. */
export const purgeFaceSearchData = onSchedule(
  {
    schedule: "45 23 * * *",
    timeZone: "Asia/Kolkata",
    region: REGION,
    timeoutSeconds: 540,
    memory: "512MiB",
    secrets: REKOGNITION_SECRETS,
  },
  async () => {
    if (await runFaceRetention()) logger.info("face search data deleted on its retention date");
  }
);

const FACE_PHOTO_FIELDS = [
  "faceStatus",
  "faceBoxes",
  "faceBoxesVersion",
  "faceCount",
  "faceMinorsSkipped",
  "faceScanVersion",
  "faceScannedAt",
  "faceAttempts",
  "faceError",
  "faceQueuedAt",
  "faceIndexVersion",
  "faceIndexedAt",
];

/**
 * On or after `retainUntil` (India time): empties the Rekognition collection,
 * deletes every face-search record and the face fields on gallery photos, and
 * turns the switch off. Runs once; returns whether it ran.
 */
export async function runFaceRetention(
  now = Date.now(),
  retainUntil = DEFAULT_FACE_RETAIN_UNTIL
): Promise<boolean> {
  if (indiaDate(now) < retainUntil) return false;
  const marker = db.collection("faceSearchState").doc("purge");
  if ((await marker.get()).exists) return false;

  if (faceIndexConfigured()) await faceIndex().deleteAll();
  for (const name of [
    "faceSearchConsents",
    "faceMatches",
    "faceSearchQuota",
    "faceSearchLog",
    "galleryFaces",
    "faceDeletionQueue",
  ]) {
    await db.recursiveDelete(db.collection(name));
  }
  await scanStateRef().delete();

  const photos = await db.collection("galleryPhotos").select("faceStatus", "faceBoxes").get();
  const marked = photos.docs.filter(
    (doc) => doc.get("faceStatus") !== undefined || doc.get("faceBoxes") !== undefined
  );
  const strip = Object.fromEntries(FACE_PHOTO_FIELDS.map((field) => [field, FieldValue.delete()]));
  for (let i = 0; i < marked.length; i += 400) {
    const batch = db.batch();
    for (const doc of marked.slice(i, i + 400)) batch.update(doc.ref, strip);
    await batch.commit();
  }

  await db.collection("config").doc("live").set({ faceSearchEnabled: false }, { merge: true });
  await marker.set({ purgedAt: FieldValue.serverTimestamp(), retainUntil });
  return true;
}

/* -------------------------------------------------------------------------
 * Opting in, the selfie, and "Delete my data"
 * ---------------------------------------------------------------------- */

/**
 * Any guest session — phone, recovery link, staff, or (since 29 Dec 2026, the
 * owner's call to drop guest sign-in) an anonymous one. The opt-in, the
 * selfie and the per-guest limits are then tied to that browser's session.
 */
function requireIdentifiedGuest(auth: { uid: string; token: Record<string, unknown> } | undefined): string {
  if (!auth) {
    throw new HttpsError("unauthenticated", "Sign in first.");
  }
  rejectPhotographer(auth);
  return auth.uid;
}

/**
 * Opts in to the current notice, or deletes everything ("Delete my data").
 *
 * Opting in needs `adult: true` — the guest's own confirmation that they're
 * 18 or over, stored with the record — and creates no face data by itself:
 * that happens only when they take their selfie (`enrolFace`).
 *
 * `withdraw: true` works whatever the switches say and needs no email: it
 * deletes the consent record first (from then on no check can record a match
 * for this guest), then the face, the matches, the limits and the log rows.
 */
export const acceptFaceSearchConsent = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK, secrets: REKOGNITION_SECRETS },
  async (request) => {
    const uid = requireIdentifiedGuest(request.auth);
    const { version, withdraw, adult } = (request.data ?? {}) as {
      version?: unknown;
      withdraw?: unknown;
      adult?: unknown;
    };
    if (withdraw === true) {
      const deleted = await deleteMyFaceData(uid);
      return { ok: true, version: null, deleted };
    }
    assert(
      version === FACE_CONSENT_VERSION,
      "That notice is out of date. Reload and read it again."
    );
    if (adult !== true) {
      throw new HttpsError("invalid-argument", "Confirm that you're 18 or over.", {
        reason: "adult_required",
      });
    }
    await consentRef(uid).set(
      { version, adult: true, acceptedAt: FieldValue.serverTimestamp() },
      { merge: true }
    );
    return { ok: true, version };
  }
);

/** Everything face search holds for one guest. Returns whether there was any. */
async function deleteMyFaceData(uid: string): Promise<boolean> {
  const ref = consentRef(uid);
  const snap = await ref.get();
  const faceId = snap.get("faceId");
  await ref.delete();
  if (typeof faceId === "string" && faceIndexConfigured()) {
    try {
      await faceIndex().deleteFaces([faceId]);
    } catch (error) {
      // No record names it any more, so the hourly sweep deletes it.
      logger.warn("withdrawn guest's face not deleted yet; the sweep will retry", {
        error: String(error),
      });
    }
  }
  const matches = await deleteWhere("faceMatches", "uid", uid);
  const quota = db.collection("faceSearchQuota").doc(uid);
  const hadQuota = (await quota.get()).exists;
  await quota.delete();
  const logs = await deleteWhere("faceSearchLog", "uid", uid);
  return snap.exists || matches > 0 || hadQuota || logs > 0;
}

/**
 * Stores the opted-in guest's face from one selfie, replacing any earlier
 * one. Refused, with the face deleted again at once, when the selfie looks
 * like someone under 18: children's faces are left out.
 */
export const enrolFace = onCall(
  {
    region: REGION,
    enforceAppCheck: ENFORCE_APP_CHECK,
    memory: "1GiB",
    timeoutSeconds: 60,
    secrets: REKOGNITION_SECRETS,
  },
  async (request) => {
    const uid = requireIdentifiedGuest(request.auth);

    const live = await liveConfig();
    if (!galleryVisibleToGuests(live) || !faceSearchActive(live)) {
      throw new HttpsError("failed-precondition", "Photo search is paused.", { reason: "paused" });
    }
    const ref = consentRef(uid);
    if (!validConsent(await ref.get())) {
      throw new HttpsError("failed-precondition", "Opt in first.", {
        reason: "consent_required",
        version: FACE_CONSENT_VERSION,
      });
    }

    const { image } = (request.data ?? {}) as { image?: unknown };
    assert(typeof image === "string" && image.length > 0, "image is required");
    const raw = Buffer.from(image as string, "base64");
    assert(raw.length > 0 && raw.length <= MAX_SELFIE_BYTES, "That image is too large.");

    await takeQuota(uid);

    let selfie: Buffer;
    try {
      selfie = await sharp(raw, { failOn: "error" })
        .rotate()
        .resize({ width: 1280, height: 1280, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 90 })
        .toBuffer();
    } catch {
      throw new HttpsError("invalid-argument", "Couldn't read that image.", {
        reason: "unreadable",
      });
    }

    // The sweep leaves a face alone while its guest is mid-enrolment.
    await ref.update({ enrollingAt: FieldValue.serverTimestamp() });
    const enrolled = await faceIndex().enrol(uid, selfie);
    if (!enrolled) {
      await ref.update({ enrollingAt: FieldValue.delete() }).catch(() => {});
      throw new HttpsError("invalid-argument", "No face found.", { reason: "no_face" });
    }
    if (isMinorFace(enrolled.ageRange, faceMinAge())) {
      await faceIndex()
        .deleteFaces([enrolled.faceId])
        .catch((error) => logger.warn("could not delete a refused selfie's face; the sweep will", {
          error: String(error),
        }));
      await ref.update({ enrollingAt: FieldValue.delete() }).catch(() => {});
      throw new HttpsError("failed-precondition", "Looks under 18.", { reason: "minor_face" });
    }

    const outcome = await db.runTransaction(async (tx) => {
      const fresh = await tx.get(ref);
      if (!validConsent(fresh)) return { withdrawn: true as const };
      const old = fresh.get("faceId");
      tx.update(ref, {
        faceId: enrolled.faceId,
        enrolled: true,
        enrolledAt: FieldValue.serverTimestamp(),
        enrollingAt: FieldValue.delete(),
      });
      return { withdrawn: false as const, old: typeof old === "string" ? old : null };
    });
    if (outcome.withdrawn) {
      // They deleted their data while the selfie was being stored.
      await faceIndex().deleteFaces([enrolled.faceId]).catch(() => {});
      throw new HttpsError("failed-precondition", "Opt in first.", { reason: "consent_required" });
    }
    if (outcome.old && outcome.old !== enrolled.faceId) {
      await faceIndex()
        .deleteFaces([outcome.old])
        .catch((error) => logger.warn("could not delete a replaced face; the sweep will", {
          error: String(error),
        }));
      // Those matches came from the old selfie; the catch-up rebuilds them.
      await deleteWhere("faceMatches", "uid", uid);
    }
    await scanStateRef().set({ lastEnrolledAt: FieldValue.serverTimestamp() }, { merge: true });
    return { ok: true };
  }
);

/** Selfie attempts in the guest's hourly window. */
async function takeQuota(uid: string): Promise<void> {
  const ref = db.collection("faceSearchQuota").doc(uid);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const now = Date.now();
    const start = snap.get("windowStart") as Timestamp | undefined;
    const fresh = !start || now - start.toMillis() > 60 * 60 * 1000;
    const attempts = fresh ? 0 : Number(snap.get("attempts") ?? 0);
    if (attempts >= ENROL_ATTEMPTS_PER_HOUR) {
      throw new HttpsError("resource-exhausted", "Too many tries. Try again later.", {
        reason: "rate_limited",
      });
    }
    tx.set(
      ref,
      { windowStart: fresh ? Timestamp.fromMillis(now) : start, attempts: attempts + 1 },
      { merge: true }
    );
  });
}

/* -------------------------------------------------------------------------
 * "Your photos"
 * ---------------------------------------------------------------------- */

interface FoundPhoto {
  id: string;
  thumbUrl: string | null;
  displayUrl: string | null;
  width: number | null;
  height: number | null;
  capturedAt: string | null;
  eventId: string;
  credit: string | null;
}

/**
 * The photos an opted-in guest has been matched in, in two confidence tiers,
 * and whether the gallery is still being checked for them.
 */
export const getMyFacePhotos = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const uid = requireIdentifiedGuest(request.auth);

    const live = await liveConfig();
    if (!galleryVisibleToGuests(live) || !faceSearchActive(live)) {
      throw new HttpsError("failed-precondition", "Photo search is paused.", { reason: "paused" });
    }
    const consent = await consentRef(uid).get();
    if (!validConsent(consent)) {
      throw new HttpsError("failed-precondition", "Opt in first.", {
        reason: "consent_required",
        version: FACE_CONSENT_VERSION,
      });
    }
    if (typeof consent.get("faceId") !== "string") {
      return { enrolled: false, checking: false, confident: [], possible: [] };
    }

    const matches = await db.collection("faceMatches").where("uid", "==", uid).get();
    const similarityOf = new Map<string, number>();
    for (const doc of matches.docs) {
      const photoId = String(doc.get("photoId"));
      if (GALLERY_PHOTO_ID.test(photoId)) similarityOf.set(photoId, Number(doc.get("similarity") ?? 0));
    }
    const ids = [...similarityOf.keys()];
    const snaps = ids.length
      ? await db.getAll(...ids.map((id) => db.collection("galleryPhotos").doc(id)))
      : [];
    const windows = liveWindows(live, EVENT_START_TIMES);
    const hidden = new Set(effectiveHiddenIds(live.hiddenEventIds).map(String));

    const confident: (FoundPhoto & { score: number })[] = [];
    const possible: (FoundPhoto & { score: number })[] = [];
    for (const snap of snaps) {
      const photo = snap.data();
      // Only what the gallery itself would show: visible, processed, checked
      // by this version, and under an event guests can see.
      if (!photo || photo.visible !== true || photo.status !== "ready") continue;
      if (Number(photo.faceScanVersion ?? 0) < FACE_SCAN_VERSION) continue;
      const captured = photo.capturedAt instanceof Timestamp ? photo.capturedAt.toDate() : null;
      const placed =
        typeof photo.eventOverride === "string" ? photo.eventOverride : eventAt(captured, windows);
      if (!placed || hidden.has(placed)) continue;

      const score = similarityOf.get(snap.id) ?? 0;
      const found = {
        id: snap.id,
        thumbUrl: photo.thumbUrl ?? null,
        displayUrl: photo.displayUrl ?? null,
        width: typeof photo.width === "number" ? photo.width : null,
        height: typeof photo.height === "number" ? photo.height : null,
        capturedAt: captured ? captured.toISOString() : null,
        eventId: placed,
        credit: typeof photo.credit === "string" ? photo.credit : null,
        score,
      };
      (score >= MATCH_THRESHOLD ? confident : possible).push(found);
    }
    const byScore = (a: { score: number }, b: { score: number }) => b.score - a.score;
    const strip = ({ score: _score, ...rest }: FoundPhoto & { score: number }) => rest;

    // Still checking: photos queued now, or a catch-up for this guest not yet begun.
    const queued = (
      await db.collection("galleryPhotos").where("faceStatus", "in", ["pending", "scanning"]).count().get()
    ).data().count;
    let checking = queued > 0;
    if (!checking) {
      const state = (await scanStateRef().get()).data() ?? {};
      const started = state.rescanStartedAt;
      const enrolledAt = consent.get("enrolledAt");
      const caughtUp =
        started instanceof Timestamp &&
        enrolledAt instanceof Timestamp &&
        started.toMillis() >= enrolledAt.toMillis();
      if (!caughtUp) {
        const scanned = (
          await db.collection("galleryPhotos").where("faceStatus", "==", "scanned").count().get()
        ).data().count;
        checking = scanned > 0;
      }
    }

    await db.collection("faceSearchLog").add({
      uid,
      matches: confident.length + possible.length,
      threshold: MATCH_THRESHOLD,
      createdAt: FieldValue.serverTimestamp(),
    });

    return {
      enrolled: true,
      checking,
      confident: confident.sort(byScore).map(strip),
      possible: possible.sort(byScore).map(strip),
    };
  }
);

/* -------------------------------------------------------------------------
 * "Hide this photo of me"
 * ---------------------------------------------------------------------- */

/**
 * A guest takes a photo they're in out of the gallery (setup doc §6, §7.4).
 * Immediate, because waiting on staff to act on a privacy request is the
 * wrong default; staff see who asked and can re-approve if it was a mistake.
 * Hiding rotates the copies' links, so ones already shared stop working.
 *
 * A phone-verified guest is bounded by a daily cap alone, since there's no way
 * to check they're actually in the photo. An anonymous session (no guest
 * sign-in since 29 Dec 2026) costs nothing to mint, so a fresh one per private
 * window would make the cap meaningless: it may hide only a photo face search
 * matched it to — which is the only place the button is shown anyway.
 */
export const hidePhotoOfMe = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const uid = requireIdentifiedGuest(request.auth);
    const { photoId } = (request.data ?? {}) as { photoId?: unknown };
    assert(
      typeof photoId === "string" && GALLERY_PHOTO_ID.test(photoId),
      "photoId is not valid"
    );
    const provider = (request.auth?.token.firebase as { sign_in_provider?: string } | undefined)
      ?.sign_in_provider;
    if (provider === "anonymous" && !(await matchRef(uid, photoId as string).get()).exists) {
      throw new HttpsError("permission-denied", "Only a photo you've been matched in.", {
        reason: "not_matched",
      });
    }

    const quota = db.collection("faceSearchQuota").doc(uid);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(quota);
      const day = new Date().toISOString().slice(0, 10);
      const count = snap.get("hideDay") === day ? Number(snap.get("hides") ?? 0) : 0;
      if (count >= HIDES_PER_DAY) {
        throw new HttpsError("resource-exhausted", "Too many requests today.", {
          reason: "rate_limited",
        });
      }
      tx.set(quota, { hideDay: day, hides: count + 1 }, { merge: true });
    });

    const ref = db.collection("galleryPhotos").doc(photoId as string);
    const snap = await ref.get();
    if (!snap.exists || snap.get("visible") !== true) {
      // Already out of the gallery; nothing to do, and nothing to reveal.
      return { ok: true };
    }
    const bucket = getStorage().bucket();
    const [displayUrl, thumbUrl] = await Promise.all([
      rotateDownloadToken(bucket, snap.get("displayPath")),
      rotateDownloadToken(bucket, snap.get("thumbPath")),
    ]);
    await ref.update({
      visible: false,
      slideshow: false,
      ...(displayUrl ? { displayUrl } : {}),
      ...(thumbUrl ? { thumbUrl } : {}),
      hiddenByGuest: uid,
      hiddenByGuestAt: FieldValue.serverTimestamp(),
      moderatedAt: FieldValue.serverTimestamp(),
      moderatedBy: `guest:${uid}`,
    });
    logger.info("photo hidden at a guest's request", { photoId });
    return { ok: true };
  }
);
