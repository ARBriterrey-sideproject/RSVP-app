/**
 * Official photographers: camera → on-site relay → review → gallery.
 * Spec §4.6 of docs/rekognition-face-search-setup.md, translated to this
 * stack; docs/face-search/Camera_Relay.md says what changed and why.
 *
 *   camera ──SFTP──▶ relay laptop (shorelines/relay/relay_agent.py)
 *     keeps every original on its own disk, sends a ~1600 px preview + scores
 *   ──POST /ingest──▶ `relay` (here): stores the preview, groups the burst,
 *     suggests the best frame → `officialShots/{sha1}`, status "proxy"
 *   ──review screen (/dashboard/review)──▶ `decideOfficialShots`
 *     approve → "approved" + a photoId; reject → "rejected" (never uploaded)
 *   ──GET /wanted, POST /original──▶ the relay sends approved originals only,
 *     saved to `gallery/official-{photographer}/{photoId}` → "uploaded"
 *   ──processGalleryPhoto (index.ts)──▶ the ordinary gallery pipeline, which
 *     auto-approves the photo when its camera time places it in an event.
 *
 * Review state lives in `officialShots`, never on `galleryPhotos`: guests can
 * read an approved gallery doc, and a rejected frame's scores and preview link
 * are nobody's business but the reviewer's. Rules: couple-rank read, no client
 * write. Previews live under `official-proxies/`, closed to every client and
 * served by download-token URL only, exactly like `gallery-derived/`.
 *
 * The relay holds one credential: a bearer token (`RELAY_TOKEN`). Bytes are
 * proxied through this function on purpose, so a venue laptop never holds a
 * service-account key that could write anywhere in the bucket.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  FieldValue,
  Timestamp,
  type DocumentData,
  type DocumentSnapshot,
  type QueryDocumentSnapshot,
} from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { HttpsError, onCall, onRequest, type Request } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { logger } from "firebase-functions/v2";
import type { Response } from "express";
import sharp from "sharp";
import { MAX_BURST_FRAMES, cameraTimeToDate, isPhash, joinsBurst, suggestForGroup } from "./culling";
import {
  ENFORCE_APP_CHECK,
  RANK,
  REGION,
  assert,
  db,
  rankOf,
  storageTokenUrl,
  type Bucket,
} from "./shared";

const SHOTS = "officialShots";
/** One doc per photographer: serialises their ingests and lists them for filters. */
const PHOTOGRAPHERS = "officialPhotographers";

/** A camera's SFTP account name becomes the slug (spec §4.6.2: photog1, photog2…). */
export const PHOTOGRAPHER_SLUG = /^[a-z0-9-]{1,32}$/;
const SHA1 = /^[0-9a-f]{40}$/;

/** Owner segment for an official original under `gallery/`. */
export const OFFICIAL_OWNER_PREFIX = "official-";

/** Spec: the preview is ~0.3–0.5 MB. Generous, but nowhere near an original. */
const MAX_PROXY_BYTES = 2 * 1024 * 1024;
const MAX_PROXY_EDGE = 2048;
/** The review grid shows many frames at once; the 1600 px preview is for zoom. */
const REVIEW_THUMB_EDGE = 360;
/** A 61 MP JPEG at camera quality is ~25–30 MB. Under Cloud Run's 32 MiB body cap. */
export const MAX_OFFICIAL_ORIGINAL_BYTES = 30 * 1024 * 1024;
/** One decide call; the review screen sends a page at a time. */
const MAX_DECIDE = 500;
const WANTED_PAGE = 200;

export const RELAY_SETTINGS_DEFAULTS = { autoApprove: false, afterMinutes: 60 } as const;
const AFTER_MINUTES_MIN = 10;
const AFTER_MINUTES_MAX = 720;

export type ShotStatus = "proxy" | "approved" | "uploaded" | "rejected";

/* ---------------------------------------------------------------- auth -- */

/**
 * Constant-time compare of the bearer token. Both sides are hashed first so
 * the comparison never depends on, or leaks, the expected token's length. A
 * missing or short secret fails closed: an unset RELAY_TOKEN must not mean
 * "anyone may write previews".
 */
