import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { adminDb, callFunction, forgedToken, freshUid, PROJECT_ID, REGION } from "./env";

/**
 * Per-photographer relay keys (functions/src/relayKeys.ts) and the `relay`
 * function's two kinds of caller (cameraRelay.ts): a photographer's own
 * laptop with its revocable key, and the organisers' shared RELAY_TOKEN.
 * Every request here is one a photographer's laptop — or someone who copied
 * a key off it — could send.
 */

const functionsRequire = createRequire(
  path.join(__dirname, "..", "..", "functions", "package.json")
);
const sharp = functionsRequire("sharp") as typeof import("../../functions/node_modules/sharp")["default"];

const RELAY_URL = `http://127.0.0.1:${
  process.env.FUNCTIONS_EMULATOR_PORT ?? 5001
}/${PROJECT_ID}/${REGION}/relay`;

function relayToken(): string {
  if (process.env.RELAY_TOKEN) return process.env.RELAY_TOKEN;
  const file = readFileSync(path.join(__dirname, "..", "..", "functions", ".env.local"), "utf8");
  const match = /^RELAY_TOKEN=(.+)$/m.exec(file);
  if (!match) throw new Error("Add RELAY_TOKEN=<random> to functions/.env.local");
  return match[1].trim();
}
const TOKEN = relayToken();
const KEY_SHAPE = /^srk_([A-Za-z0-9]{20})_([0-9a-f]{64})$/;

async function relay(
  route: string,
  token: string | null,
  init: { method?: string; json?: unknown; body?: Buffer } = {}
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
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
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: { raw: text } };
  }
}

const sha1Of = (buf: Buffer) => createHash("sha1").update(buf).digest("hex");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const randomSha1 = () => randomBytes(20).toString("hex");

let seq = 0;
/** A fresh photographer per test, so nothing meets across tests or runs. */
function name(): string {
  seq += 1;
  return `k${Date.now().toString(36)}-${seq}`;
}

const admin = () =>
  forgedToken(freshUid("admin"), { role: "admin", email: "admin@example.com" });
const couple = () => forgedToken(freshUid("couple"), { role: "couple" });

interface Created {
  keyId: string;
  photographer: string;
  key: string;
}
interface Listed {
  keys: {
    keyId: string;
    photographer: string;
    createdAt: string | null;
    createdByIdentity: string | null;
    lastUsedAt: string | null;
    revokedAt: string | null;
    revoked: boolean;
  }[];
}

async function newKey(photographer = name()): Promise<Created> {
  const res = await callFunction<Created>("createRelayKey", { photographer }, admin());
  expect(res.status, JSON.stringify(res.error)).toBe(200);
  minted.push(res.result!.keyId);
  return res.result!;
}

/** Active keys are capped, so a suite that left its own behind would start
 * failing after a few runs against one long-lived emulator. */
const minted: string[] = [];
afterAll(async () => {
  await Promise.all(minted.map((id) => adminDb().collection("relayKeys").doc(id).delete()));
});

async function preview(): Promise<string> {
  const color = `#${randomBytes(3).toString("hex")}`;
  const buf = await sharp({ create: { width: 800, height: 533, channels: 3, background: color } })
    .jpeg({ quality: 72 })
    .toBuffer();
  return buf.toString("base64");
}

async function cameraJpeg(): Promise<Buffer> {
  const color = `#${randomBytes(3).toString("hex")}`;
  return sharp({ create: { width: 1200, height: 800, channels: 3, background: color } })
    .jpeg({ quality: 85 })
    .withExif({ IFD0: { Make: "Nikon", Model: "Z 8" }, IFD2: { DateTimeOriginal: "2026:12:30 19:30:00" } })
    .toBuffer();
}

