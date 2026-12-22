import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FieldValue } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { adminApp, adminDb, callFunction, forgedToken, freshUid, PROJECT_ID } from "./env";

/**
 * The single gallery's server side, end to end against the emulators
 * (docs/Single_Gallery_Plan.md): a real JPEG lands in `gallery/`, the
 * Storage trigger reads its capture time and makes the copies, and the
 * callables moderate it. Fixtures are generated with sharp — the same library
 * the trigger uses — so each one carries exactly the EXIF a case needs.
 */

// sharp lives in the functions package, not the app's.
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

async function jpeg(
  exif: { make?: string; model?: string; taken?: string; offset?: string } | null,
  size = { width: 3000, height: 2000 },
  color = "#3a8fb0"
): Promise<Buffer> {
  const image = sharp({
    create: { ...size, channels: 3, background: color },
  }).jpeg({ quality: 80 });
  if (!exif) return image.toBuffer();
  return image
    .withExif({
      IFD0: {
        ...(exif.make ? { Make: exif.make } : {}),
        ...(exif.model ? { Model: exif.model } : {}),
      },
      IFD2: {
        ...(exif.taken ? { DateTimeOriginal: exif.taken } : {}),
        ...(exif.offset ? { OffsetTimeOriginal: exif.offset } : {}),
      },
    })
    .toBuffer();
}

let idSeq = 0;
function photoId(): string {
  idSeq += 1;
  return `t${Date.now().toString(36)}-${idSeq}-${Math.random().toString(36).slice(2, 10)}`;
}

async function upload(
  ownerUid: string,
  id: string,
  data: Buffer,
  contentType = "image/jpeg"
): Promise<void> {
  await bucket().file(`gallery/${ownerUid}/${id}`).save(data, { contentType, resumable: false });
}

/** Waits for the trigger to finish with a photo. */
async function settled(id: string, timeoutMs = 25_000): Promise<FirebaseFirestore.DocumentData> {
  const ref = adminDb().collection("galleryPhotos").doc(id);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await ref.get();
    const status = snap.get("status");
    if (snap.exists && status !== "processing") return snap.data()!;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`galleryPhotos/${id} never settled`);
}

async function exists(objectPath: string): Promise<boolean> {
  const [found] = await bucket().file(objectPath).exists();
  return found;
}

const couple = () => forgedToken(freshUid("couple"), { role: "couple" });
const coordinator = () => forgedToken(freshUid("coord"), { role: "coordinator" });

beforeAll(async () => {
  await adminDb().collection("config").doc("live").delete().catch(() => {});
});

afterAll(async () => {
  await adminDb().collection("config").doc("live").delete().catch(() => {});
});

describe("processGalleryPhoto", { timeout: 60_000 }, () => {
  it("reads a camera photo's capture time and makes metadata-free copies", async () => {
    const owner = freshUid("guest");
    const id = photoId();
    await upload(
      owner,
      id,
      await jpeg({ make: "Apple", model: "iPhone 15 Pro", taken: "2026:12:29 19:42:10", offset: "+05:30" })
    );

    const doc = await settled(id);
    expect(doc.status).toBe("ready");
    expect(doc.ownerUid).toBe(owner);
    expect(doc.capturedAt.toDate().toISOString()).toBe("2026-12-29T14:12:10.000Z");
    expect(doc.capturedAtOffset).toBe("exif");
    expect(doc.camera).toEqual({ make: "Apple", model: "iPhone 15 Pro" });
    expect(doc.visible).toBe(true);
    expect(doc.moderatedBy).toBe("auto");
    expect(doc.moderatedAt).toBeTruthy();
    expect(doc.eventOverride).toBeNull();
    expect(doc.slideshow).toBe(false);
    expect(doc.duplicateOf).toBeNull();
    expect(Math.max(doc.width, doc.height)).toBe(2048);

    const [display] = await bucket().file(doc.displayPath).download();
    const [thumb] = await bucket().file(doc.thumbPath).download();
    expect((await sharp(thumb).metadata()).width).toBe(480);
    // The copies guests see carry no EXIF at all — nothing to leak.
    expect(await exifr.parse(display)).toBeUndefined();
    expect(await exifr.parse(thumb)).toBeUndefined();

    // The stored URL serves the display copy.
    const res = await fetch(doc.displayUrl);
    expect(res.status).toBe(200);
  });

  it.each([
    ["17:59", false],
    ["18:00", true],
    ["22:00", true],
    ["22:01", false],
  ] as const)("applies the Sangeet margin at %s", async (time, visible) => {
    const id = photoId();
    const bytes = await jpeg({ make: "Canon", taken: `2026:12:29 ${time}:00` }, { width: 320, height: 240 });
    await upload(freshUid("guest"), id, bytes);
    const doc = await settled(id);
    expect(doc.visible).toBe(visible);
    expect(doc.moderatedBy).toBe(visible ? "auto" : undefined);
  });

  it.each([false, true])("waits for a hidden event, including an overlap (%s)", async (overlap) => {
    const live = adminDb().collection("config").doc("live");
    await live.set({
      hiddenEventIds: ["sangeet"],
      events: overlap ? { haldi: { startsAt: "2026-12-29T19:00:00+05:30", endsAt: "2026-12-29T21:00:00+05:30" } } : {},
    });
    try {
      const id = photoId();
      const taken = overlap ? "2026:12:29 19:20:00" : "2026:12:29 19:10:00";
      await upload(freshUid("guest"), id, await jpeg({ make: "Canon", taken }, { width: 320, height: 240 }));
      const doc = await settled(id);
      expect(doc.duplicateOf).toBeNull();
      expect(doc.visible).toBe(false);
      expect(doc.moderatedAt).toBeUndefined();
    } finally {
      await live.delete();
    }
  });

  it("leaves a stripped photo (a WhatsApp copy) without a capture time", async () => {
    const id = photoId();
    await bucket().file(`gallery/${freshUid("guest")}/${id}`).save(
      await jpeg(null, { width: 800, height: 600 }, "#c08040"),
      {
        contentType: "image/jpeg",
        metadata: { metadata: { capturedAt: "2026-12-29T14:12:10Z", eventOverride: "sangeet", visible: "true" } },
      }
    );
    const doc = await settled(id);
    expect(doc.status).toBe("ready");
    expect(doc.capturedAt).toBeNull();
    expect(doc.capturedAtOffset).toBeNull();
    expect(doc.eventOverride).toBeNull();
    expect(doc.visible).toBe(false);
    expect(doc.moderatedAt).toBeUndefined();
    // Smaller than the display edge: never enlarged.
    expect(doc.width).toBe(800);
  });

  it("assumes India time when the camera wrote no offset, and ignores a time with no camera", async () => {
    const withCamera = photoId();
    const withoutCamera = photoId();
    await upload(
      freshUid("guest"),
      withCamera,
      await jpeg({ make: "Canon", taken: "2026:12:30 10:15:00" }, { width: 400, height: 300 }, "#204060")
    );
    await upload(
      freshUid("guest"),
      withoutCamera,
      await jpeg({ taken: "2026:12:30 10:15:00" }, { width: 400, height: 300 }, "#602040")
    );
    const a = await settled(withCamera);
    expect(a.capturedAt.toDate().toISOString()).toBe("2026-12-30T04:45:00.000Z");
    expect(a.capturedAtOffset).toBe("assumed-ist");
    const b = await settled(withoutCamera);
    expect(b.capturedAt).toBeNull();
  });

  it("marks a second copy of the same file as a duplicate and keeps it out of the gallery", async () => {
    const bytes = await jpeg({ make: "Canon", taken: "2026:12:29 19:30:00" }, { width: 300, height: 300 }, "#7a6350");
    const first = photoId();
    const second = photoId();
    await upload(freshUid("guest"), first, bytes);
    expect((await settled(first)).visible).toBe(true);
    await upload(freshUid("guest"), second, bytes);
    const doc = await settled(second);
    expect(doc.duplicateOf).toBe(first);
    expect(doc.moderatedAt).toBeUndefined();
    expect(doc.visible).toBe(false);
  });

  it("keeps an undecodable original and marks it failed rather than losing it", async () => {
    const owner = freshUid("guest");
    const id = photoId();
    await upload(owner, id, Buffer.from("not really a jpeg"), "image/heic");
    const doc = await settled(id);
    expect(doc.status).toBe("failed");
    expect(doc.visible).toBe(false);
    expect(await exists(`gallery/${owner}/${id}`)).toBe(true);
  });

  it("refuses uploads after the close date, deleting the original", async () => {
    await adminDb()
      .collection("config")
      .doc("live")
      .set({ photoUploadsCloseAt: "2020-01-01T00:00:00+05:30" }, { merge: true });
    try {
      const owner = freshUid("guest");
      const id = photoId();
      await upload(owner, id, await jpeg(null, { width: 200, height: 200 }, "#111111"));
      const doc = await settled(id);
      expect(doc.status).toBe("rejected");
      expect(doc.rejectedReason).toBe("closed");
      expect(await exists(`gallery/${owner}/${id}`)).toBe(false);
    } finally {
      await adminDb().collection("config").doc("live").delete();
    }
  });
});