export function relayTokenMatches(header: unknown, expected: string | undefined): boolean {
  if (!expected || expected.length < 24) return false;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const given = header.slice("Bearer ".length).trim();
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * The preview and review thumbnail's download tokens, derived from the shot's
 * sha1 under the relay secret rather than random. A relay that retries an
 * ingest whose first attempt is still running re-saves the same object, and a
 * random token would leave whichever doc write landed first pointing at a
 * token the second save replaced. Unguessable without the secret, like a
 * random one.
 */
function derivedToken(kind: "proxy" | "thumb", sha1: string): string {
  const hex = createHmac("sha256", process.env.RELAY_TOKEN ?? "")
    .update(`official-${kind}:${sha1}`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function savePrivateCopy(
  bucket: Bucket,
  path: string,
  data: Buffer,
  token: string
): Promise<string> {
  await bucket.file(path).save(data, {
    resumable: false,
    contentType: "image/jpeg",
    metadata: {
      cacheControl: "private, max-age=86400",
      metadata: { firebaseStorageDownloadTokens: token },
    },
  });
  return storageTokenUrl(bucket.name, path, token);
}

/** Same shape as the client's newPhotoId(): matches GALLERY_PHOTO_ID. */
function newPhotoId(): string {
  return `${Date.now().toString(36)}-${randomBytes(8).toString("hex")}`;
}

/** Names come off a camera card; keep them printable and short. */
function cleanFilename(value: unknown): string {
  const text = typeof value === "string" ? value : "";
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f/\\]+/g, "").trim().slice(0, 120);
  return clean || "photo.jpg";
}

function bounded(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new BadRequest(`${field} must be a number from ${min} to ${max}`);
  }
  return value;
}

class BadRequest extends Error {}

/* --------------------------------------------------------- relay routes -- */

interface IngestBody {
  sha1?: unknown;
  photographer?: unknown;
  filename?: unknown;
  taken_at?: unknown;
  sharpness?: unknown;
  luma_mean?: unknown;
  clip_pct?: unknown;
  phash?: unknown;
  proxy_b64?: unknown;
}

