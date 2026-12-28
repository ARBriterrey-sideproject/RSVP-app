/**
 * Deletes the gallery on its keep-until date (30 March 2027 by default),
 * as the terms promise. Decided 26 Dec 2026: "delete on those dates", so this
 * runs by itself now; until then it was functions/scripts/purge-gallery.mjs,
 * run by hand.
 *
 * The date is `config/live.galleryKeepUntil` when an admin has saved one (an
 * extension the couple bought moves it), else DEFAULT_GALLERY_KEEP_UNTIL. It
 * runs late on that day, India time, and once.
 *
 * Hand the albums over first (export-gallery.mjs): nothing here can be undone.
 */

import { getStorage } from "firebase-admin/storage";
import { FieldValue } from "firebase-admin/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { logger } from "firebase-functions/v2";
import { REGION, db, galleryKeepUntil, indiaDate } from "./shared";

/** Keep in step with functions/scripts/purge-gallery.mjs. */
const PREFIXES = ["gallery/", "gallery-derived/", "official-proxies/"];
const COLLECTIONS = [
  "galleryPhotos",
  "galleryFaces",
  "galleryFavourites",
  "galleryCredits",
  "officialShots",
  "faceMatches",
];

export const purgeExpiredGallery = onSchedule(
  {
    schedule: "45 23 * * *",
    timeZone: "Asia/Kolkata",
    region: REGION,
    timeoutSeconds: 540,
    memory: "1GiB",
  },
  async () => {
    const result = await runGalleryRetention();
    if (result.purged) logger.info("gallery deleted on its keep-until date", result);
  }
);

/**
 * The scheduled job's body, exported so tests can run it. On or after the
 * keep-until date: documents first (so nothing lists a photo whose file has
 * gone), then the files. Records the run in `galleryRetention/purge`.
 */
export async function runGalleryRetention(
  now = Date.now(),
  bucketName?: string
): Promise<{ purged: boolean; keepUntil: string }> {
  const live = (await db.collection("config").doc("live").get()).data() ?? {};
  const keepUntil = galleryKeepUntil(live);
  if (indiaDate(now) < keepUntil) return { purged: false, keepUntil };
  const marker = db.collection("galleryRetention").doc("purge");
  const done = await marker.get();
  if (done.exists && done.get("keepUntil") === keepUntil) return { purged: false, keepUntil };

  for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name));
  const bucket = bucketName ? getStorage().bucket(bucketName) : getStorage().bucket();
  for (const prefix of PREFIXES) await bucket.deleteFiles({ prefix, force: true });

  await marker.set({ purgedAt: FieldValue.serverTimestamp(), keepUntil });
  return { purged: true, keepUntil };
}
