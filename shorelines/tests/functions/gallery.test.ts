import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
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
 * Face search, opt-in (functions/src/faceSearch.ts, consent v3). Under the
 * emulator the face index is FakeFaceIndex: a "face" is an image's average
 * colour, `_fakeFaceAges/{photoId or uid}` says how many faces (side by side)
 * and how old, and `_fakeFaceCalls` logs every comparison. Each case uses its
 * own colour, far (> 40 units) from every other case's, because every
 * enrolled guest stays in the shared collection for the rest of the file.
 * ---------------------------------------------------------------------- */

type FaceSearchLib = typeof import("../../functions/src/faceSearch");
const faceLib = () => functionsRequire("./lib/faceSearch.js") as FaceSearchLib;

describe("face search", { timeout: 180_000 }, () => {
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

  /** Waits for a photo document to satisfy a condition. */
  async function photoUntil(
    id: string,
    done: (data: FirebaseFirestore.DocumentData) => boolean,
    timeoutMs = 60_000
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

  const checked = (d: FirebaseFirestore.DocumentData) =>
    d.faceStatus !== undefined && d.faceStatus !== "pending" && d.faceStatus !== "scanning";
  const faceSettled = (id: string) => photoUntil(id, checked);

  /** An approved, face-checked photo of one colour; `ages` says who is in it. */
  async function approvedPhoto(color: string, opts: { eventId?: string; ages?: number[] } = {}) {
    const owner = freshUid("guest");
    const id = photoId();
    await upload(owner, id, await jpeg(null, { width: 320, height: 240 }, color));
    await settled(id);
    if (opts.ages) await adminDb().collection("_fakeFaceAges").doc(id).set({ ages: opts.ages });
    // Same-coloured fixtures are flagged as duplicates, and a duplicate can't be approved.
    await adminDb().collection("galleryPhotos").doc(id).update({ duplicateOf: null });
    const res = await callFunction(
      "moderateGalleryPhoto",
      { photoId: id, action: "approve", eventId: opts.eventId ?? "wedding" },
      couple()
    );
    expect(res.status).toBe(200);
    return { id, owner, doc: await faceSettled(id) };
  }

  async function openSearch(extra: Record<string, unknown> = {}) {
    await adminDb()
      .collection("config")
      .doc("live")
      .set({ galleryOpen: true, faceSearchEnabled: true, hiddenEventIds: ["mehendi"], ...extra });
  }

  async function optIn(token: string) {
    const res = await callFunction("acceptFaceSearchConsent", { version: "v3", adult: true }, token);
    expect(res.status).toBe(200);
  }

  /** Opts a fresh verified adult in and stores their face from a selfie of `color`. */
  async function enrolledGuest(color: string) {
    const guest = verified();
    await optIn(guest.token);
    const res = await callFunction("enrolFace", { image: await selfie(color) }, guest.token);
    expect(res.status, JSON.stringify(res.error)).toBe(200);
    return guest;
  }

  type Mine = {
    enrolled: boolean;
    checking: boolean;
    confident: { id: string }[];
    possible: { id: string }[];
  };
  async function myPhotos(token: string) {
    const res = await callFunction<Mine>("getMyFacePhotos", {}, token);
    expect(res.status, JSON.stringify(res.error)).toBe(200);
    return {
      ...res.result!,
      confidentIds: res.result!.confident.map((p) => p.id),
      possibleIds: res.result!.possible.map((p) => p.id),
    };
  }

  const reasonOf = (res: { error?: unknown }) =>
    (res.error as { details?: { reason?: string } } | undefined)?.details?.reason;
  const consentOf = (uid: string) => adminDb().collection("faceSearchConsents").doc(uid).get();
  const facesOf = async (uid: string) =>
    (await adminDb().collection("_fakeFaceIndex").where("uid", "==", uid).get()).docs.map((d) => d.id);
  const matchesFor = async (field: "uid" | "photoId", value: string) =>
    (await adminDb().collection("faceMatches").where(field, "==", value).get()).docs.map((d) => d.data());
  const comparisonsOf = async (photoId: string) =>
    (await adminDb().collection("_fakeFaceCalls").where("key", "==", photoId).get()).size;
  const scanState = () => adminDb().collection("faceSearchState").doc("scan");

  beforeAll(async () => {
    // The fake collection and its bookkeeping are shared; earlier runs' faces would match.
    for (const name of ["_fakeFaceIndex", "_fakeFaceCalls", "faceSearchConsents", "faceMatches", "faceSearchState"]) {
      await adminDb().recursiveDelete(adminDb().collection(name));
    }
    await openSearch();
  });

  afterAll(async () => {
    await adminDb().collection("config").doc("live").delete().catch(() => {});
  });

  /* ---- checking gallery photos ---------------------------------------- */

  it("checks an automatically shown photo on the ready write, and keeps nothing for a face that matches no one", async () => {
    const before = (await adminDb().collection("_fakeFaceIndex").get()).size;
    const id = photoId();
    const bytes = await jpeg({ make: "Canon", taken: "2026:12:30 11:20:00" }, { width: 320, height: 240 }, "#915723");
    await upload(freshUid("guest"), id, bytes);
    const doc = await faceSettled(id);
    expect(doc).toMatchObject({
      visible: true,
      moderatedBy: "auto",
      faceStatus: "scanned",
      faceCount: 1,
      faceMinorsSkipped: 0,
      faceScanVersion: 3,
      faceBoxesVersion: 3,
    });
    expect(doc.faceBoxes).toHaveLength(1);
    // Nobody opted in looks like this: no match, and no face stored for it.
    expect(await matchesFor("photoId", id)).toEqual([]);
    expect((await adminDb().collection("_fakeFaceIndex").get()).size).toBe(before);
  });

  it("waits for approval before checking an unplaced photo, and records a faceless one as such", async () => {
    const owner = freshUid("guest");
    const id = photoId();
    await upload(owner, id, await jpeg(null, { width: 320, height: 240 }, "#c81e64"));
    const waiting = await settled(id);
    expect(waiting.faceStatus).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect((await adminDb().collection("galleryPhotos").doc(id).get()).get("faceStatus")).toBeUndefined();

    await callFunction("moderateGalleryPhoto", { photoId: id, action: "approve", eventId: "wedding" }, couple());
    expect(await faceSettled(id)).toMatchObject({ faceStatus: "scanned", faceCount: 1 });

    // A photo with no usable face is recorded as such, not retried forever.
    const blank = await approvedPhoto("#fafafa");
    expect(blank.doc).toMatchObject({ faceStatus: "no_faces", faceCount: 0 });
  });

  it("checks nothing while the switch is off, and catches up when it goes on", async () => {
    await openSearch({ faceSearchEnabled: false });
    const id = photoId();
    await upload(freshUid("guest"), id, await jpeg(null, { width: 320, height: 240 }, "#64c81e"));
    await settled(id);
    await callFunction("moderateGalleryPhoto", { photoId: id, action: "approve", eventId: "wedding" }, couple());
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect((await adminDb().collection("galleryPhotos").doc(id).get()).get("faceStatus")).toBeUndefined();

    await openSearch();
    expect((await faceSettled(id)).faceStatus).toBe("scanned");
  });

  /* ---- opting in, and the selfie --------------------------------------- */

  it("opts in only an adult with a session, to the current notice, and stores no face by itself", async () => {
    expect(
      (await callFunction("acceptFaceSearchConsent", { version: "v3", adult: true })).error?.status
    ).toBe("UNAUTHENTICATED");
    // Any session will do since 29 Dec 2026, anonymous included.
    const anon = await callFunction("acceptFaceSearchConsent", { version: "v3", adult: true }, anonymous());
    expect(anon.status).toBe(200);

    const guest = verified();
    // v2's notice described a different arrangement; agreeing to it is no answer to this one.
    const stale = await callFunction("acceptFaceSearchConsent", { version: "v2", adult: true }, guest.token);
    expect(stale.error?.status).toBe("INVALID_ARGUMENT");
    for (const body of [{ version: "v3" }, { version: "v3", adult: false }, { version: "v3", adult: "yes" }]) {
      const refused = await callFunction("acceptFaceSearchConsent", body, guest.token);
      expect(refused.error?.status).toBe("INVALID_ARGUMENT");
      expect(reasonOf(refused)).toBe("adult_required");
    }
    expect((await consentOf(guest.uid)).exists).toBe(false);

    await optIn(guest.token);
    const saved = await consentOf(guest.uid);
    expect(saved.get("version")).toBe("v3");
    expect(saved.get("adult")).toBe(true);
    expect(saved.get("faceId")).toBeUndefined();
    expect(await facesOf(guest.uid)).toEqual([]);
    // Opted in but no selfie yet: nothing to show, nothing being checked.
    expect(await myPhotos(guest.token)).toMatchObject({ enrolled: false, checking: false, confident: [], possible: [] });
  });

  it("refuses a selfie when signed out, while paused, or before opting in to this notice", async () => {
    const image = await selfie("#b4b41e");
    expect((await callFunction("enrolFace", { image })).error?.status).toBe("UNAUTHENTICATED");
    // An anonymous session that hasn't opted in is refused for that, not for being anonymous.
    const anon = await callFunction("enrolFace", { image }, anonymous());
    expect(reasonOf(anon)).not.toBe("verify_phone");

    const guest = verified();
    await openSearch({ faceSearchEnabled: false });
    expect(reasonOf(await callFunction("enrolFace", { image }, guest.token))).toBe("paused");
    expect(reasonOf(await callFunction("getMyFacePhotos", {}, guest.token))).toBe("paused");

    await openSearch();
    const none = await callFunction("enrolFace", { image }, guest.token);
    expect(none.error?.status).toBe("FAILED_PRECONDITION");
    expect(reasonOf(none)).toBe("consent_required");
    expect(reasonOf(await callFunction("getMyFacePhotos", {}, guest.token))).toBe("consent_required");

    // A record from v2's notice (or one without the adult confirmation) counts as none.
    for (const record of [{ version: "v2", adult: true }, { version: "v3" }]) {
      await adminDb().collection("faceSearchConsents").doc(guest.uid).set(record);
      expect(reasonOf(await callFunction("enrolFace", { image }, guest.token))).toBe("consent_required");
    }
    await adminDb().collection("faceSearchConsents").doc(guest.uid).delete();
    expect(await facesOf(guest.uid)).toEqual([]);
  });

  it("stores one face for an adult's selfie, refuses a child's or a faceless one, and replaces it on a retake", async () => {
    const guest = verified();
    await optIn(guest.token);

    const blank = await callFunction("enrolFace", { image: await selfie("#ffffff") }, guest.token);
    expect(blank.error?.status).toBe("INVALID_ARGUMENT");
    expect(reasonOf(blank)).toBe("no_face");

    // Children's faces are left out: a selfie that looks under 18 is refused and its face deleted.
    await adminDb().collection("_fakeFaceAges").doc(guest.uid).set({ ages: [14] });
    const child = await callFunction("enrolFace", { image: await selfie("#b4b41e") }, guest.token);
    expect(child.error?.status).toBe("FAILED_PRECONDITION");
    expect(reasonOf(child)).toBe("minor_face");
    expect(await facesOf(guest.uid)).toEqual([]);
    expect((await consentOf(guest.uid)).get("faceId")).toBeUndefined();

    await adminDb().collection("_fakeFaceAges").doc(guest.uid).delete();
    const ok = await callFunction("enrolFace", { image: await selfie("#b4b41e") }, guest.token);
    expect(ok.status).toBe(200);
    const first = await consentOf(guest.uid);
    expect(first.get("enrolled")).toBe(true);
    expect(first.get("enrollingAt")).toBeUndefined();
    expect(await facesOf(guest.uid)).toEqual([first.get("faceId")]);
    expect((await scanState().get()).get("lastEnrolledAt")).toBeTruthy();

    // A retake replaces the face: still exactly one, and the old one is gone.
    expect((await callFunction("enrolFace", { image: await selfie("#1e1e64") }, guest.token)).status).toBe(200);
    const second = await consentOf(guest.uid);
    expect(second.get("faceId")).not.toBe(first.get("faceId"));
    expect(await facesOf(guest.uid)).toEqual([second.get("faceId")]);
  });

  it("stops a guest at the hourly limit of selfie attempts", async () => {
    const guest = verified();
    await optIn(guest.token);
    const quota = adminDb().collection("faceSearchQuota").doc(guest.uid);
    await quota.set({ windowStart: new Date(), attempts: 15 });
    const limited = await callFunction("enrolFace", { image: await selfie("#1e1e64") }, guest.token);
    expect(limited.error?.status).toBe("RESOURCE_EXHAUSTED");
    expect(reasonOf(limited)).toBe("rate_limited");

    // An hour on, the window starts again.
    await quota.set({ windowStart: new Date(Date.now() - 61 * 60 * 1000), attempts: 15 });
    expect((await callFunction("enrolFace", { image: await selfie("#ffffff") }, guest.token)).error?.status).toBe(
      "INVALID_ARGUMENT"
    );
  });

  /* ---- finding an opted-in guest's photos ------------------------------ */

  it("finds an opted-in guest's photos in two tiers, and nothing hidden or under a hidden event", async () => {
    const guest = await enrolledGuest("#1ec8b4");
    const stranger = await enrolledGuest("#c8321e");

    const shown = await approvedPhoto("#1ec8b4");
    const hidden = await approvedPhoto("#1ec8b4");
    await callFunction("moderateGalleryPhoto", { photoId: hidden.id, action: "hide" }, couple());
    const atHiddenEvent = await approvedPhoto("#1ec8b4", { eventId: "mehendi" });
    // ~30 units off: below the confident threshold, above the floor.
    const near = await approvedPhoto("#1ec8d2");

    const mine = await myPhotos(guest.token);
    expect(mine.enrolled).toBe(true);
    expect(mine.confidentIds).toContain(shown.id);
    expect(mine.confidentIds).not.toContain(hidden.id);
    expect(mine.confidentIds).not.toContain(atHiddenEvent.id);
    expect(mine.possibleIds).toContain(near.id);
    expect(mine.possibleIds).not.toContain(shown.id);
    // Never anything that identifies a face or a score.
    expect(Object.keys(mine.confident[0]).sort()).toEqual(
      ["capturedAt", "credit", "displayUrl", "eventId", "height", "id", "thumbUrl", "width"].sort()
    );

    // Someone else opted in sees none of them.
    const theirs = await myPhotos(stranger.token);
    for (const id of [shown.id, near.id]) {
      expect([...theirs.confidentIds, ...theirs.possibleIds]).not.toContain(id);
    }

    // A match is a guest, a photo and a score — nothing about the face.
    const [match] = await matchesFor("photoId", shown.id);
    expect(Object.keys(match).sort()).toEqual(["matchedAt", "photoId", "similarity", "uid"]);
    expect(match.uid).toBe(guest.uid);

    // The log carries counts only.
    const logs = await adminDb().collection("faceSearchLog").where("uid", "==", guest.uid).get();
    expect(logs.size).toBe(1);
    expect(Object.keys(logs.docs[0].data()).sort()).toEqual(["createdAt", "matches", "threshold", "uid"]);
  });

  it("leaves children's faces out: never compared, never matched, and the adult beside them still found", async () => {
    const parent = await enrolledGuest("#3c64c8");

    const family = await approvedPhoto("#3c64c8", { ages: [34, 7] });
    expect(family.doc).toMatchObject({ faceStatus: "scanned", faceCount: 1, faceMinorsSkipped: 1 });
    expect(family.doc.faceBoxes).toHaveLength(1);
    // Two faces in the photo, one comparison: the adult's.
    expect(await comparisonsOf(family.id)).toBe(1);
    expect((await myPhotos(parent.token)).confidentIds).toContain(family.id);

    const kids = await approvedPhoto("#3c64c8", { ages: [6, 11] });
    expect(kids.doc).toMatchObject({ faceStatus: "no_faces", faceCount: 0, faceMinorsSkipped: 2 });
    expect(await comparisonsOf(kids.id)).toBe(0);
    expect(await matchesFor("photoId", kids.id)).toEqual([]);
    expect((await myPhotos(parent.token)).confidentIds).not.toContain(kids.id);
  });

  it("records a match only for the face a guest's consent names", async () => {
    const guest = await enrolledGuest("#1e6496");
    const faceId = (await consentOf(guest.uid)).get("faceId");
    await adminDb().collection("faceSearchConsents").doc(guest.uid).update({ faceId: "not-their-face" });

    const photo = await approvedPhoto("#1e6496");
    expect(await comparisonsOf(photo.id)).toBe(1);
    expect(await matchesFor("photoId", photo.id)).toEqual([]);

    await adminDb().collection("faceSearchConsents").doc(guest.uid).update({ faceId });
    expect((await callFunction("rescanGalleryFaces", { photoId: photo.id }, couple())).status).toBe(200);
    await photoUntil(photo.id, (d) => d.faceStatus === "scanned" && d.faceBoxesVersion === 3);
    expect((await myPhotos(guest.token)).confidentIds).toContain(photo.id);
  });

  it("catches a guest up on photos checked before they opted in, without looking for faces again", async () => {
    const early = await approvedPhoto("#7896c8");
    expect(early.doc.faceStatus).toBe("scanned");
    // Were the photo looked at for faces again, this would make it two.
    await adminDb().collection("_fakeFaceAges").doc(early.id).set({ ages: [30, 30] });

    const late = await enrolledGuest("#7896c8");
    expect((await myPhotos(late.token)).confidentIds).not.toContain(early.id);

    // Not run again within the batching window; run once it has passed.
    await scanState().set({ rescanStartedAt: Timestamp.fromMillis(Date.now() - 5 * 60_000) }, { merge: true });
    expect((await faceLib().runFaceHousekeeping()).requeued).toBe(0);
    await scanState().set({ rescanStartedAt: Timestamp.fromMillis(Date.now() - 3 * 60 * 60_000) }, { merge: true });
    const run = await faceLib().runFaceHousekeeping();
    expect(run.requeued).toBeGreaterThan(0);

    await photoUntil(early.id, (d) => (d.faceScannedAt?.toMillis?.() ?? 0) > early.doc.faceScannedAt.toMillis() && checked(d));
    const after = (await adminDb().collection("galleryPhotos").doc(early.id).get()).data()!;
    expect(after.faceCount).toBe(1);
    expect((await myPhotos(late.token)).confidentIds).toContain(early.id);

    // Covered now: the next run finds nothing to do.
    expect((await faceLib().runFaceHousekeeping()).requeued).toBe(0);
  });

  /* ---- "Delete my data" and the sweep ---------------------------------- */

  it("Delete my data withdraws consent and deletes the face, matches, limits and log, even while paused", async () => {
    const guest = await enrolledGuest("#e05a96");
    const photo = await approvedPhoto("#e05a96");
    expect((await myPhotos(guest.token)).confidentIds).toContain(photo.id);
    expect(await facesOf(guest.uid)).toHaveLength(1);

    await openSearch({ faceSearchEnabled: false });
    const res = await callFunction<{ ok: boolean; version: null; deleted: boolean }>(
      "acceptFaceSearchConsent",
      { withdraw: true },
      guest.token
    );
    expect(res.result).toEqual({ ok: true, version: null, deleted: true });
    expect((await consentOf(guest.uid)).exists).toBe(false);
    expect(await facesOf(guest.uid)).toEqual([]);
    expect(await matchesFor("uid", guest.uid)).toEqual([]);
    expect((await adminDb().collection("faceSearchQuota").doc(guest.uid).get()).exists).toBe(false);
    expect((await adminDb().collection("faceSearchLog").where("uid", "==", guest.uid).get()).size).toBe(0);

    // Nothing left to delete the second time.
    const again = await callFunction<{ deleted: boolean }>("acceptFaceSearchConsent", { withdraw: true }, guest.token);
    expect(again.result?.deleted).toBe(false);

    // Checked again, the photo matches no one.
    await openSearch();
    expect((await callFunction("rescanGalleryFaces", { photoId: photo.id }, couple())).status).toBe(200);
    await photoUntil(photo.id, (d) => d.faceStatus === "scanned" && d.faceBoxesVersion === 3);
    expect(await matchesFor("photoId", photo.id)).toEqual([]);
  });

  it("the sweep deletes a face a failed delete left behind, stray faces and orphaned matches", async () => {
    const guest = await enrolledGuest("#5ac85a");
    await adminDb().collection("_fakeFaceFaults").doc(guest.uid).set({ failDeletes: 1, mode: "throw" });
    const res = await callFunction<{ deleted: boolean }>("acceptFaceSearchConsent", { withdraw: true }, guest.token);
    expect(res.result?.deleted).toBe(true);
    // The record is gone at once (so nothing can match them); the face outlived the failed delete.
    expect((await consentOf(guest.uid)).exists).toBe(false);
    expect(await facesOf(guest.uid)).toHaveLength(1);

    const stray = await adminDb().collection("_fakeFaceIndex").add({ uid: "nobody-opted-in", signature: [1, 2, 3] });
    const orphan = await adminDb().collection("faceMatches").add({ uid: "nobody-opted-in", photoId: "gone", similarity: 99 });

    await scanState().set({ lastSweepAt: Timestamp.fromMillis(Date.now() - 2 * 60 * 60_000) }, { merge: true });
    const run = await faceLib().runFaceHousekeeping();
    expect(run.swept?.faces).toBeGreaterThanOrEqual(2);
    expect(run.swept?.matches).toBeGreaterThanOrEqual(1);
    expect(await facesOf(guest.uid)).toEqual([]);
    expect((await stray.get()).exists).toBe(false);
    expect((await orphan.get()).exists).toBe(false);

    // Hourly, not every 15 minutes.
    expect((await faceLib().runFaceHousekeeping()).swept).toBeNull();
  });

  it("retires v2's data: gallery faces, old consents, and photos indexed under it", async () => {
    const { id } = await approvedPhoto("#e6e6a0");
    const photos = adminDb().collection("galleryPhotos");
    await photos.doc(id).update({
      faceStatus: "indexed",
      faceIndexVersion: 2,
      faceBoxes: FieldValue.delete(),
      faceBoxesVersion: FieldValue.delete(),
      faceScanVersion: FieldValue.delete(),
      faceScannedAt: FieldValue.delete(),
    });
    const v2Face = await adminDb().collection("_fakeFaceIndex").add({ photoId: id, signature: [230, 230, 160] });
    await adminDb().collection("galleryFaces").doc(id).set({ faceIds: [v2Face.id], indexedAt: new Date() });
    await adminDb().collection("faceDeletionQueue").doc("old").set({ faceIds: ["x"], createdAt: new Date() });
    const oldConsent = verified();
    await adminDb().collection("faceSearchConsents").doc(oldConsent.uid).set({ version: "v2", adult: true });

    const run = await faceLib().runFaceHousekeeping();
    expect(run.legacy).toBeGreaterThanOrEqual(4);
    expect((await adminDb().collection("galleryFaces").count().get()).data().count).toBe(0);
    expect((await adminDb().collection("faceDeletionQueue").count().get()).data().count).toBe(0);
    expect((await consentOf(oldConsent.uid)).exists).toBe(false);
    // No consent names v2's gallery face, so the sweep that follows deletes it.
    expect((await v2Face.get()).exists).toBe(false);

    const redone = await photoUntil(id, (d) => d.faceScanVersion === 3 && checked(d));
    expect(redone.faceStatus).toBe("scanned");
    expect(redone.faceIndexVersion).toBeUndefined();
    expect((await faceLib().runFaceHousekeeping()).legacy).toBe(0);
  });

  /* ---- staff and guest controls ---------------------------------------- */

  it("lets a verified guest hide a photo of themselves, rotating its links", async () => {
    const { id, doc } = await approvedPhoto("#7832c8");
    // An anonymous session may hide only a photo it was matched in.
    const anon = await callFunction("hidePhotoOfMe", { photoId: id }, anonymous());
    expect(anon.error?.status).toBe("PERMISSION_DENIED");
    expect(reasonOf(anon)).toBe("not_matched");
    expect((await adminDb().collection("galleryPhotos").doc(id).get()).get("visible")).toBe(true);

    const guest = verified();
    const res = await callFunction("hidePhotoOfMe", { photoId: id }, guest.token);
    expect(res.status).toBe(200);
    const after = (await adminDb().collection("galleryPhotos").doc(id).get()).data()!;
    expect(after.visible).toBe(false);
    expect(after.hiddenByGuest).toBe(guest.uid);
    expect(after.displayUrl).not.toBe(doc.displayUrl);
    expect((await fetch(doc.displayUrl)).status).not.toBe(200);
  });

  it("drops a photo's matches with the photo, and lets only the couple re-check it", async () => {
    const guest = await enrolledGuest("#64329e");
    const { id } = await approvedPhoto("#64329e");
    expect(await matchesFor("photoId", id)).toHaveLength(1);

    expect((await callFunction("rescanGalleryFaces", { photoId: id }, coordinator())).error?.status).toBe(
      "PERMISSION_DENIED"
    );
    expect((await callFunction("rescanGalleryFaces", { photoId: id }, couple())).status).toBe(200);
    await photoUntil(id, (d) => d.faceStatus === "scanned" && d.faceBoxesVersion === 3);
    expect((await myPhotos(guest.token)).confidentIds).toContain(id);

    await callFunction("moderateGalleryPhoto", { photoId: id, action: "delete" }, couple());
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && (await matchesFor("photoId", id)).length) {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    expect(await matchesFor("photoId", id)).toEqual([]);
  });

  it("picks up photos a bad AWS key left failed, once a photo is checked again", async () => {
    // What staging looked like after its first key was wrong: approved photos
    // stuck at "failed", and still stuck after the key was replaced.
    const stranded = await approvedPhoto("#32961e");
    const badImage = await approvedPhoto("#96321e");
    const photos = adminDb().collection("galleryPhotos");
    await photos.doc(stranded.id).update({
      faceStatus: "failed",
      faceError: "UnrecognizedClientException",
      faceAttempts: 5,
    });
    await photos.doc(badImage.id).update({ faceStatus: "failed", faceError: "InvalidImageFormatException" });

    await approvedPhoto("#1e3296");

    const recovered = await photoUntil(stranded.id, (d) => d.faceStatus === "scanned");
    expect(recovered.faceError).toBeUndefined();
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
    for (const [name, data] of [
      ["getMyFacePhotos", {}],
      ["enrolFace", { image: "aGVsbG8=" }],
    ] as const) {
      const search = await callFunction(name, data, guest);
      expect(search.error?.status, name).toBe("FAILED_PRECONDITION");
      expect((search.error as { details?: { reason?: string } }).details?.reason, name).toBe("paused");
    }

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

/* -------------------------------------------------------------------------
 * The deletion dates (functions/src/faceSearch.ts runFaceRetention,
 * functions/src/galleryRetention.ts): face data late on 29 January 2027,
 * the gallery late on its keep-until date (30 March 2027 by default). The
 * scheduled bodies run here directly — there's no Pub/Sub emulator. Last in
 * the file, because each empties what it covers.
 * ---------------------------------------------------------------------- */

describe("deletion dates", { timeout: 120_000 }, () => {
  const retentionLib = () =>
    functionsRequire("./lib/galleryRetention.js") as typeof import("../../functions/src/galleryRetention");
  const ist = (date: string, time: string) => Date.parse(`${date}T${time}:00+05:30`);
  const live = () => adminDb().collection("config").doc("live");
  const count = async (name: string) => (await adminDb().collection(name).count().get()).data().count;

  /** No face check still running, so none can write a match after the purge. */
  async function faceChecksDrained(timeoutMs = 90_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const busy = await adminDb()
        .collection("galleryPhotos")
        .where("faceStatus", "in", ["pending", "scanning"])
        .count()
        .get();
      if (busy.data().count === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error("face checks never drained");
  }

  afterAll(async () => {
    await adminDb().collection("faceSearchState").doc("purge").delete().catch(() => {});
    await adminDb().collection("galleryRetention").doc("purge").delete().catch(() => {});
    await live().delete().catch(() => {});
  });

  it("deletes every piece of face data late on 29 January 2027, once, and makes none after it starts", async () => {
    await faceChecksDrained();
    await adminDb().collection("faceSearchState").doc("purge").delete();
    await live().set({ galleryOpen: true, faceSearchEnabled: true });

    const uid = freshUid("guest");
    const face = await adminDb().collection("_fakeFaceIndex").add({ uid, signature: [10, 20, 30] });
    await adminDb()
      .collection("faceSearchConsents")
      .doc(uid)
      .set({ version: "v3", adult: true, faceId: face.id, enrolled: true });
    await adminDb().collection("faceMatches").doc(`${uid}__p`).set({ uid, photoId: "p", similarity: 95 });
    await adminDb().collection("faceSearchQuota").doc(uid).set({ attempts: 1 });
    await adminDb().collection("faceSearchLog").add({ uid, matches: 1 });
    await adminDb().collection("faceSearchState").doc("scan").set({ lastEnrolledAt: new Date() });
    const id = photoId();
    // Hidden, so no trigger touches it meanwhile.
    await adminDb().collection("galleryPhotos").doc(id).set({
      status: "ready",
      visible: false,
      faceStatus: "scanned",
      faceBoxes: [{ left: 0, top: 0, width: 1, height: 1 }],
      faceBoxesVersion: 3,
      faceCount: 1,
      faceMinorsSkipped: 1,
      faceScanVersion: 3,
    });

    const lib = faceLib();
    // From the start of the day, nothing new is made…
    expect(lib.faceSearchActive({ faceSearchEnabled: true }, ist("2027-01-28", "23:59"))).toBe(true);
    expect(lib.faceSearchActive({ faceSearchEnabled: true }, ist("2027-01-29", "00:00"))).toBe(false);
    expect(await lib.runFaceHousekeeping(ist("2027-01-29", "00:15"))).toEqual({ legacy: 0, swept: null, requeued: 0 });
    // …and late that evening, everything goes.
    expect(await lib.runFaceRetention(ist("2027-01-28", "23:45"))).toBe(false);
    expect(await lib.runFaceRetention(ist("2027-01-29", "23:45"))).toBe(true);

    for (const name of ["_fakeFaceIndex", "faceSearchConsents", "faceMatches", "faceSearchQuota", "faceSearchLog"]) {
      expect(await count(name), name).toBe(0);
    }
    expect((await adminDb().collection("faceSearchState").doc("scan").get()).exists).toBe(false);
    const photo = (await adminDb().collection("galleryPhotos").doc(id).get()).data()!;
    expect(Object.keys(photo).filter((key) => key.startsWith("face"))).toEqual([]);
    expect((await live().get()).get("faceSearchEnabled")).toBe(false);

    // Once.
    expect(await lib.runFaceRetention(ist("2027-01-30", "23:45"))).toBe(false);
    await adminDb().collection("galleryPhotos").doc(id).delete();
  });

  it("deletes the gallery late on its keep-until date (30 March 2027 unless an admin moved it), once", async () => {
    await adminDb().collection("galleryRetention").doc("purge").delete();
    await live().set({ galleryOpen: true });
    const owner = freshUid("guest");
    const id = photoId();
    await upload(owner, id, await jpeg(null, { width: 320, height: 240 }, "#123456"));
    const doc = await settled(id);
    expect(await exists(doc.displayPath)).toBe(true);

    const lib = retentionLib();
    expect(await lib.runGalleryRetention(ist("2027-03-29", "23:45"), BUCKET)).toEqual({
      purged: false,
      keepUntil: "2027-03-30",
    });
    // An admin's extension moves the date.
    await live().set({ galleryOpen: true, galleryKeepUntil: "2027-06-30" });
    expect(await lib.runGalleryRetention(ist("2027-03-30", "23:45"), BUCKET)).toEqual({
      purged: false,
      keepUntil: "2027-06-30",
    });

    await live().set({ galleryOpen: true });
    expect(await lib.runGalleryRetention(ist("2027-03-30", "23:45"), BUCKET)).toEqual({
      purged: true,
      keepUntil: "2027-03-30",
    });
    expect(await count("galleryPhotos")).toBe(0);
    expect(await exists(`gallery/${owner}/${id}`)).toBe(false);
    expect(await exists(doc.displayPath)).toBe(false);
    expect(await exists(doc.thumbPath)).toBe(false);

    // Once.
    expect(await lib.runGalleryRetention(ist("2027-03-31", "23:45"), BUCKET)).toEqual({
      purged: false,
      keepUntil: "2027-03-30",
    });
  });
});