describe("moderateGalleryPhoto", { timeout: 60_000 }, () => {
  async function readyPhoto(color: string) {
    const owner = freshUid("guest");
    const id = photoId();
    await upload(owner, id, await jpeg(null, { width: 320, height: 240 }, color));
    return { id, owner, doc: await settled(id) };
  }

  it.each(["photographer", "coordinator"])("lets a %s hide only shown photos", async (role) => {
    const uid = freshUid(role);
    const token = forgedToken(uid, { role });
    const owner = freshUid("guest");
    const id = photoId();
    const bytes = await jpeg({ make: role, taken: "2026:12:29 19:33:00" }, { width: 320, height: 240 });
    await upload(owner, id, bytes);
    expect((await settled(id)).visible).toBe(true);
    const moderate = (action: string, auth = token) =>
      callFunction("moderateGalleryPhoto", { photoId: id, action }, auth);
    for (const action of ["approve", "star", "unstar", "delete"]) {
      expect((await moderate(action)).error?.status).toBe("PERMISSION_DENIED");
    }
    for (const auth of [forgedToken(owner), forgedToken(freshUid("dj"), { role: "dj" })]) {
      expect((await moderate("hide", auth)).error?.status).toBe("PERMISSION_DENIED");
    }
    expect((await moderate("hide")).status).toBe(200);
    expect((await moderate("hide")).error?.status).toBe("FAILED_PRECONDITION");
    // Re-fire Storage finalization with the same path and bytes.
    await upload(owner, id, bytes);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await settled(id)).toMatchObject({ visible: false, moderatedBy: uid });
  });

  it("hides a photo and replaces its links, so URLs already handed out stop working", async () => {
    const { id, doc } = await readyPhoto("#0a5050");
    const res = await callFunction("moderateGalleryPhoto", { photoId: id, action: "hide" }, couple());
    expect(res.status).toBe(200);

    const after = (await adminDb().collection("galleryPhotos").doc(id).get()).data()!;
    expect(after.visible).toBe(false);
    expect(after.thumbUrl).not.toBe(doc.thumbUrl);
    expect(after.displayUrl).not.toBe(doc.displayUrl);
    expect((await fetch(after.displayUrl)).status).toBe(200);
    expect((await fetch(doc.displayUrl)).status).not.toBe(200);
  });

  it("won't approve a photo marked as a duplicate", async () => {
    const { id } = await readyPhoto("#4a2a60");
    await adminDb().collection("galleryPhotos").doc(id).update({ duplicateOf: "some-original" });
    const refused = await callFunction(
      "moderateGalleryPhoto",
      { photoId: id, action: "approve", eventId: "sangeet" },
      couple()
    );
    expect(refused.error?.status).toBe("INVALID_ARGUMENT");
    expect((await adminDb().collection("galleryPhotos").doc(id).get()).get("visible")).toBe(false);
  });

  it("stars only a shown photo", async () => {
    const { id } = await readyPhoto("#505000");
    await callFunction("moderateGalleryPhoto", { photoId: id, action: "hide" }, couple());
    const refused = await callFunction("moderateGalleryPhoto", { photoId: id, action: "star" }, couple());
    expect(refused.error?.status).toBe("INVALID_ARGUMENT");

    await callFunction(
      "moderateGalleryPhoto",
      { photoId: id, action: "approve", eventId: "sangeet" },
      couple()
    );
    const starred = await callFunction("moderateGalleryPhoto", { photoId: id, action: "star" }, couple());
    expect(starred.status).toBe(200);
    expect((await adminDb().collection("galleryPhotos").doc(id).get()).get("slideshow")).toBe(true);

    // Hiding also takes it off the projector.
    await callFunction("moderateGalleryPhoto", { photoId: id, action: "hide" }, couple());
    expect((await adminDb().collection("galleryPhotos").doc(id).get()).get("slideshow")).toBe(false);
  });

  it("approves only with an event: the camera time's, or one staff name", async () => {
    // No capture time: Uncategorized, so approval needs an event named.
    const { id } = await readyPhoto("#3a3a10");
    const bare = await callFunction("moderateGalleryPhoto", { photoId: id, action: "approve" }, couple());
    expect(bare.error?.status).toBe("INVALID_ARGUMENT");
    expect((await adminDb().collection("galleryPhotos").doc(id).get()).get("visible")).toBe(false);

    const unknown = await callFunction(
      "moderateGalleryPhoto",
      { photoId: id, action: "approve", eventId: "afterparty" },
      couple()
    );
    expect(unknown.error?.status).toBe("INVALID_ARGUMENT");

    const named = await callFunction(
      "moderateGalleryPhoto",
      { photoId: id, action: "approve", eventId: "wedding" },
      couple()
    );
    expect(named.status).toBe(200);
    const after = (await adminDb().collection("galleryPhotos").doc(id).get()).data()!;
    expect(after.visible).toBe(true);
    expect(after.eventOverride).toBe("wedding");

    // A camera time inside the Sangeet (18:30–21:30 IST on the 29th) is enough
    // on its own; one between events is not.
    const during = photoId();
    const between = photoId();
    await upload(
      freshUid("guest"),
      during,
      await jpeg({ make: "Apple", taken: "2026:12:29 20:05:00", offset: "+05:30" }, { width: 300, height: 200 }, "#2b5d3a")
    );
    await upload(
      freshUid("guest"),
      between,
      await jpeg({ make: "Apple", taken: "2026:12:29 16:30:00", offset: "+05:30" }, { width: 300, height: 200 }, "#5d2b3a")
    );
    expect((await settled(during)).visible).toBe(true);
    expect((await settled(between)).visible).toBe(false);
    // Exercise manual re-approval from a hidden state.
    const hidden = await callFunction("moderateGalleryPhoto", { photoId: during, action: "hide" }, couple());
    expect(hidden.status).toBe(200);
    const byCamera = await callFunction("moderateGalleryPhoto", { photoId: during, action: "approve" }, couple());
    expect(byCamera.status).toBe(200);
    expect((await settled(during)).visible).toBe(true);
    const notPlaced = await callFunction("moderateGalleryPhoto", { photoId: between, action: "approve" }, couple());
    expect(notPlaced.error?.status).toBe("INVALID_ARGUMENT");

    // The couple moving a ceremony moves what the camera time places.
    await adminDb()
      .collection("config")
      .doc("live")
      .set({
        events: {
          mehendi: { startsAt: "2026-12-29T15:45:00+05:30", endsAt: "2026-12-29T17:00:00+05:30" },
        },
      });
    try {
      const nowPlaced = await callFunction("moderateGalleryPhoto", { photoId: between, action: "approve" }, couple());
      expect(nowPlaced.status).toBe(200);
    } finally {
      await adminDb().collection("config").doc("live").delete();
    }
  });

  it("deletes the doc, the original and both copies", async () => {
    const { id, owner, doc } = await readyPhoto("#500050");
    const res = await callFunction("moderateGalleryPhoto", { photoId: id, action: "delete" }, couple());
    expect(res.status).toBe(200);
    expect((await adminDb().collection("galleryPhotos").doc(id).get()).exists).toBe(false);
    expect(await exists(`gallery/${owner}/${id}`)).toBe(false);
    expect(await exists(doc.displayPath)).toBe(false);
    expect(await exists(doc.thumbPath)).toBe(false);
  });

  it("rejects an unknown action and a malformed id", async () => {
    const bad = await callFunction("moderateGalleryPhoto", { photoId: "x", action: "hide" }, couple());
    expect(bad.error?.status).toBe("INVALID_ARGUMENT");
    const { id } = await readyPhoto("#005000");
    const weird = await callFunction("moderateGalleryPhoto", { photoId: id, action: "publish" }, couple());
    expect(weird.error?.status).toBe("INVALID_ARGUMENT");
  });
});

