/**
 * "Find my photos with a selfie" — server side. docs/Face_Search_Build.md,
 * adapted from docs/rekognition-face-search-setup.md §4–§7 onto Firebase.
 *
 * - `indexGalleryFaces` (Firestore trigger) indexes a photo's faces once staff
 *   approve it, and removes them when the photo is deleted. Only approved
 *   photos are ever face-indexed: a photo nobody chose to share is never
 *   processed biometrically.
 * - `findMyPhotos` (callable) runs one selfie search. The selfie lives in
 *   memory for the length of the call and is never written anywhere.
 * - `acceptFaceSearchConsent`, `hidePhotoOfMe` and `reindexGalleryFaces` are
 *   the consent record, the guest's "not this one" button, and staff's retry.
 *
 * Collections, all closed to clients (firestore.rules):
 *   galleryFaces/{photoId}       { faceIds, indexedAt }       — per photo, so
 *                                  one photo's faces can be deleted
 *   faceSearchConsents/{uid}     { version, adult, acceptedAt }
 *   faceSearchQuota/{uid}        { windowStart, searches, attempts }
 *   faceSearchLog/{auto}         { uid, matches, threshold, createdAt } —
 *                                  counts only, never a selfie or a face id
 * Nothing links a guest to a face id; results are computed per request.
 */

import { getStorage } from "firebase-admin/storage";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { onDocumentWritten } from "firebase-functions/v2/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { logger } from "firebase-functions/v2";
import sharp from "sharp";
import {
  FakeFaceIndex,
  RekognitionFaceIndex,
  workingCopy,
  type FaceIndex,
} from "./faceIndex";
import { eventAt, liveWindows } from "./gallerySort";
import {
  ENFORCE_APP_CHECK,
  EVENT_START_TIMES,
  GALLERY_PHOTO_ID,
  RANK,
  REGION,
  assert,
  db,
  effectiveHiddenIds,
  galleryVisibleToGuests,
  rankOf,
  rejectPhotographer,
  rotateDownloadToken,
} from "./shared";

/**
 * Mirrors `photos.faceSearch.consentVersion` in src/content/wedding.config.ts.
 * Bump both when the consent text or its facts change; everyone is asked again.
 * v2: adults only (the guest confirms they're 18 or over) and children's faces
 * are not indexed.
 */
const FACE_CONSENT_VERSION = "v2";

/** Setup doc §5.3 starting points — tune on the labelled test set (§9). */
const MATCH_THRESHOLD = Number(process.env.FACE_MATCH_THRESHOLD ?? 90);
const MATCH_THRESHOLD_LOW = Number(process.env.FACE_MATCH_THRESHOLD_LOW ?? 80);
const SEARCHES_PER_HOUR = Number(process.env.FACE_SEARCHES_PER_HOUR ?? 10);
/**
 * "No face, retake" doesn't count against SEARCHES_PER_HOUR (setup doc §6),
 * but every call still costs a Rekognition request, so attempts have a cap too.
 */
const ATTEMPTS_PER_HOUR = SEARCHES_PER_HOUR * 3;
/** A guest hiding photos of themselves; generous, but not unbounded. */
const HIDES_PER_DAY = 50;

const MAX_INDEX_ATTEMPTS = 5;
/** A 1280 px selfie is ~300 KB; this leaves room for a phone that ignored us. */
const MAX_SELFIE_BYTES = 4 * 1024 * 1024;

const REKOGNITION_SECRETS = ["REKOGNITION_ACCESS_KEY_ID", "REKOGNITION_SECRET_ACCESS_KEY"];
const IS_EMULATOR = process.env.FUNCTIONS_EMULATOR === "true";

/**
 * Firestore triggers must run in a region compatible with the database's
 * location, like the Storage trigger's GALLERY_TRIGGER_REGION. CHECK the
 * production database location before deploying; the emulator doesn't care.
 */
const FACE_TRIGGER_REGION = REGION;

let cachedIndex: FaceIndex | null = null;

/**
 * The emulator always gets the offline stand-in, so local development never
 * calls AWS (the `demo-` project rule). Production needs both secrets.
 */
