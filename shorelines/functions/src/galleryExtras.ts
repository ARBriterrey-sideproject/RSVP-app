/**
 * Gallery extras — the server half of the setup doc's §6.1, translated from
 * Postgres/FastAPI to Firestore and callables. See
 * docs/face-search/Gallery_Extras.md for the mapping and the reasons.
 *
 * - `getGalleryDownload`: a full-size copy of one approved photo, while the
 *   couple allow it. Logs the download itself.
 * - `getGalleryAnalytics`: the couple's "Gallery activity" panel.
 * - `onGalleryPhotoDeleted` / `onGalleryPhotoHidden`: keep favourites and the
 *   full-size copy from outliving the photo, or its approval.
 *
 * The activity log and favourites are otherwise direct client writes, checked
 * by firestore.rules (the "Gallery extras" block); nothing here is needed for
 * a heart or a page view.
 */

import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { logger } from "firebase-functions/v2";
import { onDocumentDeleted, onDocumentUpdated } from "firebase-functions/v2/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import sharp from "sharp";
import {
  type ActivityEventRow,
  type GalleryEventKind,
  type PhotoRow,
  type SearchRow,
  summariseGalleryActivity,
} from "./galleryActivity";
import {
  ENFORCE_APP_CHECK,
  GALLERY_PHOTO_ID,
  RANK,
  REGION,
  assert,
  db,
  galleryVisibleToGuests,
  rankOf,
  rejectPhotographer,
  saveDerivedCopy,
  storageTokenUrl,
} from "./shared";

/**
 * Firestore triggers must run where the database lives. asia-south1 matches
 * the callables; CHECK the production database's location before deploying,
 * as for GALLERY_TRIGGER_REGION in index.ts. The emulator doesn't care.
 */
const FIRESTORE_TRIGGER_REGION = REGION;

/** Where the guest-facing full-size copy lives, beside display.jpg and thumb.jpg. */
export function fullCopyPath(photoId: string): string {
  return `gallery-derived/${photoId}/full.jpg`;
}

/**
 * The server's own write to the activity log. Never throws: analytics must
 * never break the guest action it describes (setup doc §6.1.1).
 */
export async function logGalleryEvent(
  uid: string,
  kind: GalleryEventKind,
  photoId: string | null,
  meta: Record<string, string> | null = null
): Promise<void> {
  try {
    await db.collection("galleryEvents").add({
      uid,
      kind,
      photoId,
      meta,
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (error) {
    logger.warn("gallery event log failed", { kind, error: String(error) });
  }
}

/**
 * The two download settings, read the way the client merges them
 * (src/content/overlay.ts): downloads default on, full size defaults off.
 */
function downloadPolicy(live: FirebaseFirestore.DocumentData) {
  return {
    galleryOpen: galleryVisibleToGuests(live),
    downloadsEnabled: live.downloadsEnabled !== false,
    originalDownloads: live.originalDownloads === true,
  };
}

/**
 * A link to a full-resolution copy of one approved photo, for a guest to save.
 *
 * Not the untouched original. That file keeps every EXIF tag the phone wrote
 * — GPS position included — and its one download token is shared with staff
 * and never rotated, so a link handed to a guest would outlive the photo
 * being hidden. Instead this makes, once per photo, a full-size JPEG with the
 * orientation applied and no metadata (sharp writes none unless asked), at
 * `gallery-derived/{photoId}/full.jpg`. `onGalleryPhotoHidden` deletes it when
 * the photo is hidden, which kills every link already given out; the next
 * request after a re-approval makes a fresh one.
 *
 * The web-size download needs no callable: it is the display copy guests
 * already hold. This one does, because it is the one the switch has to be
 * able to refuse server-side.
 */
export const getGalleryDownload = onCall(
  {
    region: REGION,
    enforceAppCheck: ENFORCE_APP_CHECK,
    // A 48 MP decode is a few hundred MB, as in processGalleryPhoto.
    memory: "2GiB",
    cpu: 1,
    concurrency: 4,
    maxInstances: 5,
    timeoutSeconds: 120,
  },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in to download photos.");
    }
    rejectPhotographer(request.auth);

    const { photoId } = (request.data ?? {}) as { photoId?: unknown };
    assert(
      typeof photoId === "string" && GALLERY_PHOTO_ID.test(photoId),
      "photoId is not valid"
    );

    const live = (await db.collection("config").doc("live").get()).data() ?? {};
    const policy = downloadPolicy(live);
    if (!policy.downloadsEnabled || !policy.originalDownloads) {
      throw new HttpsError("failed-precondition", "downloads_off");
    }

    const snap = await db.collection("galleryPhotos").doc(photoId as string).get();
    const originalPath = snap.get("originalPath");
    // The same three conditions as the guest branch of the galleryPhotos rule:
    // a photo a guest couldn't see is a photo they can't download.
    if (
      !snap.exists ||
      snap.get("visible") !== true ||
      snap.get("status") !== "ready" ||
      !policy.galleryOpen ||
      typeof originalPath !== "string"
    ) {
      throw new HttpsError("not-found", "That photo isn't available.");
    }

    const bucket = getStorage().bucket();
    const path = fullCopyPath(photoId as string);
    const file = bucket.file(path);
    const [metadata] = await file.getMetadata().catch(() => [null]);
    const token = metadata?.metadata?.firebaseStorageDownloadTokens
      ?.toString()
      .split(",")[0];

    let url: string;
    if (metadata && token) {
      url = storageTokenUrl(bucket.name, path, token);
    } else {
      let data: Buffer;
      try {
        const [original] = await bucket.file(originalPath).download();
        data = await sharp(original, { failOn: "none" })
          .rotate()
          .jpeg({ quality: 92, mozjpeg: true })
          .toBuffer();
      } catch (error) {
        // Most likely the original is gone, or HEIC the runtime's sharp can't
        // decode. The client falls back to the web-size copy.
        logger.warn("gallery full-size copy failed", {
          photoId,
          error: String(error),
        });
        throw new HttpsError("unavailable", "full_size_unavailable");
      }
      url = await saveDerivedCopy(bucket, path, data);
    }

    await logGalleryEvent(uid, "download", photoId as string, { size: "original" });
    return { url };
  }
);

/**
 * A deleted photo takes its hearts and its full-size copy with it — the
 * Firestore stand-in for the spec's `on delete cascade`. `moderateGalleryPhoto`
 * ("delete") removes the original and the two smaller copies but knows nothing
 * of either.
 */
export const onGalleryPhotoDeleted = onDocumentDeleted(
  { document: "galleryPhotos/{photoId}", region: FIRESTORE_TRIGGER_REGION },
  async (event) => {
    const photoId = event.params.photoId;
    await getStorage()
      .bucket()
      .file(fullCopyPath(photoId))
      .delete()
      .catch(() => {});

    // Paged, so a photo hearted by every guest still fits in batches.
    for (;;) {
      const page = await db
        .collection("galleryFavourites")
        .where("photoId", "==", photoId)
        .limit(400)
        .get();
      if (page.empty) break;
      const batch = db.batch();
      for (const doc of page.docs) batch.delete(doc.ref);
      await batch.commit();
      if (page.size < 400) break;
    }
  }
);

/**
 * Hiding a photo rotates its display and thumbnail tokens (index.ts), so
 * links already handed out stop working. This does the same for the
 * full-size copy, by deleting it. Favourites are left alone: the photo may
 * come back, and the client already drops a heart whose photo isn't in the
 * feed.
 */
export const onGalleryPhotoHidden = onDocumentUpdated(
  { document: "galleryPhotos/{photoId}", region: FIRESTORE_TRIGGER_REGION },
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (before?.visible !== true || after?.visible === true) return;
    await getStorage()
      .bucket()
      .file(fullCopyPath(event.params.photoId))
      .delete()
      .catch(() => {});
  }
);