describe("getGalleryOriginal", { timeout: 60_000 }, () => {
  it("hands the couple the untouched original, EXIF and all, and refuses everyone else", async () => {
    const owner = freshUid("guest");
    const id = photoId();
    const original = await jpeg(
      { make: "Apple", model: "iPhone 15", taken: "2026:12:28 17:20:00", offset: "+05:30" },
      { width: 640, height: 480 },
      "#2a8a8c"
    );
    await upload(owner, id, original);
    await settled(id);

    const asGuest = await callFunction("getGalleryOriginal", { photoId: id }, forgedToken(owner));
    expect(asGuest.error?.status).toBe("PERMISSION_DENIED");
    const asCoordinator = await callFunction("getGalleryOriginal", { photoId: id }, coordinator());
    expect(asCoordinator.error?.status).toBe("PERMISSION_DENIED");

    const res = await callFunction<{ url: string }>("getGalleryOriginal", { photoId: id }, couple());
    expect(res.status).toBe(200);
    const bytes = Buffer.from(await (await fetch(res.result!.url)).arrayBuffer());
    expect(bytes.equals(original)).toBe(true);
  });
});

describe("updateWeddingLive — gallery settings", () => {
  afterAll(async () => {
    await adminDb().collection("config").doc("live").delete().catch(() => {});
  });

  it("refuses a coordinator", async () => {
    const res = await callFunction("updateWeddingLive", { galleryOpen: true }, coordinator());
    expect(res.error?.status).toBe("PERMISSION_DENIED");
  });

  it("lets the couple open the gallery, move the close date and set the photographer link", async () => {
    const res = await callFunction(
      "updateWeddingLive",
      {
        galleryOpen: true,
        photoUploadsCloseAt: "2027-01-20T23:59:00+05:30",
        photographerGalleryUrl: "https://photos.example.com/amruta-shubham",
      },
      couple()
    );
    expect(res.status).toBe(200);
    const live = (await adminDb().collection("config").doc("live").get()).data()!;
    expect(live.galleryOpen).toBe(true);
    expect(live.photoUploadsCloseAt).toBe("2027-01-20T23:59:00+05:30");
    expect(live.photographerGalleryUrl).toBe("https://photos.example.com/amruta-shubham");

    const cleared = await callFunction(
      "updateWeddingLive",
      { photoUploadsCloseAt: null, photographerGalleryUrl: "" },
      couple()
    );
    expect(cleared.status).toBe(200);
    const after = (await adminDb().collection("config").doc("live").get()).data()!;
    expect(after.photoUploadsCloseAt).toBeUndefined();
    expect(after.photographerGalleryUrl).toBeUndefined();
    expect(after.galleryOpen).toBe(true);
  });

  it("refuses a non-boolean switch, a loose date and a non-https link", async () => {
    for (const data of [
      { galleryOpen: "yes" },
      { photoUploadsCloseAt: "January 20" },
      { photographerGalleryUrl: "http://photos.example.com" },
      { photographerGalleryUrl: "javascript:alert(1)" },
    ]) {
      const res = await callFunction("updateWeddingLive", data, couple());
      expect(res.error?.status, JSON.stringify(data)).toBe("INVALID_ARGUMENT");
    }
  });
});

