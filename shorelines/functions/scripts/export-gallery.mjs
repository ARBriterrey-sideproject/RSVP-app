#!/usr/bin/env node
/**
 * Downloads every gallery original into a folder per section, for handing to
 * the couple — docs/Single_Gallery_Plan.md §7.
 *
 * It decides nothing. The sections come from the CSV the dashboard's Gallery
 * panel downloads ("Download the list"), which is built from the live event
 * times, so this script never needs its own copy of the schedule.
 *
 *   node functions/scripts/export-gallery.mjs \
 *     --manifest ~/Downloads/gallery-….csv \
 *     --out ~/Desktop/wedding-photos \
 *     --bucket shorelines-rsvp-app.firebasestorage.app
 *
 * Production needs Application Default Credentials with read access to the
 * bucket (`gcloud auth application-default login`). Against the emulator, set
 * FIREBASE_STORAGE_EMULATOR_HOST=127.0.0.1:9199 and pass
 * --bucket demo-shorelines.appspot.com.
 *
 * Re-runnable: files already on disk are skipped, so an interrupted export
 * just carries on. Duplicates are left out; hidden photos are included unless
 * --skip-hidden is given, since hiding is about guests, not the couple.
 */

import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const { initializeApp } = require("firebase-admin/app");
const { getStorage } = require("firebase-admin/storage");

function args() {
  const out = { skipHidden: false, concurrency: 4 };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === "--skip-hidden") out.skipHidden = true;
    else if (key === "--manifest") out.manifest = argv[++i];
    else if (key === "--out") out.out = argv[++i];
    else if (key === "--bucket") out.bucket = argv[++i];
    else if (key === "--concurrency") out.concurrency = Number(argv[++i]) || 4;
    else throw new Error(`Unknown argument: ${key}`);
  }
  if (!out.manifest || !out.out || !out.bucket) {
    throw new Error("Usage: export-gallery.mjs --manifest <csv> --out <dir> --bucket <name> [--skip-hidden]");
  }
  return out;
}

/** RFC 4180 CSV, as GalleryPanel writes it: every cell quoted, "" for a quote. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (c !== "\r") cell += c;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  const [header, ...body] = rows;
  return body.map((cells) => Object.fromEntries(header.map((key, i) => [key, cells[i] ?? ""])));
}

/** Folder and file names come from guests' data via event names; keep them tame. */
function safe(name) {
  return name.replace(/[/\\:*?"<>|\u0000-\u001f]+/g, "-").replace(/^\.+/, "").slice(0, 120) || "photo";
}

async function main() {
  const opts = args();
  initializeApp({ storageBucket: opts.bucket });
  const bucket = getStorage().bucket(opts.bucket);

  const rows = parseCsv(readFileSync(opts.manifest, "utf8")).filter(
    (row) =>
      row.originalPath &&
      !row.duplicateOf &&
      row.status !== "rejected" &&
      !(opts.skipHidden && row.visible !== "true")
  );

  let done = 0;
  let skipped = 0;
  let failed = 0;
  const queue = [...rows];

  async function worker() {
    for (let row = queue.shift(); row; row = queue.shift()) {
      const dir = path.join(opts.out, safe(row.folder || "Uncategorized"));
      const target = path.join(dir, safe(row.fileName || `${row.photoId}.jpg`));
      if (existsSync(target)) {
        skipped += 1;
        continue;
      }
      mkdirSync(dir, { recursive: true });
      try {
        await bucket.file(row.originalPath).download({ destination: target });
        done += 1;
      } catch (error) {
        failed += 1;
        console.error(`✗ ${row.photoId}: ${error.message}`);
      }
      if ((done + skipped + failed) % 25 === 0) {
        console.log(`${done + skipped + failed} / ${rows.length}`);
      }
    }
  }

  await Promise.all(Array.from({ length: opts.concurrency }, worker));
  console.log(`Downloaded ${done}, already there ${skipped}, failed ${failed} — into ${opts.out}`);
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
