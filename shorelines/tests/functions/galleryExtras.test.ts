import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getStorage } from "firebase-admin/storage";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { adminApp, adminDb, callFunction, forgedToken, freshUid, PROJECT_ID } from "./env";

/**
 * Gallery extras' server side (docs/face-search/Gallery_Extras.md), against
 * the emulators: the full-size download and its switches, the triggers that
 * keep favourites and full-size links from outliving a photo, the analytics
 * callable's rank check and arithmetic, and the two new config/live settings.
 *
 * Photos are seeded straight into Firestore with their "original" outside
 * `gallery/`, so processGalleryPhoto never fires and rewrites them.
 */

const functionsRequire = createRequire(
  path.join(__dirname, "..", "..", "functions", "package.json")
);
const sharp = functionsRequire("sharp") as typeof import("../../functions/node_modules/sharp")["default"];
const exifr = functionsRequire("exifr") as typeof import("../../functions/node_modules/exifr");

process.env.FIREBASE_STORAGE_EMULATOR_HOST ??= `127.0.0.1:${
  process.env.STORAGE_EMULATOR_PORT ?? 9199
}`;
const BUCKET = process.env.GALLERY_TEST_BUCKET ?? `${PROJECT_ID}.appspot.com`;
const bucket = () => getStorage(adminApp()).bucket(BUCKET);

const couple = () => forgedToken(freshUid("couple"), { role: "couple" });
const coordinator = () => forgedToken(freshUid("coord"), { role: "coordinator" });

let seq = 0;
const newId = () => `x${Date.now().toString(36)}-${++seq}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Other suites delete config/live in their hooks and run in parallel with
 * this one, so each case sets the fields it needs right before it calls.
 */
async function live(fields: Record<string, unknown>) {
  await adminDb().collection("config").doc("live").set(fields, { merge: true });
}

async function seedPhoto(extra: Record<string, unknown> = {}): Promise<string> {
  const id = newId();
  const originalPath = `test-originals/${id}.jpg`;
  const original = await sharp({
    create: { width: 1200, height: 800, channels: 3, background: "#3a8fb0" },
  })
    .jpeg()
    .withExif({ IFD0: { Make: "Apple", Model: "iPhone 15 Pro" } })
    .toBuffer();
  await bucket().file(originalPath).save(original, { contentType: "image/jpeg", resumable: false });
  await adminDb().collection("galleryPhotos").doc(id).set({
    ownerUid: freshUid("uploader"),
    status: "ready",
    visible: true,
    slideshow: false,
    originalPath,
    thumbUrl: `https://example.test/${id}.jpg`,
    uploadedAt: Timestamp.now(),
    ...extra,
  });
  return id;
}

async function eventually(check: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error("condition never held");
}

const fullCopy = (id: string) => bucket().file(`gallery-derived/${id}/full.jpg`);

beforeAll(async () => {
  await live({ galleryOpen: true, downloadsEnabled: true, originalDownloads: true });
});

afterAll(async () => {
  await adminDb()
    .collection("config")
    .doc("live")
    .update({ downloadsEnabled: FieldValue.delete(), originalDownloads: FieldValue.delete() })
    .catch(() => {});
});