/* -------------------------------------------------------------------------
 * Face search (functions/src/faceSearch.ts). Under the emulator the face
 * index is FakeFaceIndex: one "face" per image, matched by average colour,
 * so each case uses its own colour far (> 40 units) from every other one.
 * ---------------------------------------------------------------------- */

describe("face search", { timeout: 90_000 }, () => {
  const verified = () => {
    const uid = freshUid("guest");
    return { uid, token: forgedToken(uid, { firebase: { sign_in_provider: "phone", identities: {} } }) };
  };
  const anonymous = () =>
    forgedToken(freshUid("anon"), { firebase: { sign_in_provider: "anonymous", identities: {} } });

  async function selfie(color: string): Promise<string> {
    const data = await sharp({ create: { width: 640, height: 480, channels: 3, background: color } })
      .jpeg({ quality: 90 })
      .toBuffer();
    return data.toString("base64");
  }

  async function faceSettled(id: string, timeoutMs = 25_000): Promise<FirebaseFirestore.DocumentData> {
    const ref = adminDb().collection("galleryPhotos").doc(id);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const data = (await ref.get()).data();
      const status = data?.faceStatus;
      if (status && status !== "indexing" && status !== "pending") return data!;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw new Error(`galleryPhotos/${id} was never face-indexed`);
  }

  /** An approved, face-indexed photo of one colour. */
  async function approvedPhoto(color: string, eventId = "wedding") {
    const owner = freshUid("guest");
    const id = photoId();
    await upload(owner, id, await jpeg(null, { width: 320, height: 240 }, color));
    await settled(id);
    // Same-coloured fixtures are flagged as duplicates, and a duplicate can't be approved.
    await adminDb().collection("galleryPhotos").doc(id).update({ duplicateOf: null });
    const res = await callFunction("moderateGalleryPhoto", { photoId: id, action: "approve", eventId }, couple());
    expect(res.status).toBe(200);
    return { id, owner, doc: await faceSettled(id) };
  }

  async function openSearch(extra: Record<string, unknown> = {}) {
    await adminDb()
      .collection("config")
      .doc("live")
      .set({ galleryOpen: true, faceSearchEnabled: true, hiddenEventIds: ["mehendi"], ...extra });
  }

  async function consent(token: string) {
    const res = await callFunction("acceptFaceSearchConsent", { version: "v2", adult: true }, token);
    expect(res.status).toBe(200);
  }

  type Found = { confident: { id: string }[]; possible: { id: string }[] };
  const reasonOf = (res: { error?: unknown }) =>
    (res.error as { details?: { reason?: string } } | undefined)?.details?.reason;

  beforeAll(async () => {
    // FakeFaceIndex is one shared collection; earlier runs' faces would match.
    const old = await adminDb().collection("_fakeFaceIndex").get();
    await Promise.all(old.docs.map((doc) => doc.ref.delete()));
    await openSearch();
  });

  afterAll(async () => {
    await adminDb().collection("config").doc("live").delete().catch(() => {});
  });

  it("indexes an automatically shown photo on the ready write", async () => {
    const id = photoId();
    const bytes = await jpeg({ make: "Canon", taken: "2026:12:30 11:20:00" }, { width: 320, height: 240 }, "#915723");
    await upload(freshUid("guest"), id, bytes);
    expect(await faceSettled(id)).toMatchObject({ visible: true, moderatedBy: "auto", faceStatus: "indexed" });
  });

  it("waits for approval before indexing an unplaced photo", async () => {
    const owner = freshUid("guest");
    const id = photoId();
    await upload(owner, id, await jpeg(null, { width: 320, height: 240 }, "#c81e64"));
    const waiting = await settled(id);
    expect(waiting.faceStatus).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect((await adminDb().collection("galleryFaces").doc(id).get()).exists).toBe(false);

    await callFunction("moderateGalleryPhoto", { photoId: id, action: "approve", eventId: "wedding" }, couple());
    const indexed = await faceSettled(id);
    expect(indexed.faceStatus).toBe("indexed");
    expect(indexed.faceCount).toBe(1);
    const faces = (await adminDb().collection("galleryFaces").doc(id).get()).get("faceIds");
    expect(faces).toHaveLength(1);

    // A photo with no usable face is recorded as such, not retried forever.
    const blank = await approvedPhoto("#fafafa");
    expect(blank.doc.faceStatus).toBe("no_faces");
    expect(blank.doc.faceCount).toBe(0);
  });

  it("indexes nothing while the switch is off, and catches up when it goes on", async () => {
    await openSearch({ faceSearchEnabled: false });
    const owner = freshUid("guest");
    const id = photoId();
    await upload(owner, id, await jpeg(null, { width: 320, height: 240 }, "#64c81e"));
    await settled(id);
    await callFunction("moderateGalleryPhoto", { photoId: id, action: "approve", eventId: "wedding" }, couple());
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect((await adminDb().collection("galleryPhotos").doc(id).get()).get("faceStatus")).toBeUndefined();

    await openSearch();
    expect((await faceSettled(id)).faceStatus).toBe("indexed");
  });

  it("refuses anonymous guests, a closed switch and a guest who hasn't consented", async () => {
    const image = await selfie("#c81e64");
    expect((await callFunction("findMyPhotos", { image })).error?.status).toBe("UNAUTHENTICATED");
    const anon = await callFunction("findMyPhotos", { image }, anonymous());
    expect(anon.error?.status).toBe("UNAUTHENTICATED");
    expect(reasonOf(anon)).toBe("verify_phone");
    expect((await callFunction("acceptFaceSearchConsent", { version: "v2", adult: true }, anonymous())).error?.status).toBe(
      "UNAUTHENTICATED"
    );

    const guest = verified();
    await openSearch({ faceSearchEnabled: false });
    const paused = await callFunction("findMyPhotos", { image }, guest.token);
    expect(reasonOf(paused)).toBe("paused");

    await openSearch();
    const noConsent = await callFunction("findMyPhotos", { image }, guest.token);
    expect(noConsent.error?.status).toBe("FAILED_PRECONDITION");
    expect(reasonOf(noConsent)).toBe("consent_required");

    const stale = await callFunction("acceptFaceSearchConsent", { version: "v0" }, guest.token);
    expect(stale.error?.status).toBe("INVALID_ARGUMENT");
  });

  it("won't record consent without the adult confirmation, and stores it with the current version", async () => {
    const guest = verified();
    const record = () => adminDb().collection("faceSearchConsents").doc(guest.uid).get();

    for (const body of [{ version: "v2" }, { version: "v2", adult: false }, { version: "v2", adult: "yes" }]) {
      const refused = await callFunction("acceptFaceSearchConsent", body, guest.token);
      expect(refused.error?.status).toBe("INVALID_ARGUMENT");
      expect(reasonOf(refused)).toBe("adult_required");
    }
    expect((await record()).exists).toBe(false);

    const ok = await callFunction("acceptFaceSearchConsent", { version: "v2", adult: true }, guest.token);
    expect(ok.status).toBe(200);
    const saved = await record();
    expect(saved.get("version")).toBe("v2");
    expect(saved.get("adult")).toBe(true);
  });

  it("treats a consent given under the old version (or without the adult flag) as none", async () => {
    await openSearch();
    const image = await selfie("#c81e64");

    const oldVersion = verified();
    await adminDb()
      .collection("faceSearchConsents")
      .doc(oldVersion.uid)
      .set({ version: "v1", acceptedAt: new Date() });
    const first = await callFunction("findMyPhotos", { image }, oldVersion.token);
    expect(first.error?.status).toBe("FAILED_PRECONDITION");
    expect(reasonOf(first)).toBe("consent_required");

    const noFlag = verified();
    await adminDb()
      .collection("faceSearchConsents")
      .doc(noFlag.uid)
      .set({ version: "v2", acceptedAt: new Date() });
    const second = await callFunction("findMyPhotos", { image }, noFlag.token);
    expect(second.error?.status).toBe("FAILED_PRECONDITION");
    expect(reasonOf(second)).toBe("consent_required");
  });

  it("deletes children's faces at indexing and keeps only the adult's", async () => {
    const owner = freshUid("guest");
    const id = photoId();
    await upload(owner, id, await jpeg(null, { width: 320, height: 240 }, "#3c64c8"));
    await settled(id);
    // The fake index reads its simulated ages from here; set before approval triggers indexing.
    await adminDb().collection("_fakeFaceAges").doc(id).set({ ages: [30, 7] });
    await adminDb().collection("galleryPhotos").doc(id).update({ duplicateOf: null });
    const res = await callFunction("moderateGalleryPhoto", { photoId: id, action: "approve", eventId: "wedding" }, couple());
    expect(res.status).toBe(200);

    const doc = await faceSettled(id);
    expect(doc.faceStatus).toBe("indexed");
    expect(doc.faceCount).toBe(1);
    expect(doc.faceMinorsSkipped).toBe(1);
    const recorded = (await adminDb().collection("galleryFaces").doc(id).get()).get("faceIds");
    expect(recorded).toHaveLength(1);
    const inCollection = await adminDb().collection("_fakeFaceIndex").where("photoId", "==", id).get();
    expect(inCollection.docs.map((d) => d.id)).toEqual(recorded);

    // A photo of only children leaves nothing searchable.
    const kids = freshUid("guest");
    const kidsId = photoId();
    await upload(kids, kidsId, await jpeg(null, { width: 320, height: 240 }, "#c8643c"));
    await settled(kidsId);
    await adminDb().collection("_fakeFaceAges").doc(kidsId).set({ ages: [6, 11] });
    await adminDb().collection("galleryPhotos").doc(kidsId).update({ duplicateOf: null });
    await callFunction("moderateGalleryPhoto", { photoId: kidsId, action: "approve", eventId: "wedding" }, couple());
    const kidsDoc = await faceSettled(kidsId);
    expect(kidsDoc.faceStatus).toBe("no_faces");
    expect(kidsDoc.faceCount).toBe(0);
    expect(kidsDoc.faceMinorsSkipped).toBe(2);
    expect((await adminDb().collection("_fakeFaceIndex").where("photoId", "==", kidsId).get()).size).toBe(0);
  });

  it("finds approved photos in two confidence tiers, and nothing hidden", async () => {
    const shown = await approvedPhoto("#1ec8b4");
    const hidden = await approvedPhoto("#1ec8b4");
    await callFunction("moderateGalleryPhoto", { photoId: hidden.id, action: "hide" }, couple());
    const atHiddenEvent = await approvedPhoto("#1ec8b4", "mehendi");

    const guest = verified();
    await openSearch();
    await consent(guest.token);

    const exact = await callFunction<Found>("findMyPhotos", { image: await selfie("#1ec8b4") }, guest.token);
    expect(exact.status).toBe(200);
    const confident = exact.result!.confident.map((photo) => photo.id);
    expect(confident).toContain(shown.id);
    expect(confident).not.toContain(hidden.id);
    expect(confident).not.toContain(atHiddenEvent.id);
    expect(exact.result!.possible.map((photo) => photo.id)).not.toContain(shown.id);
    // Never anything that identifies a face or a score.
    expect(Object.keys(exact.result!.confident[0]).sort()).toEqual(
      ["capturedAt", "credit", "displayUrl", "eventId", "height", "id", "thumbUrl", "width"].sort()
    );

    // ~30 units off: below the confident threshold, above the floor.
    const near = await callFunction<Found>("findMyPhotos", { image: await selfie("#1ec8d2") }, guest.token);
    expect(near.result!.confident.map((photo) => photo.id)).not.toContain(shown.id);
    expect(near.result!.possible.map((photo) => photo.id)).toContain(shown.id);

    // A blank selfie: "no face", and it doesn't use up a search.
    const before = (await adminDb().collection("faceSearchQuota").doc(guest.uid).get()).get("searches");
    const blank = await callFunction("findMyPhotos", { image: await selfie("#ffffff") }, guest.token);
    expect(blank.error?.status).toBe("INVALID_ARGUMENT");
    expect(reasonOf(blank)).toBe("no_face");
    expect((await adminDb().collection("faceSearchQuota").doc(guest.uid).get()).get("searches")).toBe(before);

    // The log carries counts only.
    const logs = await adminDb().collection("faceSearchLog").where("uid", "==", guest.uid).get();
    expect(logs.size).toBe(2);
    expect(Object.keys(logs.docs[0].data()).sort()).toEqual(["createdAt", "matches", "threshold", "uid"]);
  });

  it("stops a guest at the hourly limit", async () => {
    const guest = verified();
    await openSearch();
    await consent(guest.token);
    await adminDb()
      .collection("faceSearchQuota")
      .doc(guest.uid)
      .set({ windowStart: new Date(), searches: 10, attempts: 10 });
    const limited = await callFunction("findMyPhotos", { image: await selfie("#1ec8b4") }, guest.token);
    expect(limited.error?.status).toBe("RESOURCE_EXHAUSTED");

    // An hour on, the window starts again.
    await adminDb()
      .collection("faceSearchQuota")
      .doc(guest.uid)
      .set({ windowStart: new Date(Date.now() - 61 * 60 * 1000), searches: 10, attempts: 10 });
    await openSearch();
    const again = await callFunction("findMyPhotos", { image: await selfie("#1ec8b4") }, guest.token);
    expect(again.status).toBe(200);
  });

  it("lets a verified guest hide a photo of themselves, rotating its links", async () => {
    const { id, doc } = await approvedPhoto("#7832c8");
    const anon = await callFunction("hidePhotoOfMe", { photoId: id }, anonymous());
    expect(anon.error?.status).toBe("UNAUTHENTICATED");

    const guest = verified();
    const res = await callFunction("hidePhotoOfMe", { photoId: id }, guest.token);
    expect(res.status).toBe(200);
    const after = (await adminDb().collection("galleryPhotos").doc(id).get()).data()!;
    expect(after.visible).toBe(false);
    expect(after.hiddenByGuest).toBe(guest.uid);
    expect(after.displayUrl).not.toBe(doc.displayUrl);
    expect((await fetch(doc.displayUrl)).status).not.toBe(200);
  });

  it("deletes a photo's faces with the photo, and lets the couple re-index", async () => {
    const { id } = await approvedPhoto("#c8a01e");
    const [faceId] = (await adminDb().collection("galleryFaces").doc(id).get()).get("faceIds") as string[];

    expect((await callFunction("reindexGalleryFaces", { photoId: id }, coordinator())).error?.status).toBe(
      "PERMISSION_DENIED"
    );
    expect((await callFunction("reindexGalleryFaces", { photoId: id }, couple())).status).toBe(200);
    const redone = await faceSettled(id);
    expect(redone.faceStatus).toBe("indexed");
    const [newFaceId] = (await adminDb().collection("galleryFaces").doc(id).get()).get("faceIds") as string[];
    expect(newFaceId).not.toBe(faceId);
    expect((await adminDb().collection("_fakeFaceIndex").doc(faceId).get()).exists).toBe(false);

    await callFunction("moderateGalleryPhoto", { photoId: id, action: "delete" }, couple());
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && (await adminDb().collection("galleryFaces").doc(id).get()).exists) {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    expect((await adminDb().collection("galleryFaces").doc(id).get()).exists).toBe(false);
    expect((await adminDb().collection("_fakeFaceIndex").doc(newFaceId).get()).exists).toBe(false);
  });

  /* ---- children's faces that outlive a failed DeleteFaces ------------- */

  /** Waits for a photo document to satisfy a condition (faceSettled would
   * return at once for a photo already sitting in "failed"). */
  async function photoUntil(
    id: string,
    done: (data: FirebaseFirestore.DocumentData) => boolean,
    timeoutMs = 25_000
  ): Promise<FirebaseFirestore.DocumentData> {
    const ref = adminDb().collection("galleryPhotos").doc(id);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const data = (await ref.get()).data();
      if (data && done(data)) return data;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw new Error(`galleryPhotos/${id} never reached the expected state`);
  }

  /** Approves a fresh photo of one colour with simulated ages and a fault on DeleteFaces. */
  async function approveWithFault(
    color: string,
    ages: number[],
    fault: { failDeletes: number; mode: "throw" | "partial" }
  ) {
    const owner = freshUid("guest");
    const id = photoId();
    await upload(owner, id, await jpeg(null, { width: 320, height: 240 }, color));
    await settled(id);
    await adminDb().collection("_fakeFaceAges").doc(id).set({ ages });
    await adminDb().collection("_fakeFaceFaults").doc(id).set(fault);
    await adminDb().collection("galleryPhotos").doc(id).update({ duplicateOf: null });
    const res = await callFunction("moderateGalleryPhoto", { photoId: id, action: "approve", eventId: "wedding" }, couple());
    expect(res.status).toBe(200);
    return { id, doc: await faceSettled(id) };
  }

  async function searchFor(color: string): Promise<string[]> {
    const guest = verified();
    await openSearch();
    await consent(guest.token);
    const res = await callFunction<Found>("findMyPhotos", { image: await selfie(color) }, guest.token);
    expect(res.status).toBe(200);
    return [...res.result!.confident, ...res.result!.possible].map((photo) => photo.id);
  }

  const faceDocsOf = async (id: string) =>
    (await adminDb().collection("_fakeFaceIndex").where("photoId", "==", id).get()).docs.map((d) => d.id).sort();

  it("when DeleteFaces fails outright: errors the photo, queues every face id, never returns it, and clears it on the next attempt", async () => {
    const { id, doc } = await approveWithFault("#c81eb4", [30, 7], { failDeletes: 1, mode: "throw" });
    expect(doc.faceStatus).toBe("failed");
    expect(doc.faceIndexVersion).toBeUndefined();

    // The adult and the child both sit in the collection, and the queue names both.
    const stuck = await faceDocsOf(id);
    expect(stuck).toHaveLength(2);
    const queued = await adminDb().collection("faceDeletionQueue").doc(id).get();
    expect(queued.exists).toBe(true);
    expect(Object.keys(queued.data()!).sort()).toEqual(["createdAt", "faceIds"]);
    expect([...(queued.get("faceIds") as string[])].sort()).toEqual(stuck);
    // Nothing was recorded as searchable.
    expect((await adminDb().collection("galleryFaces").doc(id).get()).exists).toBe(false);

    // In between, a selfie search returns nothing for it — the child's face matches, the record doesn't.
    expect(await searchFor("#c81eb4")).not.toContain(id);

    // The next attempt drains the queue, then indexes cleanly.
    expect((await callFunction("reindexGalleryFaces", { photoId: id }, couple())).status).toBe(200);
    const redone = await photoUntil(id, (d) => d.faceStatus === "indexed");
    expect(redone.faceIndexVersion).toBe(2);
    expect(redone.faceMinorsSkipped).toBe(1);
    expect((await adminDb().collection("faceDeletionQueue").doc(id).get()).exists).toBe(false);
    const remaining = await faceDocsOf(id);
    expect(remaining).toHaveLength(1);
    for (const old of stuck) expect(remaining).not.toContain(old);
    expect((await adminDb().collection("galleryFaces").doc(id).get()).get("faceIds")).toEqual(remaining);
    expect(await searchFor("#c81eb4")).toContain(id);
  });

  it("when DeleteFaces only partly succeeds: keeps what is still stuck in the queue, and finishes it later", async () => {
    const { id, doc } = await approveWithFault("#1e1ec8", [30, 7, 6, 5], { failDeletes: 1, mode: "partial" });
    expect(doc.faceStatus).toBe("failed");

    // One of the three children went; two children and the adult are left.
    const stuck = await faceDocsOf(id);
    expect(stuck).toHaveLength(3);
    const queued = await adminDb().collection("faceDeletionQueue").doc(id).get();
    expect([...(queued.get("faceIds") as string[])].sort()).toEqual(stuck);
    expect(await searchFor("#1e1ec8")).not.toContain(id);

    expect((await callFunction("reindexGalleryFaces", { photoId: id }, couple())).status).toBe(200);
    await photoUntil(id, (d) => d.faceStatus === "indexed");
    expect((await adminDb().collection("faceDeletionQueue").doc(id).get()).exists).toBe(false);
    const remaining = await faceDocsOf(id);
    expect(remaining).toHaveLength(1);
    for (const old of stuck) expect(remaining).not.toContain(old);
    expect(await searchFor("#1e1ec8")).toContain(id);
  });

  it("ignores a matched face that was never recorded for that photo", async () => {
    const { id } = await approvedPhoto("#1ec864");
    expect(await searchFor("#1ec864")).toContain(id);

    const ref = adminDb().collection("galleryFaces").doc(id);
    const recorded = (await ref.get()).get("faceIds") as string[];
    // The collection still holds the face and it still matches, but it isn't this photo's recorded face.
    await ref.update({ faceIds: ["not-a-face-we-indexed"] });
    expect(await searchFor("#1ec864")).not.toContain(id);
    await ref.delete();
    expect(await searchFor("#1ec864")).not.toContain(id);

    await ref.set({ faceIds: recorded, indexedAt: new Date() });
    expect(await searchFor("#1ec864")).toContain(id);
  });

  it("skips a photo that was not indexed by the current version", async () => {
    const { id } = await approvedPhoto("#c81e1e");
    const ref = adminDb().collection("galleryPhotos").doc(id);
    expect((await ref.get()).get("faceIndexVersion")).toBe(2);
    expect(await searchFor("#c81e1e")).toContain(id);

    await ref.update({ faceIndexVersion: 1 });
    expect(await searchFor("#c81e1e")).not.toContain(id);
    await ref.update({ faceIndexVersion: FieldValue.delete() });
    expect(await searchFor("#c81e1e")).not.toContain(id);

    await ref.update({ faceIndexVersion: 2 });
    expect(await searchFor("#c81e1e")).toContain(id);
  });

  it("backfill re-indexes a photo indexed by an older version, replacing its faces", async () => {
    const { id } = await approvedPhoto("#1e5050");
    const ref = adminDb().collection("galleryPhotos").doc(id);
    const [oldFace] = (await adminDb().collection("galleryFaces").doc(id).get()).get("faceIds") as string[];
    await ref.update({ faceIndexVersion: 1 });

    // Backfill runs when the switch goes on; flip it off and on.
    await openSearch({ faceSearchEnabled: false });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await openSearch();
    const redone = await photoUntil(id, (d) => d.faceStatus === "indexed" && d.faceIndexVersion === 2);
    expect(redone.faceCount).toBe(1);
    const [newFace] = (await adminDb().collection("galleryFaces").doc(id).get()).get("faceIds") as string[];
    expect(newFace).not.toBe(oldFace);
    expect((await adminDb().collection("_fakeFaceIndex").doc(oldFace).get()).exists).toBe(false);
    expect(await searchFor("#1e5050")).toContain(id);
  });

  it("picks up photos a bad AWS key left failed, once a photo indexes again", async () => {
    // What staging looked like after its first key was wrong: approved photos
    // stuck at "failed", and still stuck after the key was replaced.
    const stranded = await approvedPhoto("#32961e");
    const badImage = await approvedPhoto("#96321e");
    const photos = adminDb().collection("galleryPhotos");
    await photos.doc(stranded.id).update({
      faceStatus: "failed",
      faceError: "UnrecognizedClientException",
      faceAttempts: 5,
      faceIndexVersion: FieldValue.delete(),
    });
    await photos.doc(badImage.id).update({ faceStatus: "failed", faceError: "InvalidImageFormatException" });

    await approvedPhoto("#1e3296");

    const recovered = await photoUntil(stranded.id, (d) => d.faceStatus === "indexed");
    expect(recovered.faceError).toBeUndefined();
    expect(await searchFor("#32961e")).toContain(stranded.id);
    // A photo that failed on its own account waits for staff, as before.
    expect((await photos.doc(badImage.id).get()).get("faceStatus")).toBe("failed");
  });
});