function faceIndex(): FaceIndex {
  if (cachedIndex) return cachedIndex;
  if (IS_EMULATOR) {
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

/* -------------------------------------------------------------------------
 * Indexing
 * ---------------------------------------------------------------------- */

/**
 * Indexes a photo's faces when it becomes approved (`visible` and `ready`),
 * and deletes them when the photo is deleted.
 *
 * Its own writes re-trigger it, so every branch is keyed off `faceStatus`:
 * absent or "pending" means "index me", anything else means "done or in
 * hand". The claim is a transaction, so two deliveries of one event can't
 * both index. A transient failure goes back to "pending" (which re-triggers
 * after a short pause) until MAX_INDEX_ATTEMPTS, then "failed" for staff to
 * retry from the dashboard.
 *
 * Nothing is indexed while the couple's face-search switch is off — no AWS
 * call, no cost, no biometric processing for a feature nobody turned on.
 * `backfillGalleryFaces` catches up every approved photo when it goes on.
 *
 * Hiding a photo leaves its faces indexed: `findMyPhotos` only ever returns
 * approved photos, and re-approving it then needs no second index call.
 */
export const indexGalleryFaces = onDocumentWritten(
  {
    document: "galleryPhotos/{photoId}",
    region: FACE_TRIGGER_REGION,
    memory: "1GiB",
    timeoutSeconds: 120,
    // Keeps Rekognition under its per-account TPS during a bulk approval.
    maxInstances: 5,
    concurrency: 4,
    secrets: REKOGNITION_SECRETS,
  },
  async (event) => {
    const photoId = event.params.photoId;
    const after = event.data?.after;

    if (!after?.exists) {
      await removeFaces(photoId);
      return;
    }

    const photo = after.data() ?? {};
    const wanted =
      photo.visible === true &&
      photo.status === "ready" &&
      (photo.faceStatus === undefined || photo.faceStatus === "pending") &&
      Number(photo.faceAttempts ?? 0) < MAX_INDEX_ATTEMPTS;
    if (!wanted) return;
    if (!(await faceSearchSwitchedOn())) return;

    const ref = db.collection("galleryPhotos").doc(photoId);
    const claimed = await db.runTransaction(async (tx) => {
      const fresh = await tx.get(ref);
      const status = fresh.get("faceStatus");
      if (!fresh.exists || (status !== undefined && status !== "pending")) return false;
      tx.update(ref, {
        faceStatus: "indexing",
        faceAttempts: FieldValue.increment(1),
      });
      return true;
    });
    if (!claimed) return;

    const attempts = Number(photo.faceAttempts ?? 0) + 1;
    try {
      const path = photo.originalPath;
      assert(typeof path === "string" && path !== "", "photo has no original");
      const [original] = await getStorage().bucket().file(path).download();
      const jpeg = await workingCopy(original);

      // A re-index (staff pressed retry, or a crashed earlier run got as far
      // as Rekognition) must not leave the old faces searchable twice.
      await removeFaces(photoId);
      // Adults only: the index deletes any face estimated under FACE_MIN_AGE
      // before returning, so `faces` never names a child's face.
      const { faces, minorsSkipped } = await faceIndex().index(photoId, jpeg);
      if (minorsSkipped > 0) {
        // A number only — no image data, no face id.
        logger.info("children's faces skipped", { photoId, minorsSkipped });
      }

      await db.collection("galleryFaces").doc(photoId).set({
        faceIds: faces.map((face) => face.faceId),
        indexedAt: FieldValue.serverTimestamp(),
      });
      await ref.update({
        faceStatus: faces.length ? "indexed" : "no_faces",
        faceCount: faces.length,
        faceMinorsSkipped: minorsSkipped,
        faceError: FieldValue.delete(),
        faceIndexedAt: FieldValue.serverTimestamp(),
      });
    } catch (error) {
      const retry = isTransient(error) && attempts < MAX_INDEX_ATTEMPTS;
      logger.warn("face indexing failed", { photoId, attempts, retry, error: String(error) });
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
);

async function faceSearchSwitchedOn(): Promise<boolean> {
  const live = await db.collection("config").doc("live").get();
  return live.get("faceSearchEnabled") === true;
}

/**
 * When the couple turn face search on, queue every approved photo that hasn't
 * been indexed (or failed last time) — `indexGalleryFaces` picks each up from
 * its "pending". Turning it off deletes nothing: the collection is removed on
 * the retention date, by docs/Face_Search_Build.md's runbook.
 */
export const backfillGalleryFaces = onDocumentWritten(
  { document: "config/live", region: FACE_TRIGGER_REGION, timeoutSeconds: 300 },
  async (event) => {
    const before = event.data?.before?.get("faceSearchEnabled") === true;
    const after = event.data?.after?.get("faceSearchEnabled") === true;
    if (before || !after) return;

    const photos = await db
      .collection("galleryPhotos")
      .where("visible", "==", true)
      .where("status", "==", "ready")
      .get();
    const todo = photos.docs.filter((doc) => {
      const status = doc.get("faceStatus");
      return status === undefined || status === "failed";
    });
    for (let i = 0; i < todo.length; i += 400) {
      const batch = db.batch();
      for (const doc of todo.slice(i, i + 400)) {
        batch.update(doc.ref, { faceStatus: "pending", faceAttempts: 0 });
      }
      await batch.commit();
    }
    logger.info("face search on: queued approved photos", { count: todo.length });
  }
);

async function removeFaces(photoId: string): Promise<void> {
  const ref = db.collection("galleryFaces").doc(photoId);
  const snap = await ref.get();
  const ids = snap.get("faceIds");
  if (Array.isArray(ids) && ids.length) {
    await faceIndex().deleteFaces(ids.map(String));
  }
  if (snap.exists) await ref.delete();
}

/** Staff's "try again" for a photo whose indexing failed. Couple rank. */
export const reindexGalleryFaces = onCall(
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
    assert(await faceSearchSwitchedOn(), "Turn face search on first.");
    await ref.update({ faceStatus: "pending", faceAttempts: 0 });
    return { ok: true };
  }
);

/* -------------------------------------------------------------------------
 * Consent
 * ---------------------------------------------------------------------- */

/** A verified guest — phone, recovery link, or staff — never an anonymous one. */
function requireIdentifiedGuest(auth: { uid: string; token: Record<string, unknown> } | undefined): string {
  if (!auth) {
    throw new HttpsError("unauthenticated", "Sign in first.");
  }
  rejectPhotographer(auth);
  const provider = (auth.token.firebase as { sign_in_provider?: string } | undefined)
    ?.sign_in_provider;
  if (provider === "anonymous") {
    // Per-guest limits mean nothing if a guest is a fresh anonymous uid per
    // tab, and the setup doc (§1) ties search to a verified phone.
    throw new HttpsError("unauthenticated", "Verify your phone number first.", {
      reason: "verify_phone",
    });
  }
  return auth.uid;
}

/**
 * Records (or withdraws) the guest's agreement to the current consent text.
 * Accepting needs `adult: true` — the guest's own confirmation that they're 18
 * or over, stored with the record. Nothing else here can establish it.
 */
export const acceptFaceSearchConsent = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const uid = requireIdentifiedGuest(request.auth);
    const { version, withdraw, adult } = (request.data ?? {}) as {
      version?: unknown;
      withdraw?: unknown;
      adult?: unknown;
    };
    const ref = db.collection("faceSearchConsents").doc(uid);
    if (withdraw === true) {
      await ref.delete();
      return { ok: true, version: null };
    }
    assert(
      version === FACE_CONSENT_VERSION,
      "That consent text is out of date. Reload and read it again."
    );
    if (adult !== true) {
      throw new HttpsError("invalid-argument", "Confirm that you're 18 or over.", {
        reason: "adult_required",
      });
    }
    await ref.set({ version, adult: true, acceptedAt: FieldValue.serverTimestamp() });
    return { ok: true, version };
  }
);

/* -------------------------------------------------------------------------
 * Search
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
 * One selfie search. Order matters, cheapest refusal first: identity, the
 * switches, consent, the per-guest limits — and only then any image work or
 * a paid Rekognition call.
 */
export const findMyPhotos = onCall(
  {
    region: REGION,
    enforceAppCheck: ENFORCE_APP_CHECK,
    memory: "1GiB",
    timeoutSeconds: 60,
    secrets: REKOGNITION_SECRETS,
  },
  async (request) => {
    const uid = requireIdentifiedGuest(request.auth);

    const live = (await db.collection("config").doc("live").get()).data() ?? {};
    if (!galleryVisibleToGuests(live) || live.faceSearchEnabled !== true) {
      throw new HttpsError("failed-precondition", "Photo search is paused.", {
        reason: "paused",
      });
    }

    const consent = await db.collection("faceSearchConsents").doc(uid).get();
    if (consent.get("version") !== FACE_CONSENT_VERSION || consent.get("adult") !== true) {
      throw new HttpsError("failed-precondition", "Consent needed.", {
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

    const matches = await faceIndex().search(selfie, MATCH_THRESHOLD_LOW);
    if (matches === null) {
      throw new HttpsError("invalid-argument", "No face found.", { reason: "no_face" });
    }

    // One photo can match more than once (relatives who look alike).
    const best = new Map<string, number>();
    for (const match of matches) {
      best.set(match.photoId, Math.max(best.get(match.photoId) ?? 0, match.similarity));
    }

    const ids = [...best.keys()].filter((id) => GALLERY_PHOTO_ID.test(id));
    const snaps = ids.length
      ? await db.getAll(...ids.map((id) => db.collection("galleryPhotos").doc(id)))
      : [];
    const windows = liveWindows(live, EVENT_START_TIMES);
    const hidden = new Set(effectiveHiddenIds(live.hiddenEventIds).map(String));

    const confident: (FoundPhoto & { score: number })[] = [];
    const possible: (FoundPhoto & { score: number })[] = [];
    for (const snap of snaps) {
      const photo = snap.data();
      // Only what the gallery itself would show: approved, processed, and
      // under an event guests can see.
      if (!photo || photo.visible !== true || photo.status !== "ready") continue;
      const captured =
        photo.capturedAt instanceof Timestamp ? photo.capturedAt.toDate() : null;
      const placed =
        typeof photo.eventOverride === "string"
          ? photo.eventOverride
          : eventAt(captured, windows);
      if (!placed || hidden.has(placed)) continue;

      const score = best.get(snap.id) ?? 0;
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

    await db.collection("faceSearchQuota").doc(uid).update({
      searches: FieldValue.increment(1),
    });
    await db.collection("faceSearchLog").add({
      uid,
      matches: confident.length + possible.length,
      threshold: MATCH_THRESHOLD,
      createdAt: FieldValue.serverTimestamp(),
    });

    return {
      confident: confident.sort(byScore).map(strip),
      possible: possible.sort(byScore).map(strip),
    };
  }
);

/**
 * Counts one attempt against the guest's hourly window, refusing once either
 * cap is reached. Searches that found a face are counted separately after the
 * call (`searches`), so a "retake your selfie" doesn't use up a search.
 */
async function takeQuota(uid: string): Promise<void> {
  const ref = db.collection("faceSearchQuota").doc(uid);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const now = Date.now();
    const start = snap.get("windowStart") as Timestamp | undefined;
    const fresh = !start || now - start.toMillis() > 60 * 60 * 1000;
    const searches = fresh ? 0 : Number(snap.get("searches") ?? 0);
    const attempts = fresh ? 0 : Number(snap.get("attempts") ?? 0);
    if (searches >= SEARCHES_PER_HOUR || attempts >= ATTEMPTS_PER_HOUR) {
      throw new HttpsError("resource-exhausted", "Too many searches. Try again later.", {
        reason: "rate_limited",
      });
    }
    tx.set(ref, {
      windowStart: fresh ? Timestamp.fromMillis(now) : start,
      searches,
      attempts: attempts + 1,
    });
  });
}

/* -------------------------------------------------------------------------
 * "Hide this photo of me"
 * ---------------------------------------------------------------------- */

/**
 * A guest takes a photo they're in out of the gallery (setup doc §6, §7.4).
 * Immediate, because waiting on staff to act on a privacy request is the
 * wrong default; staff see who asked and can re-approve if it was a mistake.
 * Hiding rotates the copies' links, so ones already shared stop working.
 *
 * There's no way to check the guest is actually in the photo — by design
 * nothing links a guest to a face — so this is bounded by a daily cap instead.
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
