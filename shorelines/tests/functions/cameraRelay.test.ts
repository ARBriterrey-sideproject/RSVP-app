import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { adminDb, callFunction, forgedToken, freshUid, PROJECT_ID, REGION } from "./env";

/**
 * The official photographers' path (functions/src/cameraRelay.ts), end to end
 * against the emulators: the relay's HTTP API, the couple's review callables,
 * and the hand-off into processGalleryPhoto. Every request here is one the
 * relay laptop or a hostile caller could send.
 */

const functionsRequire = createRequire(
  path.join(__dirname, "..", "..", "functions", "package.json")
);
const sharp = functionsRequire("sharp") as typeof import("../../functions/node_modules/sharp")["default"];

const RELAY_URL = `http://127.0.0.1:${
  process.env.FUNCTIONS_EMULATOR_PORT ?? 5001
}/${PROJECT_ID}/${REGION}/relay`;

/** The emulator's secret comes from functions/.env.local (gitignored). */
function relayToken(): string {
  if (process.env.RELAY_TOKEN) return process.env.RELAY_TOKEN;
  const file = readFileSync(path.join(__dirname, "..", "..", "functions", ".env.local"), "utf8");
  const match = /^RELAY_TOKEN=(.+)$/m.exec(file);
  if (!match) throw new Error("Add RELAY_TOKEN=<random> to functions/.env.local");
  return match[1].trim();
}
const TOKEN = relayToken();

async function relay(
  route: string,
  init: { method?: string; json?: unknown; body?: Buffer; token?: string | null } = {}
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  const token = init.token === undefined ? TOKEN : init.token;
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  let body: BodyInit | undefined;
  if (init.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.json);
  } else if (init.body) {
    headers["Content-Type"] = "image/jpeg";
    body = new Uint8Array(init.body);
  }
  const res = await fetch(`${RELAY_URL}${route}`, {
    method: init.method ?? (body ? "POST" : "GET"),
    headers,
    body,
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed };
}

/** A camera original: random colour so no two share a sha256. */
async function cameraJpeg(taken: string | null): Promise<Buffer> {
  const color = `#${randomBytes(3).toString("hex")}`;
  const image = sharp({ create: { width: 1200, height: 800, channels: 3, background: color } }).jpeg({
    quality: 85,
  });
  if (!taken) return image.toBuffer();
  return image
    .withExif({ IFD0: { Make: "Sony", Model: "ILCE-1" }, IFD2: { DateTimeOriginal: taken } })
    .toBuffer();
}

async function proxyB64(): Promise<string> {
  const color = `#${randomBytes(3).toString("hex")}`;
  const buf = await sharp({ create: { width: 1600, height: 1067, channels: 3, background: color } })
    .jpeg({ quality: 72 })
    .toBuffer();
  return buf.toString("base64");
}

const sha1Of = (buf: Buffer) => createHash("sha1").update(buf).digest("hex");
const randomSha1 = () => randomBytes(20).toString("hex");

let slugSeq = 0;
/** A fresh photographer per test, so bursts never meet across tests or runs. */
function slug(): string {
  slugSeq += 1;
  return `t${Date.now().toString(36)}-${slugSeq}`;
}

async function ingest(
  fields: Partial<{
    sha1: string;
    photographer: string;
    taken_at: string | null;
    sharpness: number;
    luma_mean: number;
    clip_pct: number;
    phash: string;
  }>
) {
  return relay("/ingest", {
    json: {
      sha1: randomSha1(),
      photographer: "photog1",
      filename: "DSC01234.JPG",
      taken_at: "2026-12-30T19:30:00",
      sharpness: 400,
      luma_mean: 118,
      clip_pct: 0.5,
      phash: "a5a5a5a5a5a5a5a5",
      proxy_b64: await proxyB64(),
      ...fields,
    },
  });
}

const shot = async (sha1: string) =>
  (await adminDb().collection("officialShots").doc(sha1).get()).data();

const couple = () => forgedToken(freshUid("couple"), { role: "couple" });
const coordinator = () => forgedToken(freshUid("coord"), { role: "coordinator" });