/* -------------------------------------------------------------------------
 * "by <name>" (functions/src/galleryCredits.ts) and how long the photos are
 * kept (config/live.galleryKeepUntil).
 * ---------------------------------------------------------------------- */

describe("photo credits", { timeout: 60_000 }, () => {
  const photoDoc = async (id: string) =>
    (await adminDb().collection("galleryPhotos").doc(id).get()).data()!;
  const creditDoc = (uid: string) => adminDb().collection("galleryCredits").doc(uid).get();
  const share = async (owner: string, color: string) => {
    const id = photoId();
    await upload(owner, id, await jpeg(null, { width: 320, height: 240 }, color));
    return { id, doc: await settled(id) };
  };

  it("needs a signed-in guest and a short name", async () => {
    expect((await callFunction("setGalleryCredit", { name: "Asha" })).error?.status).toBe(
      "UNAUTHENTICATED"
    );
    const token = forgedToken(freshUid("guest"));
    for (const data of [{}, { name: 7 }, { name: "x".repeat(41) }, { name: "​​" }]) {
      const res = await callFunction("setGalleryCredit", data, token);
      expect(res.error?.status, JSON.stringify(data)).toBe("INVALID_ARGUMENT");
    }
  });

  it("cleans the name, rewrites photos already shared, stamps new ones, and clears", async () => {
    const owner = freshUid("guest");
    const token = forgedToken(owner);
    const first = await share(owner, "#102030");
    expect(first.doc.credit ?? null).toBeNull();

    const res = await callFunction<{ name: string | null; photos: number }>(
      "setGalleryCredit",
      { name: "  Asha‮ \n  Rao  " },
      token
    );
    expect(res.result).toEqual({ name: "Asha Rao", photos: 1 });
    expect((await creditDoc(owner)).get("name")).toBe("Asha Rao");
    expect((await photoDoc(first.id)).credit).toBe("Asha Rao");

    const second = await share(owner, "#304050");
    expect(second.doc.credit).toBe("Asha Rao");

    const cleared = await callFunction("setGalleryCredit", { name: "   " }, token);
    expect(cleared.result).toEqual({ name: null, photos: 2 });
    expect((await creditDoc(owner)).exists).toBe(false);
    expect((await photoDoc(first.id)).credit).toBeUndefined();
    expect((await photoDoc(second.id)).credit).toBeUndefined();
  });

  it("renames only the caller's own photos", async () => {
    const [mine, theirs] = [freshUid("guest"), freshUid("guest")];
    await callFunction("setGalleryCredit", { name: "Theirs" }, forgedToken(theirs));
    const other = await share(theirs, "#506070");
    await callFunction("setGalleryCredit", { name: "Mine" }, forgedToken(mine));
    expect((await photoDoc(other.id)).credit).toBe("Theirs");
  });
});