describe("getGalleryDownload", { timeout: 60_000 }, () => {
  it("refuses a signed-out caller", async () => {
    const res = await callFunction("getGalleryDownload", { photoId: await seedPhoto() });
    expect(res.error?.status).toBe("UNAUTHENTICATED");
  });

  it("refuses while downloads are paused, or full size isn't offered", async () => {
    const id = await seedPhoto();
    const guest = forgedToken(freshUid("guest"));
    await live({ galleryOpen: true, downloadsEnabled: false, originalDownloads: true });
    let res = await callFunction("getGalleryDownload", { photoId: id }, guest);
    expect(res.error?.status).toBe("FAILED_PRECONDITION");
    await live({ galleryOpen: true, downloadsEnabled: true, originalDownloads: false });
    res = await callFunction("getGalleryDownload", { photoId: id }, guest);
    expect(res.error?.status).toBe("FAILED_PRECONDITION");
    // Absent means off for full size.
    await adminDb().collection("config").doc("live").update({ originalDownloads: FieldValue.delete() });
    res = await callFunction("getGalleryDownload", { photoId: id }, guest);
    expect(res.error?.status).toBe("FAILED_PRECONDITION");
  });

  it("refuses a photo guests can't see", async () => {
    const guest = forgedToken(freshUid("guest"));
    const hidden = await seedPhoto({ visible: false });
    const processing = await seedPhoto({ status: "processing" });
    await live({ galleryOpen: true, downloadsEnabled: true, originalDownloads: true });
    for (const photoId of [hidden, processing, "nothing-here-123"]) {
      const res = await callFunction("getGalleryDownload", { photoId }, guest);
      expect(res.error?.status).toBe("NOT_FOUND");
    }
    const res = await callFunction("getGalleryDownload", { photoId: "../x" }, guest);
    expect(res.error?.status).toBe("INVALID_ARGUMENT");
  });

  it("hands out a full-size copy with no EXIF, logs it, and kills the link when the photo is hidden", async () => {
    const id = await seedPhoto();
    const uid = freshUid("guest");
    await live({ galleryOpen: true, downloadsEnabled: true, originalDownloads: true });
    const res = await callFunction<{ url: string }>("getGalleryDownload", { photoId: id }, forgedToken(uid));
    expect(res.error).toBeUndefined();
    const url = res.result!.url;

    const fetched = await fetch(url);
    expect(fetched.status).toBe(200);
    const bytes = Buffer.from(await fetched.arrayBuffer());
    expect((await sharp(bytes).metadata()).width).toBe(1200);
    // The camera's make/model (and any GPS) stay in the original only.
    expect(await exifr.parse(bytes)).toBeUndefined();

    // A second call reuses the same copy rather than making another.
    const again = await callFunction<{ url: string }>("getGalleryDownload", { photoId: id }, forgedToken(uid));
    expect(again.result?.url).toBe(url);

    const logged = await adminDb()
      .collection("galleryEvents")
      .where("uid", "==", uid)
      .get();
    expect(logged.size).toBe(2);
    expect(logged.docs[0].get("kind")).toBe("download");
    expect(logged.docs[0].get("meta")).toEqual({ size: "original" });
    expect(logged.docs[0].get("photoId")).toBe(id);

    await adminDb().collection("galleryPhotos").doc(id).update({ visible: false });
    await eventually(async () => !(await fullCopy(id).exists())[0]);
    expect((await fetch(url)).status).not.toBe(200);
  });
});

describe("onGalleryPhotoDeleted", { timeout: 30_000 }, () => {
  it("takes a deleted photo's hearts and full-size copy with it, and no one else's", async () => {
    const id = await seedPhoto();
    const keep = await seedPhoto();
    await fullCopy(id).save(Buffer.from("x"), { resumable: false });
    const favs = adminDb().collection("galleryFavourites");
    for (const uid of ["a", "b", "c"].map((p) => freshUid(p))) {
      await favs.doc(`${uid}_${id}`).set({ uid, photoId: id, createdAt: Timestamp.now() });
    }
    await favs.doc(`k_${keep}`).set({ uid: "k", photoId: keep, createdAt: Timestamp.now() });

    await adminDb().collection("galleryPhotos").doc(id).delete();
    await eventually(async () => (await favs.where("photoId", "==", id).get()).empty);
    await eventually(async () => !(await fullCopy(id).exists())[0]);
    expect((await favs.doc(`k_${keep}`).get()).exists).toBe(true);
  });
});