function millis(value: unknown): number | null {
  return value instanceof Timestamp ? value.toMillis() : null;
}

/**
 * The couple's "Gallery activity" panel (setup doc §6.1.5): reach, downloads,
 * favourites, face searches, per-day counts in India time, and pipeline
 * health. Couple rank, like `manageGallery`.
 *
 * Reads whole collections with field masks. At this wedding's size (under a
 * thousand guests) that's a few thousand small documents per open, which is
 * cheaper and simpler than keeping running counters correct. If it ever gets
 * slow, the per-day table is the part to pre-aggregate first.
 */
export const getGalleryAnalytics = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK, memory: "512MiB" },
  async (request) => {
    // viewGalleryAnalytics = couple (3). Keep in sync with CAPABILITIES in
    // src/lib/auth/roles.ts.
    if (rankOf(request.auth?.token.role) < RANK.couple) {
      throw new HttpsError(
        "permission-denied",
        "Only the couple can see gallery activity."
      );
    }

    const [events, searches, favourites, photos] = await Promise.all([
      db.collection("galleryEvents").select("uid", "kind", "createdAt", "meta").get(),
      // Written by the face-search module; only read here.
      db.collection("faceSearchLog").select("uid", "matches", "createdAt").get(),
      db.collection("galleryFavourites").select("uid", "photoId").get(),
      db
        .collection("galleryPhotos")
        .select("status", "visible", "moderatedAt", "faceStatus", "uploadedAt", "thumbUrl", "ownerUid", "credit")
        .get(),
    ]);

    const summary = summariseGalleryActivity({
      events: events.docs.map(
        (doc): ActivityEventRow => ({
          uid: String(doc.get("uid") ?? ""),
          kind: String(doc.get("kind") ?? ""),
          at: millis(doc.get("createdAt")),
          size: typeof doc.get("meta.size") === "string" ? doc.get("meta.size") : null,
        })
      ),
      searches: searches.docs.map(
        (doc): SearchRow => ({
          uid: String(doc.get("uid") ?? ""),
          matches: Number(doc.get("matches")) || 0,
          at: millis(doc.get("createdAt")),
        })
      ),
      favourites: favourites.docs.map((doc) => ({
        uid: String(doc.get("uid") ?? ""),
        photoId: String(doc.get("photoId") ?? ""),
      })),
      photos: photos.docs.map(
        (doc): PhotoRow => ({
          id: doc.id,
          status: String(doc.get("status") ?? "unknown"),
          visible: doc.get("visible") === true,
          reviewed: doc.get("moderatedAt") != null,
          faceStatus: typeof doc.get("faceStatus") === "string" ? doc.get("faceStatus") : null,
          uploadedAt: millis(doc.get("uploadedAt")),
          thumbUrl: typeof doc.get("thumbUrl") === "string" ? doc.get("thumbUrl") : null,
          ownerUid: String(doc.get("ownerUid") ?? ""),
          credit: typeof doc.get("credit") === "string" ? doc.get("credit") : null,
        })
      ),
    });

    return { ...summary, generatedAt: new Date().toISOString() };
  }
);
