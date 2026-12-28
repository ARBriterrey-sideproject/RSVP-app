import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Timestamp } from "firebase-admin/firestore";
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
const photographerRole = (cameras: string[] = ["photog1"]) =>
  forgedToken(freshUid("photog"), { role: "photographer", cameras });

interface Decided {
  approved: number;
  kept: number;
  binned: number;
  restored: number;
  reopened: number;
  rescued: number;
  skipped: number;
  changed: { sha1: string; from: string; to: string }[];
}

async function decide(data: Record<string, string[]>, token = couple()) {
  return callFunction<Decided>("decideOfficialShots", data, token);
}

/** A metadata-only frame: what the laptop sends for a frame it culled. */
async function ingestCulled(
  fields: Partial<{
    sha1: string;
    photographer: string;
    taken_at: string | null;
    sharpness: number;
    luma_mean: number;
    phash: string;
    cull_reason: string;
  }>
) {
  return relay("/ingest", {
    json: {
      sha1: randomSha1(),
      photographer: "photog1",
      filename: "DSC09999.JPG",
      taken_at: "2026-12-30T19:30:00",
      sharpness: 20,
      luma_mean: 118,
      clip_pct: 0.5,
      phash: "a5a5a5a5a5a5a5a5",
      culled: true,
      cull_reason: "soft",
      ...fields,
    },
  });
}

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

async function createTestKey(photographer: string) {
  const admin = forgedToken(freshUid("admin"), { role: "admin", email: "admin@example.com" });
  const created = await callFunction<{ key: string; keyId: string }>(
    "createRelayKey", { photographer }, admin
  );
  if (!created.result) throw new Error("could not create test key");
  return created.result;
}