async function ingest(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as IngestBody;
  const sha1 = typeof body.sha1 === "string" ? body.sha1.toLowerCase() : "";
  if (!SHA1.test(sha1)) throw new BadRequest("sha1 must be 40 hex characters");
  const photographer = typeof body.photographer === "string" ? body.photographer : "";
  if (!PHOTOGRAPHER_SLUG.test(photographer)) {
    throw new BadRequest("photographer must be 1–32 of a-z, 0-9 and -");
  }
  const phash = typeof body.phash === "string" ? body.phash.toLowerCase() : "";
  if (!isPhash(phash)) throw new BadRequest("phash must be 16 hex characters");
  const sharpness = bounded(body.sharpness, "sharpness", 0, 1e7);
  const lumaMean = bounded(body.luma_mean, "luma_mean", 0, 255);
  const clipPct = bounded(body.clip_pct, "clip_pct", 0, 100);
  const takenAt =
    body.taken_at === null || body.taken_at === undefined ? null : cameraTimeToDate(body.taken_at);
  if (body.taken_at != null && takenAt === null) {
    throw new BadRequest("taken_at must be YYYY-MM-DDTHH:MM:SS camera time, or null");
  }
  if (typeof body.proxy_b64 !== "string" || body.proxy_b64.length === 0) {
    throw new BadRequest("proxy_b64 is required");
  }
  if (body.proxy_b64.length > Math.ceil((MAX_PROXY_BYTES * 4) / 3) + 4) {
    throw new BadRequest("the preview is too large");
  }

  const ref = db.collection(SHOTS).doc(sha1);
  const before = await ref.get();
  if (before.exists) {
    // A camera resend, a relay restart, a retry after a timeout: all harmless.
    res.status(200).json({ ok: true, duplicate: true, status: before.get("status") });
    return;
  }

  // Re-encoded, not stored as sent: whatever the relay's Pillow left in the
  // file (EXIF, GPS, a colour profile) stays out of the copy reviewers open.
  const raw = Buffer.from(body.proxy_b64, "base64");
  let proxy: Buffer;
  let thumb: Buffer;
  try {
    const meta = await sharp(raw).metadata();
    if (meta.format !== "jpeg") throw new Error("not a JPEG");
    if ((meta.width ?? 0) > MAX_PROXY_EDGE || (meta.height ?? 0) > MAX_PROXY_EDGE) {
      throw new Error("larger than a preview");
    }
    proxy = await sharp(raw).rotate().jpeg({ quality: 78, mozjpeg: true }).toBuffer();
    thumb = await sharp(proxy)
      .resize({ width: REVIEW_THUMB_EDGE, height: REVIEW_THUMB_EDGE, fit: "inside" })
      .jpeg({ quality: 70, mozjpeg: true })
      .toBuffer();
  } catch (error) {
    throw new BadRequest(`proxy_b64 is not a usable JPEG preview (${String(error)})`);
  }

  const bucket = getStorage().bucket();
  const proxyPath = `official-proxies/${sha1}.jpg`;
  const thumbPath = `official-proxies/${sha1}-thumb.jpg`;
  const [proxyUrl, thumbUrl] = await Promise.all([
    savePrivateCopy(bucket, proxyPath, proxy, derivedToken("proxy", sha1)),
    savePrivateCopy(bucket, thumbPath, thumb, derivedToken("thumb", sha1)),
  ]);

  const result = await db.runTransaction(async (tx) => {
    // Every ingest for this photographer reads and writes this doc, so their
    // ingests commit one at a time and a burst can't be split into two groups
    // by two relay threads racing to its first frame.
    const lockRef = db.collection(PHOTOGRAPHERS).doc(photographer);
    await tx.get(lockRef);
    const existing = await tx.get(ref);
    if (existing.exists) return { duplicate: true as const, status: existing.get("status") };

    // The neighbouring frames by camera time: the one just before, and the one
    // just after. The relay ingests a photographer's files in order, but a
    // retry or a restart can still deliver a burst's frames out of order, and
    // checking only the predecessor split such a burst into one group per
    // frame (seen in a dry run with two relay threads).
    const frameOf = (doc: QueryDocumentSnapshot) => {
      const t = doc.get("takenAt");
      return {
        takenAtMs: t instanceof Timestamp ? t.toMillis() : null,
        phash: String(doc.get("phash") ?? ""),
      };
    };
    const me = { takenAtMs: takenAt ? takenAt.getTime() : null, phash };
    const neighbour = async (direction: "before" | "after") => {
      if (!takenAt) return null;
      const snap = await tx.get(
        db
          .collection(SHOTS)
          .where("photographer", "==", photographer)
          .where("takenAt", direction === "before" ? "<=" : ">=", Timestamp.fromDate(takenAt))
          .orderBy("takenAt", direction === "before" ? "desc" : "asc")
          .limit(1)
      );
      const doc = snap.docs[0];
      const group = doc?.get("groupId");
      return doc && typeof group === "string" ? { doc, group } : null;
    };
    const prev = await neighbour("before");
    const next = await neighbour("after");
    const candidates = [
      prev && joinsBurst(frameOf(prev.doc), me) ? prev.group : null,
      next && joinsBurst(me, frameOf(next.doc)) ? next.group : null,
    ].filter((group): group is string => group !== null);

    let joinedGroup: string | null = null;
    let groupDocs: QueryDocumentSnapshot[] = [];
    for (const group of candidates) {
      const docs = (await tx.get(db.collection(SHOTS).where("groupId", "==", group))).docs;
      if (docs.length < MAX_BURST_FRAMES) {
        joinedGroup = group;
        groupDocs = docs;
        break;
      }
    }
    const joins = joinedGroup !== null;
    // Deterministic: a burst is named after its photographer and the first
    // frame that started it.
    const groupId = joinedGroup ?? `${photographer}-${sha1.slice(0, 12)}`;

    const members = [
      ...(joins ? groupDocs : []).map((doc) => ({
        id: doc.id,
        takenAtMs: (doc.get("takenAt") as Timestamp | null)?.toMillis?.() ?? 0,
        sharpness: Number(doc.get("sharpness")) || 0,
        lumaMean: Number(doc.get("lumaMean")),
        clipPct: Number(doc.get("clipPct")) || 0,
        doc: doc as DocumentSnapshot | null,
      })),
      {
        id: sha1,
        takenAtMs: takenAt?.getTime() ?? 0,
        sharpness,
        lumaMean,
        clipPct,
        doc: null,
      },
    ].sort((a, b) => a.takenAtMs - b.takenAtMs || a.id.localeCompare(b.id));
    const suggestions = new Map(suggestForGroup(members).map((s) => [s.id, s]));

    const mine = suggestions.get(sha1)!;
    tx.set(ref, {
      sha1,
      photographer,
      filename: cleanFilename(body.filename),
      takenAt: takenAt ? Timestamp.fromDate(takenAt) : null,
      proxyPath,
      proxyUrl,
      thumbPath,
      thumbUrl,
      sharpness,
      lumaMean,
      clipPct,
      phash,
      groupId,
      cullScore: mine.cullScore,
      suggested: mine.suggested,
      rejectReason: mine.rejectReason,
      status: "proxy" satisfies ShotStatus,
      reviewedBy: null,
      reviewedAt: null,
      photoId: null,
      createdAt: FieldValue.serverTimestamp(),
    });
    for (const member of members) {
      if (!member.doc) continue;
      const next = suggestions.get(member.id)!;
      if (
        member.doc.get("suggested") !== next.suggested ||
        member.doc.get("cullScore") !== next.cullScore ||
        member.doc.get("rejectReason") !== next.rejectReason
      ) {
        tx.update(member.doc.ref, {
          cullScore: next.cullScore,
          suggested: next.suggested,
          rejectReason: next.rejectReason,
        });
      }
    }
    tx.set(
      lockRef,
      {
        photographer,
        shots: FieldValue.increment(1),
        lastIngestAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return { duplicate: false as const, groupId, suggested: mine.suggested };
  });

  res.status(200).json({ ok: true, ...result });
}

async function wanted(res: Response): Promise<void> {
  const snap = await db
    .collection(SHOTS)
    .where("status", "==", "approved" satisfies ShotStatus)
    .orderBy("reviewedAt", "asc")
    .limit(WANTED_PAGE)
    .get();
  res.status(200).json({
    wanted: snap.docs.map((doc) => ({
      sha1: doc.id,
      photoId: doc.get("photoId"),
      photographer: doc.get("photographer"),
    })),
  });
}

async function original(req: Request, res: Response): Promise<void> {
  const sha1 = String(req.query.sha1 ?? "").toLowerCase();
  if (!SHA1.test(sha1)) throw new BadRequest("sha1 must be 40 hex characters");
  const bytes: Buffer | undefined = req.rawBody;
  if (!bytes || bytes.length === 0) throw new BadRequest("the body must be the JPEG itself");
  if (bytes.length > MAX_OFFICIAL_ORIGINAL_BYTES) {
    res.status(413).json({ error: "originals are limited to 30 MB" });
    return;
  }
  if (!(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) {
    throw new BadRequest("the body is not a JPEG");
  }
  // The relay names the file by its sha1 on disk; checking it here means a
  // mixed-up file can never be published under another shot's approval.
  if (createHash("sha1").update(bytes).digest("hex") !== sha1) {
    throw new BadRequest("the body does not match sha1");
  }

  const ref = db.collection(SHOTS).doc(sha1);
  const snap = await ref.get();
  if (!snap.exists) {
    res.status(404).json({ error: "no such shot" });
    return;
  }
  const status = snap.get("status") as ShotStatus;
  if (status === "uploaded") {
    res.status(200).json({ ok: true, already: true, photoId: snap.get("photoId") });
    return;
  }
  if (status !== "approved") {
    res.status(409).json({ error: `shot is ${status}, not approved` });
    return;
  }
  const photographer = String(snap.get("photographer"));
  const photoId = String(snap.get("photoId"));
  const path = `gallery/${OFFICIAL_OWNER_PREFIX}${photographer}/${photoId}`;

  // Saving fires processGalleryPhoto. If this function dies before the update
  // below, the relay retries; the second save fires the trigger again, which
  // returns early because the gallery doc has already left `processing`.
  await getStorage()
    .bucket()
    .file(path)
    .save(bytes, {
      resumable: false,
      contentType: "image/jpeg",
      metadata: { metadata: { officialSha1: sha1, photographer } },
    });
  await ref.update({
    status: "uploaded" satisfies ShotStatus,
    originalPath: path,
    originalBytes: bytes.length,
    uploadedAt: FieldValue.serverTimestamp(),
  });
  res.status(200).json({ ok: true, photoId });
}

/**
 * The relay's whole API. `invoker: "public"` lets the request reach the code;
 * the bearer token is the gate, checked before any route. App Check doesn't
 * apply to a laptop script.
 *
 *   GET  /health                    token check, nothing else
 *   POST /ingest                    JSON: metadata + base64 preview; idempotent by sha1
 *   GET  /wanted                    approved shots whose originals are still on the relay
 *   POST /original?sha1=<sha1>      raw JPEG body, ≤ 30 MB
 */
export const relay = onRequest(
  {
    region: REGION,
    invoker: "public",
    secrets: ["RELAY_TOKEN"],
    memory: "1GiB",
    timeoutSeconds: 120,
    maxInstances: 5,
    concurrency: 8,
  },
  async (req, res) => {
    if (!relayTokenMatches(req.get("authorization"), process.env.RELAY_TOKEN)) {
      res.set("WWW-Authenticate", "Bearer").status(401).json({ error: "unauthorized" });
      return;
    }
    res.set("Cache-Control", "no-store");
    const route = `${req.method} ${req.path.replace(/\/+$/, "") || "/"}`;
    try {
      switch (route) {
        case "GET /health":
          res.status(200).json({ ok: true, time: new Date().toISOString() });
          return;
        case "POST /ingest":
          await ingest(req, res);
          return;
        case "GET /wanted":
          await wanted(res);
          return;
        case "POST /original":
          await original(req, res);
          return;
        default:
          res.status(404).json({ error: `no route ${route}` });
      }
    } catch (error) {
      if (error instanceof BadRequest) {
        res.status(400).json({ error: error.message });
        return;
      }
      logger.error("relay request failed", { route, error: String(error) });
      res.status(500).json({ error: "internal" });
    }
  }
);

/* ------------------------------------------------------------ decisions -- */

/**
 * Approve or reject shots that are still `proxy`; anything already decided is
 * skipped, so the review screen, a second reviewer and the night-time
 * auto-approve can't overturn each other. Approval assigns the photoId the
 * original will be published under.
 */
export async function decideShots(
  approve: readonly string[],
  reject: readonly string[],
  reviewer: string
): Promise<{ approved: number; rejected: number; skipped: number }> {
  const work = [
    ...approve.map((sha1) => ({ sha1, to: "approved" as const })),
    ...reject.map((sha1) => ({ sha1, to: "rejected" as const })),
  ];
  const totals = { approved: 0, rejected: 0, skipped: 0 };
  for (let i = 0; i < work.length; i += 100) {
    const chunk = work.slice(i, i + 100);
    const counted = await db.runTransaction(async (tx) => {
      const snaps = await tx.getAll(...chunk.map((item) => db.collection(SHOTS).doc(item.sha1)));
      const local = { approved: 0, rejected: 0, skipped: 0 };
      snaps.forEach((snap, index) => {
        const { to } = chunk[index];
        if (!snap.exists || snap.get("status") !== "proxy") {
          local.skipped += 1;
          return;
        }
        tx.update(snap.ref, {
          status: to,
          reviewedBy: reviewer,
          reviewedAt: FieldValue.serverTimestamp(),
          ...(to === "approved" ? { photoId: newPhotoId() } : {}),
        });
        local[to] += 1;
      });
      return local;
    });
    totals.approved += counted.approved;
    totals.rejected += counted.rejected;
    totals.skipped += counted.skipped;
  }
  return totals;
}

function assertCouple(role: unknown): void {
  // manageGallery = couple (2), as for moderateGalleryPhoto. The spec says
  // admin; decision D4 put gallery moderation at couple rank. Keep in sync
  // with CAPABILITIES in src/lib/auth/roles.ts.
  if (rankOf(role) < RANK.couple) {
    throw new HttpsError("permission-denied", "Only the couple can review photographers' shots.");
  }
}

function sha1List(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  assert(Array.isArray(value), `${field} must be a list`);
  const list = value as unknown[];
  assert(list.length <= MAX_DECIDE, `${field} can hold at most ${MAX_DECIDE} shots`);
  const out = new Set<string>();
  for (const item of list) {
    assert(typeof item === "string" && SHA1.test(item), `${field} holds an invalid shot id`);
    out.add(item as string);
  }
  return [...out];
}

export const decideOfficialShots = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    assertCouple(request.auth?.token.role);
    const { approve, reject } = (request.data ?? {}) as { approve?: unknown; reject?: unknown };
    const approveList = sha1List(approve, "approve");
    const rejectList = sha1List(reject, "reject");
    assert(approveList.length + rejectList.length > 0, "Nothing to decide.");
    const both = new Set(approveList);
    assert(
      !rejectList.some((sha1) => both.has(sha1)),
      "A shot can't be approved and rejected at once."
    );
    const result = await decideShots(approveList, rejectList, request.auth!.uid);
    logger.info("official shots decided", { uid: request.auth?.uid, ...result });
    return result;
  }
);

/* ------------------------------------------------------ night auto-approve -- */

/**
 * Its own document, not `config/live`: nothing on a guest page reads it, and
 * the overlay's callable belongs to the schedule. Couple-readable in the rules
 * so the review screen can show the switch.
 */
export const updateRelaySettings = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    assertCouple(request.auth?.token.role);
    const { autoApprove, afterMinutes } = (request.data ?? {}) as {
      autoApprove?: unknown;
      afterMinutes?: unknown;
    };
    assert(
      autoApprove !== undefined || afterMinutes !== undefined,
      "Nothing to change."
    );
    assert(
      autoApprove === undefined || typeof autoApprove === "boolean",
      "autoApprove must be true or false"
    );
    assert(
      afterMinutes === undefined ||
        (typeof afterMinutes === "number" &&
          Number.isInteger(afterMinutes) &&
          afterMinutes >= AFTER_MINUTES_MIN &&
          afterMinutes <= AFTER_MINUTES_MAX),
      `afterMinutes must be a whole number from ${AFTER_MINUTES_MIN} to ${AFTER_MINUTES_MAX}`
    );
    await db
      .collection("config")
      .doc("relay")
      .set(
        {
          ...(autoApprove !== undefined ? { autoApprove } : {}),
          ...(afterMinutes !== undefined ? { afterMinutes } : {}),
          updatedAt: FieldValue.serverTimestamp(),
          updatedBy: request.auth!.uid,
        },
        { merge: true }
      );
    return { ok: true };
  }
);