async function settledGallery(id: string, timeoutMs = 25_000) {
  const ref = adminDb().collection("galleryPhotos").doc(id);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await ref.get();
    if (snap.exists && snap.get("status") !== "processing") return snap.data()!;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`galleryPhotos/${id} never settled`);
}

describe("relay — the bearer token", () => {
  it("refuses a missing, wrong or non-Bearer token with 401, on every route", async () => {
    for (const route of ["/health", "/wanted"]) {
      expect((await relay(route, { token: null })).status).toBe(401);
      expect((await relay(route, { token: "nope-nope-nope-nope-nope-nope" })).status).toBe(401);
      expect((await relay(route, { token: `${TOKEN}x` })).status).toBe(401);
    }
    const basic = await fetch(`${RELAY_URL}/health`, {
      headers: { Authorization: `Basic ${TOKEN}` },
    });
    expect(basic.status).toBe(401);
    expect((await relay("/ingest", { json: {}, token: null })).status).toBe(401);
  });

  it("answers /health with the right token, and 404s an unknown route", async () => {
    const ok = await relay("/health");
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);
    expect((await relay("/delete-everything")).status).toBe(404);
  });
});

describe("relay — /ingest", { timeout: 60_000 }, () => {
  it("stores a preview and is idempotent by sha1", async () => {
    const sha1 = randomSha1();
    const photographer = slug();
    const first = await ingest({ sha1, photographer });
    expect(first.status).toBe(200);
    expect(first.body.duplicate).toBe(false);

    const doc = await shot(sha1);
    expect(doc).toMatchObject({
      sha1,
      photographer,
      filename: "DSC01234.JPG",
      status: "proxy",
      suggested: "best",
      proxyPath: `official-proxies/${sha1}.jpg`,
      photoId: null,
    });
    expect(doc!.takenAt.toDate().toISOString()).toBe("2026-12-30T14:00:00.000Z");
    expect((await fetch(doc!.proxyUrl)).status).toBe(200);
    expect((await fetch(doc!.thumbUrl)).status).toBe(200);

    const again = await ingest({ sha1, photographer });
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);
    const after = await shot(sha1);
    expect(after!.proxyUrl).toBe(doc!.proxyUrl);
    expect(after!.groupId).toBe(doc!.groupId);
    const count = await adminDb()
      .collection("officialShots")
      .where("photographer", "==", photographer)
      .count()
      .get();
    expect(count.data().count).toBe(1);
  });

  it("refuses a bad slug, sha1, phash, camera time or preview", async () => {
    for (const bad of [
      { photographer: "Photog One" },
      { photographer: "../etc" },
      { sha1: "abc" },
      { phash: "zz" },
      { taken_at: "30 Dec 2026" },
      { taken_at: "2026-12-30T19:30:00+05:30" },
      { luma_mean: 999 },
    ]) {
      const res = await ingest(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    const notJpeg = await relay("/ingest", {
      json: {
        sha1: randomSha1(),
        photographer: "photog1",
        filename: "x.jpg",
        taken_at: null,
        sharpness: 1,
        luma_mean: 1,
        clip_pct: 1,
        phash: "0000000000000000",
        proxy_b64: Buffer.from("definitely not a jpeg").toString("base64"),
      },
    });
    expect(notJpeg.status).toBe(400);
  });

  it("groups a burst, suggests its sharpest frame, and starts a new group after a pause", async () => {
    const photographer = slug();
    const a = randomSha1();
    const b = randomSha1();
    const c = randomSha1();
    const later = randomSha1();
    await ingest({ sha1: a, photographer, taken_at: "2026-12-30T19:40:00", sharpness: 300 });
    await ingest({ sha1: b, photographer, taken_at: "2026-12-30T19:40:01", sharpness: 520 });
    await ingest({ sha1: c, photographer, taken_at: "2026-12-30T19:40:02", sharpness: 60 });
    await ingest({ sha1: later, photographer, taken_at: "2026-12-30T19:40:20", sharpness: 100 });

    const [da, db, dc, dl] = await Promise.all([shot(a), shot(b), shot(c), shot(later)]);
    expect(da!.groupId).toBe(db!.groupId);
    expect(dc!.groupId).toBe(da!.groupId);
    // Named after the burst's first frame: deterministic.
    expect(da!.groupId).toBe(`${photographer}-${a.slice(0, 12)}`);
    expect(dl!.groupId).not.toBe(da!.groupId);
    // The earlier frames' suggestions were recomputed as sharper ones arrived.
    expect(da!.suggested).toBe("similar");
    expect(db!.suggested).toBe("best");
    expect(dc).toMatchObject({ suggested: "reject", rejectReason: "soft" });
    expect(dl!.suggested).toBe("best");
  });

  it("keeps a burst together when its frames arrive out of order", async () => {
    // A relay retry or restart can deliver frames last-first; each one must
    // still find its neighbours (seen splitting bursts in a dry run).
    const photographer = slug();
    const shas = [randomSha1(), randomSha1(), randomSha1()];
    await ingest({ sha1: shas[2], photographer, taken_at: "2026-12-30T19:45:02", sharpness: 100 });
    await ingest({ sha1: shas[1], photographer, taken_at: "2026-12-30T19:45:01", sharpness: 500 });
    await ingest({ sha1: shas[0], photographer, taken_at: "2026-12-30T19:45:00", sharpness: 300 });
    const docs = await Promise.all(shas.map(shot));
    expect(new Set(docs.map((d) => d!.groupId)).size).toBe(1);
    expect(docs.map((d) => d!.suggested)).toEqual(["similar", "best", "reject"]);
  });

  it("starts a new group for a different scene inside the gap", async () => {
    const photographer = slug();
    const a = randomSha1();
    const b = randomSha1();
    await ingest({ sha1: a, photographer, taken_at: "2026-12-30T19:50:00", phash: "0000000000000000" });
    await ingest({ sha1: b, photographer, taken_at: "2026-12-30T19:50:01", phash: "ffffffffffff0000" });
    expect((await shot(a))!.groupId).not.toBe((await shot(b))!.groupId);
  });
});

describe("decideOfficialShots", { timeout: 60_000 }, () => {
  it("refuses a guest and a coordinator", async () => {
    const sha1 = randomSha1();
    await ingest({ sha1, photographer: slug() });
    const asGuest = await callFunction("decideOfficialShots", { approve: [sha1] }, forgedToken(freshUid("guest")));
    expect(asGuest.error?.status).toBe("PERMISSION_DENIED");
    const asCoordinator = await callFunction("decideOfficialShots", { approve: [sha1] }, coordinator());
    expect(asCoordinator.error?.status).toBe("PERMISSION_DENIED");
    const signedOut = await callFunction("decideOfficialShots", { approve: [sha1] });
    expect(signedOut.error?.status).toBe("PERMISSION_DENIED");
    expect((await shot(sha1))!.status).toBe("proxy");
  });

  it("approves with a fresh photoId, rejects, and never overturns a decision", async () => {
    const photographer = slug();
    const keep = randomSha1();
    const drop = randomSha1();
    await ingest({ sha1: keep, photographer, taken_at: "2026-12-30T11:00:00" });
    await ingest({ sha1: drop, photographer, taken_at: "2026-12-30T11:05:00" });

    const res = await callFunction<{ approved: number; rejected: number; skipped: number }>(
      "decideOfficialShots",
      { approve: [keep], reject: [drop] },
      couple()
    );
    expect(res.result).toEqual({ approved: 1, rejected: 1, skipped: 0 });
    const kept = await shot(keep);
    expect(kept!.status).toBe("approved");
    expect(kept!.photoId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(kept!.reviewedBy).toBeTruthy();
    expect((await shot(drop))!.status).toBe("rejected");

    // A second reviewer pressing the other button changes nothing.
    const flip = await callFunction<{ skipped: number }>(
      "decideOfficialShots",
      { approve: [drop], reject: [keep] },
      couple()
    );
    expect(flip.result?.skipped).toBe(2);
    expect((await shot(keep))!.status).toBe("approved");
    expect((await shot(keep))!.photoId).toBe(kept!.photoId);
    expect((await shot(drop))!.status).toBe("rejected");

    // /wanted lists the approved shot for the relay.
    const wanted = await relay("/wanted");
    const items = wanted.body.wanted as { sha1: string; photoId: string }[];
    expect(items.find((item) => item.sha1 === keep)?.photoId).toBe(kept!.photoId);
    expect(items.some((item) => item.sha1 === drop)).toBe(false);
  });

  it("refuses malformed ids, an empty call, a shot in both lists and an oversized list", async () => {
    for (const data of [
      {},
      { approve: ["nope"] },
      { approve: "abc" },
      { approve: [randomSha1().replace(/./, "g")] },
      (() => {
        const sha1 = randomSha1();
        return { approve: [sha1], reject: [sha1] };
      })(),
      { reject: Array.from({ length: 501 }, randomSha1) },
    ]) {
      const res = await callFunction("decideOfficialShots", data, couple());
      expect(res.error?.status, JSON.stringify(data).slice(0, 80)).toBe("INVALID_ARGUMENT");
    }
  });
});

describe("relay — /original into the gallery", { timeout: 90_000 }, () => {
  async function approvedShot(taken: string | null) {
    const photographer = slug();
    const original = await cameraJpeg(taken ? taken.replace(/-/g, ":").replace("T", " ") : null);
    const sha1 = sha1Of(original);
    await ingest({ sha1, photographer, taken_at: taken });
    await callFunction("decideOfficialShots", { approve: [sha1] }, couple());
    const doc = await shot(sha1);
    return { photographer, original, sha1, photoId: doc!.photoId as string };
  }

  it("refuses a body that isn't the shot, a shot not yet approved, and an unknown sha1", async () => {
    const photographer = slug();
    const original = await cameraJpeg("2026:12:30 19:30:00");
    const sha1 = sha1Of(original);
    await ingest({ sha1, photographer });

    const pending = await relay(`/original?sha1=${sha1}`, { body: original });
    expect(pending.status).toBe(409);

    await callFunction("decideOfficialShots", { approve: [sha1] }, couple());
    const other = await cameraJpeg(null);
    expect((await relay(`/original?sha1=${sha1}`, { body: other })).status).toBe(400);
    expect((await relay(`/original?sha1=${sha1}`, { body: Buffer.from("hello") })).status).toBe(400);
    expect((await relay(`/original?sha1=${sha1Of(other)}`, { body: other })).status).toBe(404);
    expect((await relay(`/original?sha1=nope`, { body: other })).status).toBe(400);
    expect((await shot(sha1))!.status).toBe("approved");
  });

  it("publishes an approved original that the camera time places in an event, already approved", async () => {
    // 19:30 IST on the 30th: the Reception (18:30–21:00).
    const { photographer, original, sha1, photoId } = await approvedShot("2026-12-30T19:30:00");
    const res = await relay(`/original?sha1=${sha1}`, { body: original });
    expect(res.status).toBe(200);
    expect(res.body.photoId).toBe(photoId);

    const after = await shot(sha1);
    expect(after!.status).toBe("uploaded");
    expect(after!.originalPath).toBe(`gallery/official-${photographer}/${photoId}`);

    const photo = await settledGallery(photoId);
    expect(photo).toMatchObject({
      status: "ready",
      source: "official",
      photographer,
      ownerUid: `official-${photographer}`,
      visible: true,
      moderatedBy: "review",
      duplicateOf: null,
    });
    expect(photo.capturedAt.toDate().toISOString()).toBe("2026-12-30T14:00:00.000Z");

    // A retry after a lost response is harmless.
    const again = await relay(`/original?sha1=${sha1}`, { body: original });
    expect(again.status).toBe(200);
    expect(again.body.already).toBe(true);
    // And /wanted no longer asks for it.
    const wanted = (await relay("/wanted")).body.wanted as { sha1: string }[];
    expect(wanted.some((item) => item.sha1 === sha1)).toBe(false);
  });

  it("credits an official photo by the photographer's display name, else their folder", async () => {
    const named = await approvedShot("2026-12-30T19:30:00");
    await adminDb()
      .collection("officialPhotographers")
      .doc(named.photographer)
      .set({ displayName: "  Ravi   Studio " }, { merge: true });
    expect((await relay(`/original?sha1=${named.sha1}`, { body: named.original })).status).toBe(200);
    expect((await settledGallery(named.photoId)).credit).toBe("Ravi Studio");

    const unnamed = await approvedShot("2026-12-30T19:30:00");
    expect((await relay(`/original?sha1=${unnamed.sha1}`, { body: unnamed.original })).status).toBe(200);
    expect((await settledGallery(unnamed.photoId)).credit).toBe(unnamed.photographer);
  });

  it("leaves an original outside every event unapproved, for a manual event pick", async () => {
    // 03:00 IST on the 29th: between events.
    const { original, sha1, photoId } = await approvedShot("2026-12-29T03:00:00");
    expect((await relay(`/original?sha1=${sha1}`, { body: original })).status).toBe(200);
    const photo = await settledGallery(photoId);
    expect(photo.source).toBe("official");
    expect(photo.status).toBe("ready");
    expect(photo.visible).toBe(false);
    expect(photo.moderatedAt).toBeUndefined();
  });

  it("marks a guest's own upload as source: guest", async () => {
    // Exercised through the same trigger; written with the Admin SDK because
    // that is what processGalleryPhoto sees either way.
    const { getStorage } = await import("firebase-admin/storage");
    const { adminApp } = await import("./env");
    process.env.FIREBASE_STORAGE_EMULATOR_HOST ??= `127.0.0.1:${process.env.STORAGE_EMULATOR_PORT ?? 9199}`;
    const id = `g${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
    await getStorage(adminApp())
      .bucket(`${PROJECT_ID}.appspot.com`)
      .file(`gallery/${freshUid("guest")}/${id}`)
      .save(await cameraJpeg("2026:12:30 19:30:00"), { contentType: "image/jpeg", resumable: false });
    const photo = await settledGallery(id);
    expect(photo.source).toBe("guest");
    expect(photo.visible).toBe(false);
  });

  it("doesn't trust the folder name alone: an official- path with no approved shot stays a guest upload", async () => {
    const { getStorage } = await import("firebase-admin/storage");
    const { adminApp } = await import("./env");
    process.env.FIREBASE_STORAGE_EMULATOR_HOST ??= `127.0.0.1:${process.env.STORAGE_EMULATOR_PORT ?? 9199}`;
    const id = `f${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
    await getStorage(adminApp())
      .bucket(`${PROJECT_ID}.appspot.com`)
      .file(`gallery/official-${slug()}/${id}`)
      .save(await cameraJpeg("2026:12:30 19:30:00"), { contentType: "image/jpeg", resumable: false });
    const photo = await settledGallery(id);
    expect(photo.source).toBe("guest");
    expect(photo.visible).toBe(false);
  });
});

describe("updateRelaySettings", () => {
  it("refuses a coordinator, lets the couple switch auto-approve, and validates", async () => {
    const asCoordinator = await callFunction("updateRelaySettings", { autoApprove: true }, coordinator());
    expect(asCoordinator.error?.status).toBe("PERMISSION_DENIED");

    const res = await callFunction("updateRelaySettings", { autoApprove: true, afterMinutes: 45 }, couple());
    expect(res.status).toBe(200);
    const doc = (await adminDb().collection("config").doc("relay").get()).data()!;
    expect(doc.autoApprove).toBe(true);
    expect(doc.afterMinutes).toBe(45);

    for (const data of [{}, { autoApprove: "yes" }, { afterMinutes: 5 }, { afterMinutes: 30.5 }]) {
      const bad = await callFunction("updateRelaySettings", data, couple());
      expect(bad.error?.status, JSON.stringify(data)).toBe("INVALID_ARGUMENT");
    }
    await callFunction("updateRelaySettings", { autoApprove: false, afterMinutes: 60 }, couple());
  });
});