describe("relay — concurrent ownership and wanted pages", { timeout: 60_000 }, () => {
  it("isolates racing photographers' previews for the same sha1", async () => {
    const owners = [slug(), slug()];
    const keys = await Promise.all(owners.map(createTestKey));
    const sha1 = randomSha1();
    try {
      const responses = await Promise.all(keys.map(async ({ key }, i) => {
        const image = await sharp({
          create: { width: 100, height: 100, channels: 3, background: i ? "#ffffff" : "#000000" },
        }).jpeg().toBuffer();
        return relay("/ingest", { token: key, json: {
          sha1, sharpness: 500, luma_mean: 120, clip_pct: 0, phash: "0000000000000000",
          proxy_b64: image.toString("base64"),
        } });
      }));
      expect(responses.map((r) => r.status).sort()).toEqual([200, 403]);
      const winner = responses.findIndex((r) => r.status === 200);
      const doc = (await shot(sha1))!;
      expect(doc.photographer).toBe(owners[winner]);
      expect(doc.proxyPath).toBe(`official-proxies/${owners[winner]}/${sha1}.jpg`);
      for (const url of [doc.proxyUrl, doc.thumbUrl]) {
        const pixels = await sharp(Buffer.from(await (await fetch(url)).arrayBuffer())).stats();
        // Re-encoding can move pure black by a level or two; only black vs white matters.
        expect(Math.abs(pixels.channels[0].mean - (winner ? 255 : 0))).toBeLessThan(10);
      }
    } finally {
      await Promise.all(keys.map(({ keyId }) => adminDb().collection("relayKeys").doc(keyId).delete()));
    }
  });

  it("pages past 200 unsendable originals with identical review times", async () => {
    const photographer = slug();
    const { key, keyId } = await createTestKey(photographer);
    const db = adminDb();
    const ids = Array.from({ length: 201 }, randomSha1).sort();
    const refs = ids.map((id) => db.collection("officialShots").doc(id));
    try {
      const batch = db.batch();
      for (const ref of refs) batch.set(ref, {
        photographer, status: "approved", reviewedAt: new Timestamp(1700000000, 123456000), photoId: ref.id,
      });
      await batch.commit();
      const first = await relay("/wanted", { token: key });
      expect(first.body.wanted).toHaveLength(200);
      await refs[199].delete(); // the cursor must survive a disappearing boundary
      const second = await relay(`/wanted?after=${first.body.next}`, { token: key });
      expect(second.body.wanted).toEqual([expect.objectContaining({ sha1: ids[200] })]);
      expect(second.body.next).toBeNull();
    } finally {
      const cleanup = db.batch();
      refs.forEach((ref) => cleanup.delete(ref));
      cleanup.delete(db.collection("relayKeys").doc(keyId));
      await cleanup.commit();
    }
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
      proxyPath: `official-proxies/${photographer}/${sha1}.jpg`,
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
  it("refuses a guest, an unknown role and a signed-out caller", async () => {
    const sha1 = randomSha1();
    await ingest({ sha1, photographer: slug() });
    const asGuest = await decide({ approve: [sha1] }, forgedToken(freshUid("guest")));
    expect(asGuest.error?.status).toBe("PERMISSION_DENIED");
    const asDj = await decide({ approve: [sha1] }, forgedToken(freshUid("dj"), { role: "dj" }));
    expect(asDj.error?.status).toBe("PERMISSION_DENIED");
    const signedOut = await callFunction("decideOfficialShots", { approve: [sha1] });
    expect(signedOut.error?.status).toBe("PERMISSION_DENIED");
    expect((await shot(sha1))!.status).toBe("proxy");
  });

  it("lets the photographer role (the venue laptop) and a coordinator decide", async () => {
    const photographer = slug();
    const a = randomSha1();
    const b = randomSha1();
    await ingest({ sha1: a, photographer, taken_at: "2026-12-30T11:00:00" });
    await ingest({ sha1: b, photographer, taken_at: "2026-12-30T11:05:00" });
    const res = await decide({ approve: [a] }, photographerRole([photographer]));
    expect(res.result?.approved).toBe(1);
    expect(await shot(a)).toMatchObject({ status: "approved", decidedBy: "reviewer" });
    // A photographer cannot decide another camera's shot, or any shot without a claim.
    const c = randomSha1();
    await ingest({ sha1: c, photographer, taken_at: "2026-12-30T11:09:00" });
    const other = await decide({ approve: [c] }, photographerRole([slug()]));
    expect(other.result?.approved).toBe(0);
    const none = await decide({ approve: [c] }, photographerRole([]));
    expect(none.result?.approved).toBe(0);
    expect((await shot(c))!.status).not.toBe("approved");
    const res2 = await decide({ keep: [b] }, coordinator());
    expect(res2.result?.kept).toBe(1);
  });

  it("approves the ticked frames of a burst and keeps the rest in it — nothing is rejected", async () => {
    const photographer = slug();
    const [a, b, c] = [randomSha1(), randomSha1(), randomSha1()];
    await ingest({ sha1: a, photographer, taken_at: "2026-12-30T11:10:00", sharpness: 500 });
    await ingest({ sha1: b, photographer, taken_at: "2026-12-30T11:10:01", sharpness: 480 });
    await ingest({ sha1: c, photographer, taken_at: "2026-12-30T11:10:02", sharpness: 470 });

    const res = await decide({ approve: [a, b], keep: [c] });
    expect(res.result).toMatchObject({ approved: 2, kept: 1, skipped: 0 });
    expect(res.result!.changed).toEqual(
      expect.arrayContaining([
        { sha1: a, from: "proxy", to: "approved" },
        { sha1: c, from: "proxy", to: "kept_in_burst" },
      ])
    );
    const [da, db, dc] = await Promise.all([shot(a), shot(b), shot(c)]);
    expect(da!.photoId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(db!.photoId).not.toBe(da!.photoId);
    expect(dc).toMatchObject({ status: "kept_in_burst", photoId: null });

    // /wanted lists both ticked originals, not the kept one.
    const wanted = (await relay("/wanted")).body.wanted as { sha1: string; kind: string }[];
    expect(wanted.filter((w) => [a, b].includes(w.sha1)).map((w) => w.kind)).toEqual(["original", "original"]);
    expect(wanted.some((w) => w.sha1 === c)).toBe(false);

    // A kept frame can be picked later, on its own.
    const later = await decide({ approve: [c] });
    expect(later.result?.changed).toEqual([{ sha1: c, from: "kept_in_burst", to: "approved" }]);
  });

  it("undoes a burst decision with reopen, keeping each frame's photoId for next time", async () => {
    const photographer = slug();
    const [a, b] = [randomSha1(), randomSha1()];
    await ingest({ sha1: a, photographer, taken_at: "2026-12-30T11:20:00" });
    await ingest({ sha1: b, photographer, taken_at: "2026-12-30T11:20:01" });
    await decide({ approve: [a], keep: [b] });
    const photoId = (await shot(a))!.photoId;

    const undo = await decide({ reopen: [a, b] });
    expect(undo.result).toMatchObject({ reopened: 2, skipped: 0 });
    expect((await shot(a))!.status).toBe("proxy");
    expect((await shot(b))!.status).toBe("proxy");
    const wanted = (await relay("/wanted")).body.wanted as { sha1: string }[];
    expect(wanted.some((w) => w.sha1 === a)).toBe(false);

    await decide({ approve: [a] });
    expect((await shot(a))!.photoId).toBe(photoId);
  });

  it("bins, restores to where a frame was, and never overturns a decision it doesn't own", async () => {
    const photographer = slug();
    const [keep, drop, gone] = [randomSha1(), randomSha1(), randomSha1()];
    await ingest({ sha1: keep, photographer, taken_at: "2026-12-30T11:30:00" });
    await ingest({ sha1: drop, photographer, taken_at: "2026-12-30T11:35:00" });
    await ingestCulled({ sha1: gone, photographer, taken_at: "2026-12-30T11:40:00" });

    const res = await decide({ approve: [keep], bin: [drop, gone] });
    expect(res.result).toMatchObject({ approved: 1, binned: 2, skipped: 0 });
    expect(await shot(drop)).toMatchObject({ status: "binned", binnedFrom: "proxy" });
    expect(await shot(gone)).toMatchObject({ status: "binned", binnedFrom: "culled" });

    // Pressing the opposite buttons changes nothing: an approved shot can't
    // be binned, a binned one can't be approved without a restore.
    const flip = await decide({ approve: [drop], bin: [keep] });
    expect(flip.result?.skipped).toBe(2);
    expect((await shot(keep))!.status).toBe("approved");

    // `reject` is still accepted, as the old name for bin — and is idempotent.
    const again = await decide({ reject: [drop] });
    expect(again.result).toMatchObject({ binned: 0, skipped: 1 });

    const restore = await decide({ restore: [drop, gone] });
    expect(restore.result?.changed).toEqual(
      expect.arrayContaining([
        { sha1: drop, from: "binned", to: "proxy" },
        { sha1: gone, from: "binned", to: "culled" },
      ])
    );
    expect(await shot(drop)).toMatchObject({ binnedFrom: null });
  });

  it("refuses malformed ids, an empty call, a shot in two lists and an oversized list", async () => {
    const twice = randomSha1();
    for (const data of [
      {},
      { approve: ["nope"] },
      { approve: "abc" },
      { approve: [randomSha1().replace(/./, "g")] },
      { approve: [twice], reject: [twice] },
      { approve: [twice], keep: [twice] },
      { bin: [twice], restore: [twice] },
      { reject: Array.from({ length: 501 }, randomSha1) },
      { approve: Array.from({ length: 300 }, randomSha1), keep: Array.from({ length: 300 }, randomSha1) },
    ]) {
      const res = await callFunction("decideOfficialShots", data, couple());
      expect(res.error?.status, JSON.stringify(data).slice(0, 80)).toBe("INVALID_ARGUMENT");
    }
  });
});

describe("culled on the laptop — metadata only, and Rescue", { timeout: 60_000 }, () => {
  it("stores a culled frame with no preview, inside its burst, never as a keeper", async () => {
    const photographer = slug();
    const [a, culled, b] = [randomSha1(), randomSha1(), randomSha1()];
    await ingest({ sha1: a, photographer, taken_at: "2026-12-30T12:00:00", sharpness: 400 });
    const res = await ingestCulled({
      sha1: culled,
      photographer,
      taken_at: "2026-12-30T12:00:01",
      sharpness: 900, // a dark frame's noise can read as sharp
      luma_mean: 12,
      cull_reason: "exposure",
    });
    expect(res.status).toBe(200);
    expect(res.body.culled).toBe(true);
    await ingest({ sha1: b, photographer, taken_at: "2026-12-30T12:00:02", sharpness: 380 });

    const doc = await shot(culled);
    expect(doc).toMatchObject({
      status: "culled",
      proxyPath: null,
      proxyUrl: null,
      thumbUrl: null,
      suggested: "reject",
      rejectReason: "exposure",
      cullReason: "exposure",
      previewWanted: false,
    });
    expect(doc!.groupId).toBe((await shot(a))!.groupId);
    expect((await shot(b))!.groupId).toBe(doc!.groupId);
    // The culled frame didn't set the burst's top sharpness.
    expect((await shot(a))!.suggested).toBe("best");

    // Nothing was written to Storage for it.
    const { getStorage } = await import("firebase-admin/storage");
    const { adminApp } = await import("./env");
    process.env.FIREBASE_STORAGE_EMULATOR_HOST ??= `127.0.0.1:${process.env.STORAGE_EMULATOR_PORT ?? 9199}`;
    const [exists] = await getStorage(adminApp())
      .bucket(`${PROJECT_ID}.appspot.com`)
      .file(`official-proxies/${photographer}/${culled}.jpg`)
      .exists();
    expect(exists).toBe(false);

    // A culled frame can't be approved or kept: there's nothing to look at.
    const tried = await decide({ approve: [culled] });
    expect(tried.result?.skipped).toBe(1);
  });

  it("names a new photographer after their slug until the couple rename them", async () => {
    const photographer = slug();
    await ingestCulled({ photographer });
    const doc = (await adminDb().collection("officialPhotographers").doc(photographer).get()).data();
    expect(doc!.displayName).toBe(photographer);
  });

  it("refuses a culled frame that carries a preview or no reason", async () => {
    expect((await ingestCulled({})).status).toBe(200);
    const bad = await relay("/ingest", {
      json: {
        sha1: randomSha1(),
        photographer: "photog1",
        filename: "x.jpg",
        taken_at: null,
        sharpness: 1,
        luma_mean: 1,
        clip_pct: 1,
        phash: "0000000000000000",
        culled: true,
        cull_reason: "soft",
        proxy_b64: await proxyB64(),
      },
    });
    expect(bad.status).toBe(400);
    for (const reason of [undefined, "ugly"]) {
      expect((await ingestCulled({ cull_reason: reason })).status).toBe(400);
    }
    const noFlag = await relay("/ingest", {
      json: {
        sha1: randomSha1(),
        photographer: "photog1",
        sharpness: 1,
        luma_mean: 1,
        clip_pct: 1,
        phash: "0000000000000000",
      },
    });
    expect(noFlag.status).toBe(400);
  });

  it("rescues a culled frame: /wanted asks for its preview, which brings it back for review", async () => {
    const photographer = slug();
    const [a, culled] = [randomSha1(), randomSha1()];
    await ingest({ sha1: a, photographer, taken_at: "2026-12-30T12:10:00", sharpness: 400 });
    await ingestCulled({ sha1: culled, photographer, taken_at: "2026-12-30T12:10:01", sharpness: 60 });
    await decide({ approve: [a] });

    const res = await decide({ rescue: [culled] }, photographerRole([photographer]));
    expect(res.result?.changed).toEqual([{ sha1: culled, from: "culled", to: "culled" }]);
    expect((await shot(culled))!.previewWanted).toBe(true);
    // A second Rescue is a no-op.
    expect((await decide({ rescue: [culled] })).result?.skipped).toBe(1);

    const wanted = (await relay("/wanted")).body.wanted as { sha1: string; kind: string }[];
    expect(wanted.find((w) => w.sha1 === culled)?.kind).toBe("preview");

    // The laptop answers with the full ingest body, preview included.
    const back = await ingest({ sha1: culled, photographer, taken_at: "2026-12-30T12:10:01", sharpness: 60 });
    expect(back.status).toBe(200);
    expect(back.body.rescued).toBe(true);
    const doc = await shot(culled);
    expect(doc).toMatchObject({ status: "proxy", previewWanted: false });
    expect((await fetch(doc!.thumbUrl)).status).toBe(200);
    expect(doc!.groupId).toBe((await shot(a))!.groupId);

    const after = (await relay("/wanted")).body.wanted as { sha1: string }[];
    expect(after.some((w) => w.sha1 === culled)).toBe(false);
    // A resend is a duplicate, not a second rescue.
    const dup = await ingest({ sha1: culled, photographer, taken_at: "2026-12-30T12:10:01" });
    expect(dup.body.duplicate).toBe(true);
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

    // A reviewer can hide even another camera's shown photo.
    const hidden = await callFunction("moderateGalleryPhoto", { photoId, action: "hide" }, photographerRole());
    expect(hidden.status).toBe(200);
    expect((await settledGallery(photoId)).visible).toBe(false);
  });

  it("leaves an official photo at a hidden event waiting for staff", async () => {
    const live = adminDb().collection("config").doc("live");
    const prior = await live.get();
    await live.set({ hiddenEventIds: ["reception"] }, { merge: true });
    try {
      const { original, sha1, photoId } = await approvedShot("2026-12-30T19:30:00");
      expect((await relay(`/original?sha1=${sha1}`, { body: original })).status).toBe(200);
      const photo = await settledGallery(photoId);
      expect(photo).toMatchObject({ source: "official", status: "ready", visible: false, duplicateOf: null });
      expect(photo.moderatedAt).toBeUndefined();
    } finally {
      if (prior.exists) await live.set(prior.data()!);
      else await live.delete();
    }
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

  it("un-approving an uploaded shot hides its gallery photo and deletes nothing; re-approving shows it again", async () => {
    const { original, sha1, photoId } = await approvedShot("2026-12-30T19:40:00");
    expect((await relay(`/original?sha1=${sha1}`, { body: original })).status).toBe(200);
    const shown = await settledGallery(photoId);
    expect(shown.visible).toBe(true);
    expect((await fetch(shown.displayUrl)).status).toBe(200);

    const undo = await decide({ keep: [sha1] });
    expect(undo.result?.changed).toEqual([{ sha1, from: "uploaded", to: "kept_in_burst" }]);
    const hiddenDoc = (await adminDb().collection("galleryPhotos").doc(photoId).get()).data()!;
    expect(hiddenDoc).toMatchObject({ visible: false, slideshow: false, status: "ready" });
    // Same rotation as the Gallery panel's Hide: links already handed out die.
    expect(hiddenDoc.displayUrl).not.toBe(shown.displayUrl);
    expect((await fetch(shown.displayUrl)).status).not.toBe(200);
    expect((await fetch(hiddenDoc.displayUrl)).status).toBe(200);
    expect(await shot(sha1)).toMatchObject({ status: "kept_in_burst", galleryWasVisible: true, photoId });

    // /wanted doesn't ask for the original again…
    let wanted = (await relay("/wanted")).body.wanted as { sha1: string }[];
    expect(wanted.some((w) => w.sha1 === sha1)).toBe(false);
    // …and approving again re-shows the same gallery photo, no re-upload.
    const redo = await decide({ approve: [sha1] });
    expect(redo.result?.changed).toEqual([{ sha1, from: "kept_in_burst", to: "uploaded" }]);
    const again = (await adminDb().collection("galleryPhotos").doc(photoId).get()).data()!;
    expect(again.visible).toBe(true);
    wanted = (await relay("/wanted")).body.wanted as { sha1: string }[];
    expect(wanted.some((w) => w.sha1 === sha1)).toBe(false);
  });

  it("un-approving before the original arrives drops it from /wanted, and /original then refuses it", async () => {
    const { original, sha1 } = await approvedShot("2026-12-30T19:41:00");
    await decide({ reopen: [sha1] });
    const wanted = (await relay("/wanted")).body.wanted as { sha1: string }[];
    expect(wanted.some((w) => w.sha1 === sha1)).toBe(false);
    expect((await relay(`/original?sha1=${sha1}`, { body: original })).status).toBe(409);
    expect((await shot(sha1))!.status).toBe("proxy");
  });

  it("an original already in flight when its shot is un-approved stays official but hidden", async () => {
    const { photographer, original, sha1, photoId } = await approvedShot("2026-12-30T19:30:00");
    await decide({ reopen: [sha1] });
    expect((await shot(sha1))!.status).toBe("proxy");

    // The bytes land after the un-approve, as a slow upload would.
    const { getStorage } = await import("firebase-admin/storage");
    const { adminApp } = await import("./env");
    process.env.FIREBASE_STORAGE_EMULATOR_HOST ??= `127.0.0.1:${process.env.STORAGE_EMULATOR_PORT ?? 9199}`;
    await getStorage(adminApp())
      .bucket(`${PROJECT_ID}.appspot.com`)
      .file(`gallery/official-${photographer}/${photoId}`)
      .save(original, { contentType: "image/jpeg", resumable: false });

    const photo = await settledGallery(photoId);
    expect(photo).toMatchObject({ source: "official", photographer, visible: false });
    expect(photo.status).not.toBe("rejected");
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
    expect(photo).toMatchObject({ source: "guest", visible: true, moderatedBy: "auto" });
    expect(photo.photographer).toBeUndefined();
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
    expect(photo).toMatchObject({ source: "guest", visible: true, moderatedBy: "auto" });
    expect(photo.photographer).toBeUndefined();
  });
});

describe("updatePhotoLimits", () => {
  it("is couple-only, validates against the hard ceilings, and stores the change", async () => {
    for (const token of [coordinator(), photographerRole()]) {
      const refused = await callFunction("updatePhotoLimits", { maxPerUploader: 10 }, token);
      expect(refused.error?.status).toBe("PERMISSION_DENIED");
    }
    for (const data of [
      {},
      { maxPerUploader: 0 },
      { maxPerUploader: 5001 },
      { maxOriginalMb: 26 },
      { maxOfficialMb: 31 },
      { maxOriginalMb: 12.5 },
      { maxPerUploader: "9" },
    ]) {
      const bad = await callFunction("updatePhotoLimits", data, couple());
      expect(bad.error?.status, JSON.stringify(data)).toBe("INVALID_ARGUMENT");
    }
    const ok = await callFunction(
      "updatePhotoLimits",
      { maxPerUploader: 40, maxOriginalMb: 10, maxOfficialMb: 20 },
      couple()
    );
    expect(ok.status).toBe(200);
    const doc = (await adminDb().collection("config").doc("photoLimits").get()).data()!;
    expect(doc).toMatchObject({ maxPerUploader: 40, maxOriginalMb: 10, maxOfficialMb: 20 });
    await adminDb().collection("config").doc("photoLimits").delete();
  });
});

describe("updateRelaySettings and photographers' names", () => {
  it("refuses a coordinator and a photographer, lets the couple set the night window, and validates", async () => {
    for (const token of [coordinator(), photographerRole()]) {
      const refused = await callFunction("updateRelaySettings", { autoApprove: true }, token);
      expect(refused.error?.status).toBe("PERMISSION_DENIED");
    }

    const res = await callFunction(
      "updateRelaySettings",
      { autoApprove: false, afterMinutes: 45, nightStart: "23:30", nightEnd: "06:00" },
      couple()
    );
    expect(res.status).toBe(200);
    const doc = (await adminDb().collection("config").doc("relay").get()).data()!;
    expect(doc).toMatchObject({ autoApprove: false, afterMinutes: 45, nightStart: "23:30", nightEnd: "06:00" });

    for (const data of [
      {},
      { autoApprove: "yes" },
      { afterMinutes: 5 },
      { afterMinutes: 30.5 },
      { nightStart: "10pm" },
      { nightEnd: "24:00" },
    ]) {
      const bad = await callFunction("updateRelaySettings", data, couple());
      expect(bad.error?.status, JSON.stringify(data)).toBe("INVALID_ARGUMENT");
    }
    await adminDb().collection("config").doc("relay").delete();
  });

  it("lets the couple name a photographer for photo credits, before or after their first shot", async () => {
    const photographer = slug();
    for (const token of [coordinator(), photographerRole()]) {
      const refused = await callFunction(
        "updateOfficialPhotographer",
        { slug: photographer, displayName: "Me" },
        token
      );
      expect(refused.error?.status).toBe("PERMISSION_DENIED");
    }
    const res = await callFunction(
      "updateOfficialPhotographer",
      { slug: photographer, displayName: "  Anil Rao Studios  " },
      couple()
    );
    expect(res.result).toMatchObject({ ok: true, displayName: "Anil Rao Studios" });
    // The first ingest doesn't overwrite a name already chosen.
    await ingest({ photographer });
    const doc = (await adminDb().collection("officialPhotographers").doc(photographer).get()).data()!;
    expect(doc).toMatchObject({ displayName: "Anil Rao Studios", shots: 1 });

    for (const data of [
      { slug: "Not A Slug", displayName: "x" },
      { slug: photographer, displayName: "" },
      { slug: photographer, displayName: "x".repeat(61) },
      { slug: photographer },
    ]) {
      const bad = await callFunction("updateOfficialPhotographer", data, couple());
      expect(bad.error?.status, JSON.stringify(data)).toBe("INVALID_ARGUMENT");
    }
  });
});

describe("night auto-approve", { timeout: 60_000 }, () => {
  // The scheduled function's body, run directly: there's no Pub/Sub emulator.
  // Loaded from the compiled functions, with their own firebase-admin pointed
  // at the same Firestore emulator.
  const relayLib = () =>
    functionsRequire("./lib/cameraRelay.js") as typeof import("../../functions/src/cameraRelay");

  // 01:00 India time on 1 Jan 2020, and shots backdated to before it, so the
  // run can't touch any other test's shots (all created today).
  const NIGHT = Date.UTC(2019, 11, 31, 19, 30);
  const NOON = Date.UTC(2020, 0, 1, 6, 30);

  async function oldBurst() {
    const photographer = slug();
    const p = (s: string, sharpness: number, phash: string) => ({
      sha1: randomSha1(),
      photographer,
      taken_at: `2026-12-30T13:00:0${s}`,
      sharpness,
      phash,
    });
    const frames = [
      p("0", 500, "0000000000000000"),
      p("1", 490, "00000000000000ff"),
      p("2", 495, "0000000000000001"), // the same moment as the best
      p("3", 100, "0000000000000002"), // soft
    ];
    for (const frame of frames) await ingest(frame);
    const backdated = Timestamp.fromMillis(NIGHT - 3 * 3600_000);
    await Promise.all(
      frames.map((f) => adminDb().collection("officialShots").doc(f.sha1).update({ createdAt: backdated }))
    );
    return frames.map((f) => f.sha1);
  }

  it("skips stale automatic decisions after a reviewer keeps or bins a selection", async () => {
    const [best, alternate, twin] = await oldBurst();
    await decide({ keep: [best], bin: [alternate], approve: [twin] });
    const result = await relayLib().decideShots(
      { approve: [best, alternate], keep: [twin] }, { uid: "auto", by: "auto" }
    );
    expect(result.skipped).toBe(3);
    expect((await shot(best))!.status).toBe("kept_in_burst");
    expect((await shot(alternate))!.status).toBe("binned");
    expect((await shot(twin))!.status).toBe("approved");
  });

  it.each(["createdAt", "rescuedAt"])("waits for the newest keeper's %s", async (field) => {
    await adminDb().collection("config").doc("relay").delete();
    const [best, alternate, twin] = await oldBurst();
    const ref = adminDb().collection("officialShots").doc(alternate);
    await ref.update({ [field]: Timestamp.fromMillis(NIGHT - 60_000) });
    await relayLib().runAutoApprove(NIGHT);
    for (const id of [best, alternate, twin]) expect((await shot(id))!.status).toBe("proxy");
    await ref.update({ [field]: Timestamp.fromMillis(NIGHT - 61 * 60_000) });
    await relayLib().runAutoApprove(NIGHT);
    expect((await shot(best))!.status).toBe("approved");
    expect((await shot(alternate))!.status).toBe("approved");
  });

  it("is on by default: at night, approves every keeper of a waiting burst and keeps the rest, undoably", async () => {
    await adminDb().collection("config").doc("relay").delete();
    const [best, alternate, twin, soft] = await oldBurst();
    expect((await shot(alternate))!.suggested).toBe("alternate");

    // Not by day.
    expect((await relayLib().runAutoApprove(NOON)).approved).toBe(0);
    expect((await shot(best))!.status).toBe("proxy");

    const run = await relayLib().runAutoApprove(NIGHT);
    expect(run.approved).toBeGreaterThanOrEqual(2);
    expect(await shot(best)).toMatchObject({ status: "approved", decidedBy: "auto", reviewedBy: "auto" });
    expect(await shot(alternate)).toMatchObject({ status: "approved", decidedBy: "auto" });
    expect(await shot(twin)).toMatchObject({ status: "kept_in_burst", decidedBy: "auto" });
    expect((await shot(soft))!.status).toBe("kept_in_burst");

    // Undone like any other approval.
    const undo = await decide({ reopen: [best, alternate, twin, soft] });
    expect(undo.result?.reopened).toBe(4);
  });

  it("does nothing when the couple switch it off", async () => {
    await adminDb().collection("config").doc("relay").set({ autoApprove: false });
    const [best] = await oldBurst();
    expect((await relayLib().runAutoApprove(NIGHT)).approved).toBe(0);
    expect((await shot(best))!.status).toBe("proxy");
    await adminDb().collection("config").doc("relay").delete();
  });
});

describe("a photographer account is not a guest", { timeout: 30_000 }, () => {
  it("is refused by the guest-facing callables", async () => {
    for (const [name, data] of [
      ["submitRsvp", { tier: "full", party: [], perEventAttendance: {} }],
      ["castVote", { pollId: "p", optionId: "a" }],
      ["submitSongRequest", { eventId: "sangeet", title: "x" }],
      ["getMyPrivateEvents", {}],
    ] as const) {
      const res = await callFunction(name, data, photographerRole());
      expect(res.error?.status, name).toBe("PERMISSION_DENIED");
    }
  });
});
