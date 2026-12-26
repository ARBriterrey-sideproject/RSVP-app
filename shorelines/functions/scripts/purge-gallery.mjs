#!/usr/bin/env node
/**
 * Deletes the whole gallery once the time the couple paid for has run out:
 * every original, display copy, thumbnail and official preview, plus the
 * `galleryPhotos`, `galleryFaces`, `galleryFavourites`, `galleryCredits`,
 * `officialShots` and `faceMatches` documents.
 *
 * Since 26 Dec 2026 the scheduled `purgeExpiredGallery` function
 * (functions/src/galleryRetention.ts) does this by itself, late on the
 * keep-until date, India time. This script stays as the manual fallback (a
 * dry run to see what would go, or a run if the job ever fails). Hand the
 * albums over first (export-gallery.mjs) either way.
 *
 *   node functions/scripts/purge-gallery.mjs --bucket <name> [--delete]
 *
 * Dry run by default. With --delete it still refuses until the day after the
 * keep-until date in `config/live.galleryKeepUntil` (India time). To delete
 * earlier, an admin changes that date in the dashboard first.
 *
 * Not touched here: the Rekognition face collection (emptied on 29 Jan 2027
 * by the scheduled `purgeFaceSearchData`; by hand, rekognition-collection.mjs
 * delete --yes), the activity log
 * (purge-gallery-activity.mjs) and voice memories.
 *
 * Production needs Application Default Credentials and GCLOUD_PROJECT. Against
 * the emulators set FIRESTORE_EMULATOR_HOST, FIREBASE_STORAGE_EMULATOR_HOST
 * and GCLOUD_PROJECT=demo-shorelines.
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { getStorage } = require("firebase-admin/storage");

/** Keep in step with DEFAULT_GALLERY_KEEP_UNTIL in functions/src/shared.ts. */
const DEFAULT_KEEP_UNTIL = "2027-03-30";
const PREFIXES = ["gallery/", "gallery-derived/", "official-proxies/"];
const COLLECTIONS = [
  "galleryPhotos",
  "galleryFaces",
  "galleryFavourites",
  "galleryCredits",
  "officialShots",
  "faceMatches",
];

function args() {
  const out = { delete: false };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === "--delete") out.delete = true;
    else if (key === "--bucket") out.bucket = argv[++i];
    else throw new Error(`Unknown argument: ${key}`);
  }
  if (!out.bucket) throw new Error("Usage: purge-gallery.mjs --bucket <name> [--delete]");
  return out;
}

async function main() {
  const opts = args();
  initializeApp({ storageBucket: opts.bucket });
  const db = getFirestore();
  const bucket = getStorage().bucket(opts.bucket);

  const live = await db.doc("config/live").get();
  const keepUntil = live.get("galleryKeepUntil") ?? DEFAULT_KEEP_UNTIL;
  const end = Date.parse(`${keepUntil}T23:59:59+05:30`);
  if (Number.isNaN(end)) throw new Error(`Keep-until date "${keepUntil}" is not a date.`);

  for (const prefix of PREFIXES) {
    const [files] = await bucket.getFiles({ prefix });
    console.log(`${prefix}  ${files.length} file(s)`);
  }
  for (const name of COLLECTIONS) {
    const count = await db.collection(name).count().get();
    console.log(`${name}  ${count.data().count} document(s)`);
  }
  console.log(`Photos are kept until ${keepUntil} (India time).`);

  if (!opts.delete) {
    console.log("Dry run. Pass --delete to remove all of the above.");
    return;
  }
  if (Date.now() <= end) {
    throw new Error("Refusing: the keep-until date has not passed.");
  }

  // Documents first, so nothing still lists a photo whose file has gone.
  for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name));
  for (const prefix of PREFIXES) await bucket.deleteFiles({ prefix, force: true });
  console.log(`Deleted. Ran on ${new Date().toISOString()}.`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