describe("getGalleryAnalytics", { timeout: 30_000 }, () => {
  it("is couple rank and above", async () => {
    expect((await callFunction("getGalleryAnalytics", {})).error?.status).toBe("PERMISSION_DENIED");
    expect(
      (await callFunction("getGalleryAnalytics", {}, forgedToken(freshUid("guest")))).error?.status
    ).toBe("PERMISSION_DENIED");
    expect((await callFunction("getGalleryAnalytics", {}, coordinator())).error?.status).toBe(
      "PERMISSION_DENIED"
    );
  });

  it("matches a scripted set of actions", async () => {
    type Tiles = {
      tiles: Record<string, number | null>;
      topFavourites: { photoId: string; hearts: number; credit: string | null }[];
      leaderboard: { name: string | null; hearts: number }[];
    };
    const before = (await callFunction<Tiles>("getGalleryAnalytics", {}, couple())).result!;

    // 3 QR opens by 2 guests, 5 downloads by 2 guests, 2 searches (one empty),
    // 3 hearts on one photo.
    const [g1, g2] = [freshUid("g"), freshUid("g")];
    const events = adminDb().collection("galleryEvents");
    const log = (uid: string, kind: string, meta: Record<string, string> | null = null) =>
      events.add({ uid, kind, photoId: null, meta, createdAt: Timestamp.now() });
    await Promise.all([
      log(g1, "qr_open"),
      log(g1, "qr_open"),
      log(g2, "qr_open"),
      ...Array.from({ length: 4 }, () => log(g1, "download", { size: "web" })),
      log(g2, "download", { size: "original" }),
    ]);
    const searches = adminDb().collection("faceSearchLog");
    await searches.add({ uid: g1, matches: 3, threshold: 90, createdAt: Timestamp.now() });
    await searches.add({ uid: g2, matches: 0, threshold: 90, createdAt: Timestamp.now() });
    const credit = freshUid("Asha").slice(0, 40);
    const photo = await seedPhoto({ ownerUid: freshUid("owner"), credit });
    for (const uid of [g1, g2, freshUid("g")]) {
      await adminDb()
        .collection("galleryFavourites")
        .doc(`${uid}_${photo}`)
        .set({ uid, photoId: photo, createdAt: Timestamp.now() });
    }

    const after = (await callFunction<Tiles>("getGalleryAnalytics", {}, couple())).result!;
    const delta = (key: string) => Number(after.tiles[key]) - Number(before.tiles[key]);
    expect(delta("guestsViaQr")).toBe(2);
    expect(delta("downloads")).toBe(5);
    expect(delta("downloadsOriginal")).toBe(1);
    expect(delta("guestsDownloaded")).toBe(2);
    expect(delta("faceSearches")).toBe(2);
    expect(delta("favourites")).toBe(3);
    expect(after.topFavourites.find((f) => f.photoId === photo)).toMatchObject({ hearts: 3, credit });
    // The board is capped at ten, so an emulator holding busier contributors
    // from other tests could push this one off it.
    expect(after.leaderboard).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: credit, hearts: 3 })])
    );
  });
});

describe("updateWeddingLive — download settings", () => {
  it("is couple rank, takes booleans only, and is echoed by getWeddingLive", async () => {
    let res = await callFunction("updateWeddingLive", { downloadsEnabled: false }, coordinator());
    expect(res.error?.status).toBe("PERMISSION_DENIED");
    res = await callFunction("updateWeddingLive", { originalDownloads: "yes" }, couple());
    expect(res.error?.status).toBe("INVALID_ARGUMENT");

    res = await callFunction(
      "updateWeddingLive",
      { downloadsEnabled: false, originalDownloads: true },
      couple()
    );
    expect(res.error).toBeUndefined();
    const doc = (await adminDb().collection("config").doc("live").get()).data()!;
    expect(doc.downloadsEnabled).toBe(false);
    expect(doc.originalDownloads).toBe(true);

    const origin = `http://127.0.0.1:${process.env.FUNCTIONS_EMULATOR_PORT ?? 5001}`;
    const body = await (await fetch(`${origin}/${PROJECT_ID}/asia-south1/getWeddingLive`)).json();
    expect(body.downloadsEnabled).toBe(false);
    expect(body.originalDownloads).toBe(true);

    await live({ downloadsEnabled: true, originalDownloads: true });
  });
});
