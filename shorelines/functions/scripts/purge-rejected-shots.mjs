#!/usr/bin/env node
/**
 * Deletes binned official shots — their preview, review thumbnail and
 * `officialShots` doc — on the retention date agreed with the couple
 * (spec §7.3, docs/face-search/Camera_Relay.md). A binned shot's original was
 * never uploaded, so this is everything of it the cloud holds. The relay
 * laptop's copies are deleted separately, by hand (see shorelines/relay/README.md).
 *
 * Only ever `status == "binned"` — a frame a reviewer explicitly put in the
 * Bin. Never "kept_in_burst" (not picked, but kept), never "culled" (its
 * pixels never left the laptop; the doc is a few numbers), never anything
 * approved. Each doc is re-read just before it is deleted, so one restored
 * from the Bin while this runs survives.
 *
 * Dry run by default: it lists what it would delete and touches nothing.
 *
 *   node functions/scripts/purge-rejected-shots.mjs \
 *     --before 2027-01-31 \
 *     --bucket shorelines-rsvp-app.firebasestorage.app \
 *     [--delete]
 *
 * `--before` compares against when the shot was binned (`binnedAt`), in India
 * time. Production needs Application Default Credentials
 * (`gcloud auth application-default login`) and `GCLOUD_PROJECT` set. Against
 * the emulators set FIRESTORE_EMULATOR_HOST, FIREBASE_STORAGE_EMULATOR_HOST
 * and GCLOUD_PROJECT=demo-shorelines, and pass --bucket demo-shorelines.appspot.com.
 *
 * Re-runnable: an already-deleted file is not an error. Record the date you
 * ran it with --delete; §7.3 asks for that.
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { getStorage } = require("firebase-admin/storage");

function args() {
  const out = { delete: false };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === "--delete") out.delete = true;
    else if (key === "--before") out.before = argv[++i];
    else if (key === "--bucket") out.bucket = argv[++i];
    else throw new Error(`Unknown argument: ${key}`);
  }
  if (!out.before || !/^\d{4}-\d{2}-\d{2}$/.test(out.before) || !out.bucket) {
    throw new Error(
      "Usage: purge-rejected-shots.mjs --before YYYY-MM-DD --bucket <name> [--delete]"
    );
  }
  return out;
}

async function main() {
  const opts = args();
  // Midnight India time at the start of --before.
  const cutoff = new Date(`${opts.before}T00:00:00+05:30`);
  if (Number.isNaN(cutoff.getTime())) throw new Error("--before is not a real date");

  initializeApp({ storageBucket: opts.bucket });
  const db = getFirestore();
  const bucket = getStorage().bucket(opts.bucket);

  // Equality on status only (no composite index needed); the date is checked
  // here. A few thousand binned docs at most.
  const snap = await db.collection("officialShots").where("status", "==", "binned").get();
  const due = snap.docs.filter((doc) => {
    const at = doc.get("binnedAt");
    return at instanceof Timestamp && at.toDate() < cutoff;
  });

  console.log(
    `${due.length} binned shot(s) binned before ${opts.before} IST (of ${snap.size} in the Bin)` +
      (opts.delete ? " — deleting" : " — dry run, pass --delete to remove them")
  );
  if (!opts.delete) {
    for (const doc of due.slice(0, 20)) {
      console.log(`  ${doc.id}  ${doc.get("photographer")}  ${doc.get("filename")}`);
    }
    if (due.length > 20) console.log(`  … and ${due.length - 20} more`);
    return;
  }

  let done = 0;
  let failed = 0;
  for (const doc of due) {
    const paths = [doc.get("proxyPath"), doc.get("thumbPath")].filter(
      (p) => typeof p === "string" && p.startsWith("official-proxies/")
    );
    try {
      // Restored since the listing? Then it isn't ours to delete.
      const now = await doc.ref.get();
      if (now.get("status") !== "binned") {
        console.log(`  skipped ${doc.id}: no longer in the Bin`);
        continue;
      }
      await Promise.all(
        paths.map((p) => bucket.file(p).delete({ ignoreNotFound: true }))
      );
      await doc.ref.delete();
      done += 1;
    } catch (error) {
      failed += 1;
      console.error(`✗ ${doc.id}: ${error.message}`);
    }
    if (done % 100 === 0 && done) console.log(`${done} / ${due.length}`);
  }
  console.log(`Deleted ${done}, failed ${failed}. Ran on ${new Date().toISOString()}.`);
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