export async function readRelaySettings(): Promise<{ autoApprove: boolean; afterMinutes: number }> {
  const data: DocumentData = (await db.collection("config").doc("relay").get()).data() ?? {};
  return {
    autoApprove: data.autoApprove === true,
    afterMinutes:
      typeof data.afterMinutes === "number" && data.afterMinutes >= AFTER_MINUTES_MIN
        ? data.afterMinutes
        : RELAY_SETTINGS_DEFAULTS.afterMinutes,
  };
}

/**
 * Spec §4.6.7: when nobody is reviewing (overnight), approve each burst's
 * suggested best frame once it has waited N minutes, so guests still see
 * photos in the morning. Off by default. Only `proxy` shots are touched, so a
 * reviewer's decision always stands. Same rule as `dueForAutoApprove` in
 * culling.ts.
 */
export const autoApproveOfficialShots = onSchedule(
  { schedule: "every 10 minutes", region: REGION, timeZone: "Asia/Kolkata", timeoutSeconds: 300 },
  async () => {
    const settings = await readRelaySettings();
    if (!settings.autoApprove) return;
    const cutoff = Timestamp.fromMillis(Date.now() - settings.afterMinutes * 60_000);
    let total = 0;
    for (let round = 0; round < 10; round += 1) {
      const snap = await db
        .collection(SHOTS)
        .where("status", "==", "proxy" satisfies ShotStatus)
        .where("suggested", "==", "best")
        .where("createdAt", "<=", cutoff)
        .orderBy("createdAt", "asc")
        .limit(MAX_DECIDE)
        .get();
      if (snap.empty) break;
      const { approved } = await decideShots(snap.docs.map((d) => d.id), [], "auto-approve");
      total += approved;
      if (snap.size < MAX_DECIDE || approved === 0) break;
    }
    if (total) logger.info("official shots auto-approved", { total, ...settings });
  }
);

/* ------------------------------------------------ the gallery's side of it -- */

/**
 * Whether `gallery/{ownerUid}/{photoId}` is an official original this module
 * published, for processGalleryPhoto. The path prefix alone is not trusted:
 * storage.rules already refuse a client an `official-` folder, and this also
 * requires the approved shot that named this photoId.
 */
export async function officialUploadFor(
  ownerUid: string,
  photoId: string
): Promise<{ photographer: string; sha1: string } | null> {
  if (!ownerUid.startsWith(OFFICIAL_OWNER_PREFIX)) return null;
  const photographer = ownerUid.slice(OFFICIAL_OWNER_PREFIX.length);
  if (!PHOTOGRAPHER_SLUG.test(photographer)) return null;
  const snap = await db.collection(SHOTS).where("photoId", "==", photoId).limit(1).get();
  const shot = snap.docs[0];
  if (!shot) return null;
  if (shot.get("photographer") !== photographer) return null;
  if (!["approved", "uploaded"].includes(shot.get("status"))) return null;
  return { photographer, sha1: shot.id };
}
