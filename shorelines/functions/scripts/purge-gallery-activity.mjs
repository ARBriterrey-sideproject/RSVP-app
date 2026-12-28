#!/usr/bin/env node
/**
 * Retention for the gallery activity log and favourites — setup doc §7.3,
 * docs/face-search/Gallery_Extras.md. Run once, 90 days after the event:
 *
 *   1. writes `aggregates/galleryActivity`: the same counts the dashboard's
 *      Gallery activity panel shows (per kind, distinct guests per kind,
 *      per India-time day), with no uid in it;
 *   2. deletes every `galleryEvents` and `galleryFavourites` document.
 *
 * Dry run by default; pass --apply to write and delete.
 *
 *   node functions/scripts/purge-gallery-activity.mjs --project shorelines-rsvp-app
 *   node functions/scripts/purge-gallery-activity.mjs --project shorelines-rsvp-app --apply
 *
 * Production needs Application Default Credentials with Firestore access
 * (`gcloud auth application-default login`). Against the emulator, set
 * FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 and pass --project demo-shorelines.
 *
 * One guest's data on request: --uid <uid> deletes only that guest's events
 * and favourites, and writes no aggregate.
 *
 * `faceSearchLog` is the face-search module's; its own retention lives there.
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}
const apply = process.argv.includes("--apply");
const projectId = arg("project");
const uid = arg("uid");
if (!projectId) {
  console.error("--project is required");
  process.exit(1);
}

initializeApp({ projectId });
const db = getFirestore();

const IST_OFFSET_MS = 330 * 60 * 1000;
const indiaDay = (ms) => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);

async function deleteAll(query, label) {
  let total = 0;
  for (;;) {
    const page = await query.limit(400).get();
    if (page.empty) break;
    if (!apply) {
      total += page.size;
      if (page.size < 400) break;
      // A dry run can't page by deleting; count the rest instead.
      total += (await query.count().get()).data().count - page.size;
      break;
    }
    const batch = db.batch();
    for (const doc of page.docs) batch.delete(doc.ref);
    await batch.commit();
    total += page.size;
  }
  console.log(`${apply ? "deleted" : "would delete"} ${total} ${label}`);
}

if (uid) {
  await deleteAll(db.collection("galleryEvents").where("uid", "==", uid), "events");
  await deleteAll(db.collection("galleryFavourites").where("uid", "==", uid), "favourites");
  process.exit(0);
}

const events = await db.collection("galleryEvents").select("uid", "kind", "createdAt").get();
const favourites = await db.collection("galleryFavourites").select("photoId").get();

const byKind = {};
const guestsByKind = {};
const byDay = {};
for (const doc of events.docs) {
  const kind = String(doc.get("kind"));
  byKind[kind] = (byKind[kind] ?? 0) + 1;
  (guestsByKind[kind] ??= new Set()).add(String(doc.get("uid")));
  const at = doc.get("createdAt");
  if (at && typeof at.toMillis === "function") {
    const day = (byDay[indiaDay(at.toMillis())] ??= {});
    day[kind] = (day[kind] ?? 0) + 1;
  }
}
const hearts = {};
for (const doc of favourites.docs) {
  const photoId = String(doc.get("photoId"));
  hearts[photoId] = (hearts[photoId] ?? 0) + 1;
}

const aggregate = {
  events: byKind,
  distinctGuests: Object.fromEntries(
    Object.entries(guestsByKind).map(([kind, set]) => [kind, set.size])
  ),
  byDay,
  favourites: favourites.size,
  // Photo ids only, no uids: which photos were loved, not by whom.
  topFavourites: Object.entries(hearts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([photoId, count]) => ({ photoId, hearts: count })),
  summarisedAt: FieldValue.serverTimestamp(),
};

console.log(JSON.stringify({ ...aggregate, summarisedAt: "(server time)" }, null, 2));
if (apply) {
  await db.collection("aggregates").doc("galleryActivity").set(aggregate);
  console.log("wrote aggregates/galleryActivity");
}
await deleteAll(db.collection("galleryEvents"), "events");
await deleteAll(db.collection("galleryFavourites"), "favourites");