describe("how long the gallery is kept", () => {
  const liveRef = () => adminDb().collection("config").doc("live");
  const admin = () => forgedToken(freshUid("admin"), { role: "admin" });

  afterAll(async () => {
    await liveRef().delete().catch(() => {});
  });

  it("only an admin moves the date, and only to a real one", async () => {
    const data = { galleryKeepUntil: "2027-06-30" };
    expect((await callFunction("updateWeddingLive", data, couple())).error?.status).toBe(
      "PERMISSION_DENIED"
    );
    for (const bad of ["30 June 2027", "2027-13-01", 2027]) {
      const res = await callFunction("updateWeddingLive", { galleryKeepUntil: bad }, admin());
      expect(res.error?.status, String(bad)).toBe("INVALID_ARGUMENT");
    }

    expect((await callFunction("updateWeddingLive", data, admin())).error).toBeUndefined();
    expect((await liveRef().get()).get("galleryKeepUntil")).toBe("2027-06-30");
    const origin = `http://127.0.0.1:${process.env.FUNCTIONS_EMULATOR_PORT ?? 5001}`;
    const body = await (await fetch(`${origin}/${PROJECT_ID}/asia-south1/getWeddingLive`)).json();
    expect(body.galleryKeepUntil).toBe("2027-06-30");

    await callFunction("updateWeddingLive", { galleryKeepUntil: null }, admin());
    expect((await liveRef().get()).get("galleryKeepUntil")).toBeUndefined();
  });

  it("closes photo search and downloads to guests once the date has passed", async () => {
    await liveRef().set({
      galleryOpen: true,
      faceSearchEnabled: true,
      downloadsEnabled: true,
      originalDownloads: true,
      galleryKeepUntil: "2020-01-01",
    });
    const guest = forgedToken(freshUid("guest"), {
      firebase: { sign_in_provider: "phone", identities: {} },
    });
    const search = await callFunction("findMyPhotos", { image: "aGVsbG8=" }, guest);
    expect(search.error?.status).toBe("FAILED_PRECONDITION");
    expect((search.error as { details?: { reason?: string } }).details?.reason).toBe("paused");

    const id = photoId();
    await adminDb().collection("galleryPhotos").doc(id).set({
      ownerUid: freshUid("other"),
      status: "ready",
      visible: true,
      originalPath: `test-originals/${id}`,
    });
    const download = await callFunction(
      "getGalleryDownload",
      { photoId: id },
      forgedToken(freshUid("guest"))
    );
    expect(download.error?.status).toBe("NOT_FOUND");
    await adminDb().collection("galleryPhotos").doc(id).delete();
  });
});