/** What the desktop relay sends. `photographer` is left out unless given. */
async function ingestAs(
  token: string,
  fields: Record<string, unknown> = {},
  { culled = false }: { culled?: boolean } = {}
) {
  return relay("/ingest", token, {
    json: {
      sha1: randomSha1(),
      filename: "DSC00001.JPG",
      taken_at: "2026-12-30T19:30:00",
      sharpness: culled ? 20 : 400,
      luma_mean: 118,
      clip_pct: 0.5,
      phash: "a5a5a5a5a5a5a5a5",
      ...(culled ? { culled: true, cull_reason: "soft" } : { proxy_b64: await preview() }),
      ...fields,
    },
  });
}

const shot = async (sha1: string) =>
  (await adminDb().collection("officialShots").doc(sha1).get()).data();
const keyDoc = async (keyId: string) =>
  (await adminDb().collection("relayKeys").doc(keyId).get()).data();

describe("relay keys — the admin callables", { timeout: 30_000 }, () => {
  it("are admin-only: refused signed out, and for a guest, photographer, DJ, coordinator and couple", async () => {
    const callers: (string | undefined)[] = [
      undefined,
      forgedToken(freshUid("guest")),
      forgedToken(freshUid("photog"), { role: "photographer", cameras: ["anil"] }),
      forgedToken(freshUid("dj"), { role: "dj" }),
      forgedToken(freshUid("coord"), { role: "coordinator" }),
      couple(),
    ];
    const { keyId } = await newKey();
    for (const token of callers) {
      for (const [fn, data] of [
        ["createRelayKey", { photographer: "anil" }],
        ["revokeRelayKey", { keyId }],
        ["listRelayKeys", {}],
      ] as const) {
        const res = await callFunction(fn, data, token);
        expect(res.error?.status, `${fn} as ${token ? "a role" : "signed out"}`).toBe(
          "PERMISSION_DENIED"
        );
      }
    }
    expect((await keyDoc(keyId))!.revokedAt).toBeNull();
  });

  it("returns a high-entropy key once and stores only its SHA-256", async () => {
    const photographer = name();
    const created = await newKey(photographer);
    const match = KEY_SHAPE.exec(created.key);
    expect(match).not.toBeNull();
    expect(match![1]).toBe(created.keyId);
    expect(created.photographer).toBe(photographer);

    const doc = (await keyDoc(created.keyId))!;
    expect(doc).toMatchObject({
      photographer,
      keyHash: sha256(created.key),
      createdByIdentity: "email:admin@example.com",
      revokedAt: null,
      lastUsedAt: null,
    });
    expect(typeof doc.createdBy).toBe("string");
    expect(doc.createdAt).toBeTruthy();
    const stored = JSON.stringify(doc);
    expect(stored).not.toContain(created.key);
    expect(stored).not.toContain(match![2]); // not even the secret half

    const again = await newKey(photographer); // a second laptop, or a rotation
    expect(again.key).not.toBe(created.key);
    expect(again.keyId).not.toBe(created.keyId);
  });

  it("lower-cases the name and refuses one that can't be a camera name", async () => {
    const upper = await callFunction<Created>("createRelayKey", { photographer: "  ANIL-2 " }, admin());
    expect(upper.result?.photographer).toBe("anil-2");
    minted.push(upper.result!.keyId);
    for (const photographer of ["", "anil kumar", "a".repeat(33), "anil_k", "../x", 42, null]) {
      const res = await callFunction("createRelayKey", { photographer }, admin());
      expect(res.error?.status, String(photographer)).toBe("INVALID_ARGUMENT");
    }
  });

  it("lists names, dates and status — never a hash or a key", async () => {
    const created = await newKey();
    const res = await callFunction<Listed>("listRelayKeys", {}, admin());
    expect(res.status).toBe(200);
    const entry = res.result!.keys.find((k) => k.keyId === created.keyId);
    expect(entry).toMatchObject({
      photographer: created.photographer,
      createdByIdentity: "email:admin@example.com",
      lastUsedAt: null,
      revokedAt: null,
      revoked: false,
    });
    expect(Date.parse(entry!.createdAt!)).not.toBeNaN();
    const everything = JSON.stringify(res.result);
    expect(everything).not.toContain("keyHash");
    expect(everything).not.toContain(sha256(created.key));
    expect(everything).not.toContain(created.key);
    for (const key of res.result!.keys) {
      expect(Object.keys(key).sort()).toEqual(
        ["createdAt", "createdByIdentity", "keyId", "lastUsedAt", "photographer", "revoked", "revokedAt"]
      );
    }
  });

  it("revokes once (idempotently) and refuses an unknown or malformed id", async () => {
    const { keyId } = await newKey();
    const first = await callFunction<{ already: boolean }>("revokeRelayKey", { keyId }, admin());
    expect(first.result?.already).toBe(false);
    const revokedAt = (await keyDoc(keyId))!.revokedAt;
    expect(revokedAt).toBeTruthy();
    const second = await callFunction<{ already: boolean }>("revokeRelayKey", { keyId }, admin());
    expect(second.result?.already).toBe(true);
    expect((await keyDoc(keyId))!.revokedAt).toEqual(revokedAt); // the first time stands

    const listed = await callFunction<Listed>("listRelayKeys", {}, admin());
    expect(listed.result!.keys.find((k) => k.keyId === keyId)?.revoked).toBe(true);

    expect((await callFunction("revokeRelayKey", { keyId: "A".repeat(20) }, admin())).error?.status).toBe(
      "NOT_FOUND"
    );
    for (const bad of ["short", "../relayKeys", 7, undefined]) {
      expect((await callFunction("revokeRelayKey", { keyId: bad }, admin())).error?.status).toBe(
        "INVALID_ARGUMENT"
      );
    }
  });
});

describe("relay — authenticated by a photographer's relay key", { timeout: 90_000 }, () => {
  it("answers /health with the key's photographer, and stamps lastUsedAt", async () => {
    const { key, keyId, photographer } = await newKey();
    const res = await relay("/health", key);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, photographer, keyId });
    const used = (await keyDoc(keyId))!.lastUsedAt;
    expect(used).toBeTruthy();
  });

  it("files every ingest under the key's photographer — the body needn't (and can't) say", async () => {
    const { key, photographer } = await newKey();
    const plain = randomSha1();
    expect((await ingestAs(key, { sha1: plain })).status).toBe(200);
    expect((await shot(plain))!.photographer).toBe(photographer);
    const same = randomSha1();
    expect((await ingestAs(key, { sha1: same, photographer }, { culled: true })).status).toBe(200);
    expect((await shot(same))).toMatchObject({ photographer, status: "culled" });
  });

  it("refuses a key that names another photographer, and stores nothing", async () => {
    const { key } = await newKey();
    const victim = name();
    for (const culled of [false, true]) {
      const sha1 = randomSha1();
      const res = await ingestAs(key, { sha1, photographer: victim }, { culled });
      expect(res.status).toBe(403);
      expect(await shot(sha1)).toBeUndefined();
    }
    const photographers = await adminDb().collection("officialPhotographers").doc(victim).get();
    expect(photographers.exists).toBe(false);
  });

  it("sees only its own wanted shots, and can't upload or rescue another photographer's", async () => {
    const a = await newKey();
    const b = await newKey();
    const [aOriginal, bOriginal] = [await cameraJpeg(), await cameraJpeg()];
    const [aSha, bSha] = [sha1Of(aOriginal), sha1Of(bOriginal)];
    expect((await ingestAs(a.key, { sha1: aSha })).status).toBe(200);
    expect((await ingestAs(b.key, { sha1: bSha })).status).toBe(200);
    const bCulled = randomSha1();
    expect((await ingestAs(b.key, { sha1: bCulled, taken_at: "2026-12-30T19:30:01" }, { culled: true })).status).toBe(200);
    const decided = await callFunction("decideOfficialShots", { approve: [aSha, bSha] }, couple());
    expect(decided.status).toBe(200);
    await callFunction("decideOfficialShots", { rescue: [bCulled] }, couple());

    const mine = (await relay("/wanted", a.key)).body.wanted as { sha1: string; photographer: string }[];
    expect(mine.map((w) => w.sha1)).toContain(aSha);
    expect(mine.some((w) => w.sha1 === bSha || w.sha1 === bCulled)).toBe(false);
    expect(new Set(mine.map((w) => w.photographer))).toEqual(new Set([a.photographer]));
    const theirs = (await relay("/wanted", b.key)).body.wanted as { sha1: string; kind: string }[];
    expect(theirs.map((w) => w.sha1)).toEqual(expect.arrayContaining([bSha, bCulled]));
    expect(theirs.some((w) => w.sha1 === aSha)).toBe(false);
    const all = (await relay("/wanted", TOKEN)).body.wanted as { sha1: string }[];
    expect(all.map((w) => w.sha1)).toEqual(expect.arrayContaining([aSha, bSha, bCulled]));

    // B's approved original, sent with A's key: refused, nothing changes.
    const stolen = await relay(`/original?sha1=${bSha}`, a.key, { body: bOriginal });
    expect(stolen.status).toBe(403);
    expect((await shot(bSha))!.status).toBe("approved");
    // A rescue preview for B's culled frame, from A's key: refused.
    const rescue = await ingestAs(a.key, { sha1: bCulled, taken_at: "2026-12-30T19:30:01" });
    expect(rescue.status).toBe(403);
    expect((await shot(bCulled))).toMatchObject({ status: "culled", previewWanted: true, proxyPath: null });

    // Each laptop's own: fine.
    const own = await relay(`/original?sha1=${aSha}`, a.key, { body: aOriginal });
    expect(own.status).toBe(200);
    expect((await shot(aSha))!.status).toBe("uploaded");
    const ownRescue = await ingestAs(b.key, { sha1: bCulled, taken_at: "2026-12-30T19:30:01" });
    expect(ownRescue.status).toBe(200);
    expect(ownRescue.body.rescued).toBe(true);
  });

  it("stops a revoked key on its very next request; the shared token still works", async () => {
    const { key, keyId } = await newKey();
    expect((await relay("/health", key)).status).toBe(200);
    expect((await callFunction("revokeRelayKey", { keyId }, admin())).status).toBe(200);
    expect((await relay("/health", key)).status).toBe(401);
    expect((await relay("/wanted", key)).status).toBe(401);
    expect((await ingestAs(key, {}, { culled: true })).status).toBe(401);
    expect((await relay("/health", TOKEN)).status).toBe(200);
  });

  it("refuses the right key id with the wrong secret, a malformed key, and a non-Bearer one", async () => {
    const { key, keyId } = await newKey();
    const wrongSecret = `srk_${keyId}_${"0".repeat(64)}`;
    const unknownId = key.replace(keyId, "Z".repeat(20));
    for (const token of [wrongSecret, unknownId, `${key}0`, key.toUpperCase(), key.slice(0, -1)]) {
      expect((await relay("/health", token)).status).toBe(401);
    }
    const basic = await fetch(`${RELAY_URL}/health`, { headers: { Authorization: `Basic ${key}` } });
    expect(basic.status).toBe(401);
    expect((await keyDoc(keyId))!.lastUsedAt).toBeNull(); // none of those counted as a use
  });

  it("keeps RELAY_TOKEN as break-glass: any photographer, named per request", async () => {
    const health = await relay("/health", TOKEN);
    expect(health.status).toBe(200);
    expect(health.body.photographer).toBeUndefined();
    const photographer = name();
    const sha1 = randomSha1();
    expect((await ingestAs(TOKEN, { sha1, photographer })).status).toBe(200);
    expect((await shot(sha1))!.photographer).toBe(photographer);
    // Without a key, the request must name the photographer.
    expect((await ingestAs(TOKEN, {})).status).toBe(400);
  });
});
