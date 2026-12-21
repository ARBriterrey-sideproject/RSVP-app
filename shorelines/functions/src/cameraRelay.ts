/**
 * Official photographers: camera → on-site relay → review → gallery.
 * Spec §4.6 of docs/rekognition-face-search-setup.md, translated to this
 * stack; docs/face-search/Camera_Relay.md says what changed and why.
 *
 *   camera ──FTP──▶ the photographer's own laptop (shorelines/relay/
 *     shorelines_relay.py; on an organiser-run Linux box, SFTP + relay_agent.py)
 *     keeps every original on its own disk, scores every frame, and sends a
 *     ~1600 px preview + scores — or, for a frame it scores as a likely
 *     reject, the scores alone (status "culled": no pixels leave the laptop)
 *   ──POST /ingest──▶ `relay` (here): stores the preview, groups the burst,
 *     suggests its keepers → `officialShots/{sha1}`, status "proxy"
 *   ──review screen (/dashboard/review)──▶ `decideOfficialShots`
 *     ticked frames → "approved" + a photoId; unticked → "kept_in_burst"
 *     (still reviewable, never uploaded unless picked later); bin → "binned"
 *     (restorable); reopen/keep/restore undo any of it; rescue asks the
 *     laptop for a culled frame's preview
 *   ──GET /wanted, POST /original──▶ the relay sends approved originals only,
 *     saved to `gallery/official-{photographer}/{photoId}` → "uploaded"
 *   ──processGalleryPhoto (index.ts)──▶ the ordinary gallery pipeline, which
 *     auto-approves the photo when its camera time places it in an event.
 *
 * Nothing here deletes a frame. The only delete is the retention script
 * (functions/scripts/purge-rejected-shots.mjs), and it touches "binned" only.
 *
 * Review state lives in `officialShots`, never on `galleryPhotos`: guests can
 * read an approved gallery doc, and a binned frame's scores and preview link
 * are nobody's business but the reviewer's. Rules: reviewer-rank read (the
 * `photographer` role and up), no client write. Previews live under
 * `official-proxies/`, closed to every client and served by download-token
 * URL only, exactly like `gallery-derived/`.
 *
 * A relay laptop holds one credential: a bearer secret. On a photographer's
 * own laptop that is their revocable relay key (relayKeys.ts), and the
 * photographer comes from the key; on an organiser-run machine it may be the
 * shared `RELAY_TOKEN` (break-glass). Bytes are proxied through this function
 * on purpose, so no laptop ever holds a service-account key that could write
 * anywhere in the bucket.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  FieldPath,
  FieldValue,
  Timestamp,
  type DocumentData,
  type DocumentReference,
  type DocumentSnapshot,
  type Query,
  type QueryDocumentSnapshot,
  type Transaction,
} from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { HttpsError, onCall, onRequest, type Request } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { logger } from "firebase-functions/v2";
import type { Response } from "express";
import sharp from "sharp";
import {
  HHMM,
  MAX_BURST_FRAMES,
  cameraTimeToDate,
  inNightWindow,
  isKeeper,
  isPhash,
  isRejectReason,
  joinsBurst,
  suggestForGroup,
  type AutoApproveSettings,
  type RejectReason,
} from "./culling";
import {
  ENFORCE_APP_CHECK,
  RANK,
  REGION,
  assert,
  camerasOf,
  db,
  rankOf,
  isPhotographer,
  rotateDownloadToken,
  storageTokenUrl,
  type Bucket,
} from "./shared";
import { relayKeyFrom } from "./relayKeys";

const SHOTS = "officialShots";
/** One doc per photographer: serialises their ingests and lists them for filters. */
const PHOTOGRAPHERS = "officialPhotographers";

/**
 * The photographer's name on every shot: from their relay key, or on an
 * organiser-run relay the camera account's folder (spec §4.6.2: photog1…).
 */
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
const MB = 1024 * 1024;
/**
 * Editable photo limits live in config/photoLimits. The ceilings are not
 * editable: storage.rules cap a guest upload at 25 MB (rules can't read
 * config) and the relay's HTTP body can't exceed ~32 MB.
 */
export const PHOTO_LIMITS_DEFAULTS = { maxPerUploader: 500, maxOriginalMb: 25, maxOfficialMb: 30 };
export const PHOTO_LIMITS_CEILING = { maxPerUploader: 5000, maxOriginalMb: 25, maxOfficialMb: 30 };
export interface PhotoLimits {
  maxPerUploader: number;
  maxOriginalMb: number;
  maxOfficialMb: number;
}
/** One decide call; the review screen sends a page at a time. */
const MAX_DECIDE = 500;
const WANTED_PAGE = 200;

/**
 * On by default since the 9 Dec revision (it was off): at night nobody is
 * reviewing, and guests should still wake up to photos. Only inside the night
 * window, only after an hour unreviewed, and every auto decision is undoable.
 */
export const RELAY_SETTINGS_DEFAULTS: AutoApproveSettings = {
  autoApprove: true,
  afterMinutes: 60,
  nightStart: "22:00",
  nightEnd: "07:00",
};
const AFTER_MINUTES_MIN = 10;
const AFTER_MINUTES_MAX = 720;
const DISPLAY_NAME_MAX = 60;

/**
 * proxy          waiting for review, preview on the server
 * culled         scored a likely reject on the laptop: numbers only, no preview
 *                (a "Rescue" sets previewWanted and the laptop sends one)
 * kept_in_burst  not ticked when its burst was decided: stays reviewable, no
 *                original uploaded unless it is picked later
 * approved       ticked; its original is wanted from the laptop
 * uploaded       the original is in the gallery
 * binned         explicitly binned; restorable, the only state purged later
 */
export type ShotStatus =
  | "proxy"
  | "culled"
  | "kept_in_burst"
  | "approved"
  | "uploaded"
  | "binned";

export const DECIDE_ACTIONS = ["approve", "keep", "bin", "restore", "reopen", "rescue"] as const;
export type DecideAction = (typeof DECIDE_ACTIONS)[number];

/** Which states each action moves a shot out of. Anything else is skipped. */
const ACTION_FROM: Record<DecideAction, readonly ShotStatus[]> = {
  approve: ["proxy", "kept_in_burst"],
  keep: ["proxy", "approved", "uploaded"],
  bin: ["proxy", "kept_in_burst", "culled"],
  restore: ["binned"],
  reopen: ["kept_in_burst", "approved", "uploaded"],
  rescue: ["culled"],
};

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
 * Who is calling the relay. `token`: the shared RELAY_TOKEN, an organiser-run
 * relay that may post for any photographer (named in each request). `key`: one
 * photographer's laptop, which may only ever act as the photographer on its
 * key — whatever the request says.
 */
export type RelayCaller = { kind: "token" } | { kind: "key"; keyId: string; photographer: string };

export async function relayCallerFrom(header: unknown): Promise<RelayCaller | null> {
  if (relayTokenMatches(header, process.env.RELAY_TOKEN)) return { kind: "token" };
  const key = await relayKeyFrom(header);
  return key ? { kind: "key", ...key } : null;
}

/**
 * The preview and review thumbnail's download tokens, derived from the shot's
 * owner and sha1 under the relay secret rather than random. A relay that retries an
 * ingest whose first attempt is still running re-saves the same object, and a
 * random token would leave whichever doc write landed first pointing at a
 * token the second save replaced. Unguessable without the secret, like a
 * random one.
 */
function derivedToken(kind: "proxy" | "thumb", objectPath: string): string {
  const hex = createHmac("sha256", process.env.RELAY_TOKEN ?? "")
    .update(`official-${kind}:${objectPath}`)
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
/** A relay key acting outside its own photographer's shots. */
class Forbidden extends Error {}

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
  /** The laptop scored this frame a likely reject and kept its pixels. */
  culled?: unknown;
  cull_reason?: unknown;
}

/** One frame of a burst, as the suggestion needs it. */
interface Member {
  id: string;
  takenAtMs: number;
  sharpness: number;
  lumaMean: number;
  clipPct: number;
  phash: string;
  culled: boolean;
  cullReason: RejectReason | null;
  doc: DocumentSnapshot | null;
}

/**
 * A frame with no preview on the server is a culled one, whatever its status
 * (a culled frame can be binned and restored): the suggestion must never make
 * a frame nobody can see a keeper.
 */
function memberOf(doc: DocumentSnapshot, overrides: Partial<Member> = {}): Member {
  const reason = doc.get("cullReason");
  return {
    id: doc.id,
    takenAtMs: (doc.get("takenAt") as Timestamp | null)?.toMillis?.() ?? 0,
    sharpness: Number(doc.get("sharpness")) || 0,
    lumaMean: Number(doc.get("lumaMean")),
    clipPct: Number(doc.get("clipPct")) || 0,
    phash: String(doc.get("phash") ?? ""),
    culled: typeof doc.get("proxyPath") !== "string",
    cullReason: isRejectReason(reason) ? reason : null,
    doc,
    ...overrides,
  };
}

/**
 * Re-ranks a burst and writes every changed suggestion. Returns the
 * suggestion for `focus` (a frame whose doc is written by the caller).
 */
function resuggest(
  tx: Transaction,
  members: Member[],
  focus: string
): { cullScore: number; suggested: string; rejectReason: RejectReason | null } {
  members.sort((a, b) => a.takenAtMs - b.takenAtMs || a.id.localeCompare(b.id));
  const suggestions = new Map(suggestForGroup(members).map((s) => [s.id, s]));
  for (const member of members) {
    if (!member.doc || member.id === focus) continue;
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
  const mine = suggestions.get(focus)!;
  return { cullScore: mine.cullScore, suggested: mine.suggested, rejectReason: mine.rejectReason };
}

/** Re-encodes the relay's preview and makes the review thumbnail. */
async function previewCopies(b64: string): Promise<{ proxy: Buffer; thumb: Buffer }> {
  // Re-encoded, not stored as sent: whatever the relay's Pillow left in the
  // file (EXIF, GPS, a colour profile) stays out of the copy reviewers open.
  const raw = Buffer.from(b64, "base64");
  try {
    const meta = await sharp(raw).metadata();
    if (meta.format !== "jpeg") throw new Error("not a JPEG");
    if ((meta.width ?? 0) > MAX_PROXY_EDGE || (meta.height ?? 0) > MAX_PROXY_EDGE) {
      throw new Error("larger than a preview");
    }
    const proxy = await sharp(raw).rotate().jpeg({ quality: 78, mozjpeg: true }).toBuffer();
    const thumb = await sharp(proxy)
      .resize({ width: REVIEW_THUMB_EDGE, height: REVIEW_THUMB_EDGE, fit: "inside" })
      .jpeg({ quality: 70, mozjpeg: true })
      .toBuffer();
    return { proxy, thumb };
  } catch (error) {
    throw new BadRequest(`proxy_b64 is not a usable JPEG preview (${String(error)})`);
  }
}

async function savePreview(
  photographer: string,
  sha1: string,
  b64: string
): Promise<{ proxyPath: string; proxyUrl: string; thumbPath: string; thumbUrl: string }> {
  const { proxy, thumb } = await previewCopies(b64);
  const bucket = getStorage().bucket();
  // Storage writes precede the Firestore commit. Racing owners must never
  // share an object or download token, even when claiming the same sha1.
  const proxyPath = `official-proxies/${photographer}/${sha1}.jpg`;
  const thumbPath = `official-proxies/${photographer}/${sha1}-thumb.jpg`;
  const [proxyUrl, thumbUrl] = await Promise.all([
    savePrivateCopy(bucket, proxyPath, proxy, derivedToken("proxy", proxyPath)),
    savePrivateCopy(bucket, thumbPath, thumb, derivedToken("thumb", thumbPath)),
  ]);
  return { proxyPath, proxyUrl, thumbPath, thumbUrl };
}

async function ingest(req: Request, res: Response, caller: RelayCaller): Promise<void> {
  const body = (req.body ?? {}) as IngestBody;
  const sha1 = typeof body.sha1 === "string" ? body.sha1.toLowerCase() : "";
  if (!SHA1.test(sha1)) throw new BadRequest("sha1 must be 40 hex characters");
  let photographer: string;
  if (caller.kind === "key") {
    // The key names the photographer. The desktop relay leaves the name out;
    // a body that gives one may repeat the key's but never name someone else.
    if (body.photographer != null && body.photographer !== caller.photographer) {
      throw new Forbidden(`this relay key belongs to ${caller.photographer}`);
    }
    photographer = caller.photographer;
  } else {
    photographer = typeof body.photographer === "string" ? body.photographer : "";
    if (!PHOTOGRAPHER_SLUG.test(photographer)) {
      throw new BadRequest("photographer must be 1–32 of a-z, 0-9 and -");
    }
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
  if (body.culled !== undefined && typeof body.culled !== "boolean") {
    throw new BadRequest("culled must be true or false");
  }
  const culled = body.culled === true;
  const hasPreview = body.proxy_b64 !== undefined && body.proxy_b64 !== null;
  let cullReason: RejectReason | null = null;
  if (culled) {
    // The point of culling on the laptop is that these pixels never leave it.
    if (hasPreview) throw new BadRequest("a culled frame carries no preview");
    if (!isRejectReason(body.cull_reason)) {
      throw new BadRequest("cull_reason must be soft or exposure");
    }
    cullReason = body.cull_reason;
  } else {
    if (typeof body.proxy_b64 !== "string" || body.proxy_b64.length === 0) {
      throw new BadRequest("proxy_b64 is required unless the frame is culled");
    }
    if (body.proxy_b64.length > Math.ceil((MAX_PROXY_BYTES * 4) / 3) + 4) {
      throw new BadRequest("the preview is too large");
    }
  }

  const ref = db.collection(SHOTS).doc(sha1);
  const before = await ref.get();
  if (before.exists) {
    if (caller.kind === "key" && before.get("photographer") !== caller.photographer) {
      // Not theirs: no rescue preview onto it, and not even its status.
      throw new Forbidden("that shot belongs to another photographer");
    }
    if (!culled && typeof before.get("proxyPath") !== "string") {
      // A culled frame's preview arriving after a reviewer pressed Rescue.
      await rescued(ref, String(before.get("photographer")), sha1, body.proxy_b64 as string, res);
      return;
    }
    // A camera resend, a relay restart, a retry after a timeout: all harmless.
    res.status(200).json({ ok: true, duplicate: true, status: before.get("status") });
    return;
  }

  const preview = culled ? null : await savePreview(photographer, sha1, body.proxy_b64 as string);

  const result = await db.runTransaction(async (tx) => {
    // Every ingest for this photographer reads and writes this doc, so their
    // ingests commit one at a time and a burst can't be split into two groups
    // by two relay threads racing to its first frame.
    const lockRef = db.collection(PHOTOGRAPHERS).doc(photographer);
    const lock = await tx.get(lockRef);
    const existing = await tx.get(ref);
    if (existing.exists && caller.kind === "key" && existing.get("photographer") !== photographer) {
      throw new Forbidden("that shot belongs to another photographer");
    }
    if (existing.exists) return { duplicate: true as const, status: existing.get("status") };

    // The neighbouring frames by camera time: the one just before, and the one
    // just after. The relay ingests a photographer's files in order, but a
    // retry or a restart can still deliver a burst's frames out of order, and
    // checking only the predecessor split such a burst into one group per
    // frame (seen in a dry run with two relay threads). Culled frames take
    // part like any other: they have a time and a pHash, which is all
    // grouping needs, so a culled frame still shows up inside its burst.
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
    // Deterministic: a burst is named after its photographer and the first
    // frame that started it.
    const groupId = joinedGroup ?? `${photographer}-${sha1.slice(0, 12)}`;

    const members: Member[] = [
      ...groupDocs.map((doc) => memberOf(doc)),
      {
        id: sha1,
        takenAtMs: takenAt?.getTime() ?? 0,
        sharpness,
        lumaMean,
        clipPct,
        phash,
        culled,
        cullReason,
        doc: null,
      },
    ];
    const mine = resuggest(tx, members, sha1);

    tx.set(ref, {
      sha1,
      photographer,
      filename: cleanFilename(body.filename),
      takenAt: takenAt ? Timestamp.fromDate(takenAt) : null,
      proxyPath: preview?.proxyPath ?? null,
      proxyUrl: preview?.proxyUrl ?? null,
      thumbPath: preview?.thumbPath ?? null,
      thumbUrl: preview?.thumbUrl ?? null,
      sharpness,
      lumaMean,
      clipPct,
      phash,
      groupId,
      cullScore: mine.cullScore,
      suggested: mine.suggested,
      rejectReason: mine.rejectReason,
      cullReason,
      previewWanted: false,
      status: (culled ? "culled" : "proxy") satisfies ShotStatus,
      reviewedBy: null,
      reviewedAt: null,
      decidedBy: null,
      photoId: null,
      createdAt: FieldValue.serverTimestamp(),
    });
    tx.set(
      lockRef,
      {
        photographer,
        shots: FieldValue.increment(1),
        lastIngestAt: FieldValue.serverTimestamp(),
        // The gallery credits official photos "by <displayName>"; until the
        // couple name the photographer, the key's (or folder's) name stands in.
        ...(typeof lock.get("displayName") === "string" ? {} : { displayName: photographer }),
      },
      { merge: true }
    );
    return { duplicate: false as const, groupId, suggested: mine.suggested, culled };
  });

  res.status(200).json({ ok: true, ...result });
}

/**
 * A rescued frame's preview: attach it, and from then on the frame is like
 * any other. A culled frame goes back into the review queue; one that was
 * binned while culled stays in the bin, but would now restore to the queue.
 * The burst is re-ranked, since a frame it could not see before may be its
 * best. Idempotent: a second copy finds the preview already there.
 */
async function rescued(
  ref: DocumentReference,
  photographer: string,
  sha1: string,
  b64: string,
  res: Response
): Promise<void> {
  const preview = await savePreview(photographer, sha1, b64);
  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.get("photographer") !== photographer) {
      throw new Forbidden("that shot belongs to another photographer");
    }
    if (typeof snap.get("proxyPath") === "string") {
      return { duplicate: true as const, status: snap.get("status") as ShotStatus };
    }
    const groupId = String(snap.get("groupId") ?? "");
    const groupDocs = groupId
      ? (await tx.get(db.collection(SHOTS).where("groupId", "==", groupId))).docs
      : [snap as QueryDocumentSnapshot];
    const members = groupDocs.map((doc) =>
      doc.id === sha1 ? memberOf(doc, { culled: false, doc: null }) : memberOf(doc)
    );
    if (!members.some((m) => m.id === sha1)) members.push(memberOf(snap, { culled: false, doc: null }));
    const mine = resuggest(tx, members, sha1);
    const status = snap.get("status") as ShotStatus;
    const nextStatus: ShotStatus = status === "culled" ? "proxy" : status;
    tx.update(ref, {
      ...preview,
      previewWanted: false,
      rescuedAt: FieldValue.serverTimestamp(),
      status: nextStatus,
      ...(status === "binned" && snap.get("binnedFrom") === "culled" ? { binnedFrom: "proxy" } : {}),
      cullScore: mine.cullScore,
      suggested: mine.suggested,
      rejectReason: mine.rejectReason,
    });
    return { duplicate: false as const, status: nextStatus };
  });
  res.status(200).json({ ok: true, rescued: !result.duplicate, ...result });
}

/**
 * What the laptop should send next. Previews first: a reviewer pressed
 * Rescue and is waiting to see the frame. Then approved originals, oldest
 * approval first. An old agent that predates `kind` only ever sees originals,
 * because it never culls and so nothing can be rescued.
 *
 * A photographer's laptop (relay key) is asked only for its own shots: it
 * has no one else's originals, and needn't learn they exist. The shared
 * token still sees everything.
 */
async function wanted(req: Request, res: Response, caller: RelayCaller): Promise<void> {
  const mine = (query: Query): Query =>
    caller.kind === "key" ? query.where("photographer", "==", caller.photographer) : query;
  let approved = mine(db.collection(SHOTS).where("status", "==", "approved" satisfies ShotStatus))
    .orderBy("reviewedAt", "asc")
    .orderBy(FieldPath.documentId(), "asc");
  // Include the tie-breaker and full timestamp. The previous page may already
  // have uploaded, or been withdrawn, by the time the laptop polls again.
  if (req.query.after !== undefined) {
    const match = /^(\d{1,12}):(\d{1,9}):([a-f0-9]{40})$/.exec(String(req.query.after));
    if (!match || Number(match[1]) > 253402300799) throw new BadRequest("invalid wanted cursor");
    approved = approved.startAfter(new Timestamp(Number(match[1]), Number(match[2])), match[3]);
  }
  const [previews, originals] = await Promise.all([
    mine(
      db
        .collection(SHOTS)
        .where("status", "==", "culled" satisfies ShotStatus)
        .where("previewWanted", "==", true)
    )
      .limit(WANTED_PAGE)
      .get(),
    approved.limit(WANTED_PAGE).get(),
  ]);
  const last = originals.docs[WANTED_PAGE - 1];
  const at = last?.get("reviewedAt") as Timestamp | undefined;
  res.status(200).json({
    next: at ? `${at.seconds}:${at.nanoseconds}:${last.id}` : null,
    wanted: [
      ...previews.docs.map((doc) => ({
        kind: "preview",
        sha1: doc.id,
        photographer: doc.get("photographer"),
      })),
      ...originals.docs.map((doc) => ({
        kind: "original",
        sha1: doc.id,
        photoId: doc.get("photoId"),
        photographer: doc.get("photographer"),
      })),
    ],
  });
}

async function original(req: Request, res: Response, caller: RelayCaller): Promise<void> {
  const sha1 = String(req.query.sha1 ?? "").toLowerCase();
  if (!SHA1.test(sha1)) throw new BadRequest("sha1 must be 40 hex characters");
  const bytes: Buffer | undefined = req.rawBody;
  if (!bytes || bytes.length === 0) throw new BadRequest("the body must be the JPEG itself");
  const { maxOfficialMb } = await readPhotoLimits();
  if (bytes.length > maxOfficialMb * MB) {
    res.status(413).json({ error: `originals are limited to ${maxOfficialMb} MB` });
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
  if (caller.kind === "key" && snap.get("photographer") !== caller.photographer) {
    throw new Forbidden("that shot belongs to another photographer");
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
  // A reviewer may have un-approved the shot while the bytes were in flight.
  // The original is kept either way (originalPath), so a later approval finds
  // it instead of asking the laptop again; only an approved shot becomes
  // "uploaded".
  const landed = await db.runTransaction(async (tx) => {
    const now = await tx.get(ref);
    const still = now.get("status") === "approved" && now.get("photoId") === photoId;
    tx.update(ref, {
      ...(still ? { status: "uploaded" satisfies ShotStatus } : {}),
      originalPath: path,
      originalBytes: bytes.length,
      uploadedAt: FieldValue.serverTimestamp(),
    });
    return still;
  });
  if (!landed) logger.warn("official original landed after un-approval", { sha1, photoId });
  res.status(200).json({ ok: true, photoId });
}

/**
 * The relay's whole API. `invoker: "public"` lets the request reach the code;
 * the bearer secret is the gate, checked before any route: a photographer's
 * relay key, or the shared RELAY_TOKEN. App Check doesn't apply to a laptop
 * program.
 *
 *   GET  /health                    credential check; with a relay key, also
 *                                   names its photographer (the desktop
 *                                   relay's setup reads it)
 *   POST /ingest                    JSON: metadata + base64 preview, or a culled
 *                                   frame's metadata alone; idempotent by sha1;
 *                                   a rescued frame's preview comes this way too
 *   GET  /wanted                    previews to rescue, then approved originals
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
    res.set("Cache-Control", "no-store");
    let caller: RelayCaller | null;
    try {
      // Read on every request, so a revoked key stops at its next one.
      caller = await relayCallerFrom(req.get("authorization"));
    } catch (error) {
      logger.error("relay auth lookup failed", { error: String(error) });
      res.status(500).json({ error: "internal" });
      return;
    }
    if (!caller) {
      res.set("WWW-Authenticate", "Bearer").status(401).json({ error: "unauthorized" });
      return;
    }
    const route = `${req.method} ${req.path.replace(/\/+$/, "") || "/"}`;
    try {
      switch (route) {
        case "GET /health":
          res.status(200).json({
            ok: true,
            time: new Date().toISOString(),
            ...(caller.kind === "key"
              ? { photographer: caller.photographer, keyId: caller.keyId }
              : {}),
          });
          return;
        case "POST /ingest":
          await ingest(req, res, caller);
          return;
        case "GET /wanted":
          await wanted(req, res, caller);
          return;
        case "POST /original":
          await original(req, res, caller);
          return;
        default:
          res.status(404).json({ error: `no route ${route}` });
      }
    } catch (error) {
      if (error instanceof BadRequest) {
        res.status(400).json({ error: error.message });
        return;
      }
      if (error instanceof Forbidden) {
        res.status(403).json({ error: error.message });
        return;
      }
      logger.error("relay request failed", { route, error: String(error) });
      res.status(500).json({ error: "internal" });
    }
  }
);

/* ------------------------------------------------------------ decisions -- */

export interface Decider {
  /** The reviewer's uid, or "auto" for the night auto-approve. */
  uid: string;
  by: "reviewer" | "auto";
  /**
   * A scoped photographer's cameras. Shots from any other camera are skipped,
   * not decided. Absent for couple/admin and the auto-approve.
   */
  cameras?: readonly string[];
  autoBurst?: { group: string; cutoff: Timestamp };
}

export type DecideLists = Partial<Record<DecideAction, readonly string[]>>;

export interface DecideResult {
  approved: number;
  kept: number;
  binned: number;
  restored: number;
  reopened: number;
  rescued: number;
  skipped: number;
  /** Every shot that actually moved, with where from: what an Undo needs. */
  changed: { sha1: string; from: ShotStatus; to: ShotStatus }[];
}

const RESTORABLE: readonly ShotStatus[] = ["proxy", "kept_in_burst", "culled"];

/**
 * Moves shots between review states. Every action only takes shots from the
 * states in ACTION_FROM and skips the rest, so it is idempotent (a second
 * press finds the shot already moved) and two reviewers or the auto-approve
 * can't push a shot somewhere its current state doesn't allow. Nothing is
 * deleted, and every move has an inverse:
 *
 *   approve  proxy | kept_in_burst → approved (or straight back to uploaded,
 *            re-showing its gallery photo, when its original already arrived)
 *   keep     proxy → kept_in_burst; approved | uploaded → kept_in_burst
 *            (un-approve)
 *   reopen   kept_in_burst | approved | uploaded → proxy (back in the queue)
 *   bin      proxy | kept_in_burst | culled → binned (remembers binnedFrom)
 *   restore  binned → where it was binned from
 *   rescue   culled → asks the laptop for its preview (previewWanted)
 *
 * Un-approving an uploaded shot hides its gallery photo (visible false, new
 * download tokens, the same as the Gallery panel's Hide) and deletes nothing;
 * approving it again re-shows the photo only if it was showing before. A
 * gallery photo still being processed can't be hidden yet, so that shot is
 * skipped and the reviewer tries again in a moment.
 */
export async function decideShots(lists: DecideLists, decider: Decider): Promise<DecideResult> {
  const work: { sha1: string; action: DecideAction }[] = [];
  for (const action of DECIDE_ACTIONS) {
    for (const sha1 of lists[action] ?? []) work.push({ sha1, action });
  }
  const totals: DecideResult = {
    approved: 0,
    kept: 0,
    binned: 0,
    restored: 0,
    reopened: 0,
    rescued: 0,
    skipped: 0,
    changed: [],
  };
  const counter: Record<DecideAction, keyof Omit<DecideResult, "changed" | "skipped">> = {
    approve: "approved",
    keep: "kept",
    bin: "binned",
    restore: "restored",
    reopen: "reopened",
    rescue: "rescued",
  };
  const toRotate: { ref: DocumentReference; displayPath: unknown; thumbPath: unknown }[] = [];

  for (let i = 0; i < work.length; i += 100) {
    const chunk = work.slice(i, i + 100);
    const outcome = await db.runTransaction(async (tx) => {
      if (decider.by === "auto" && decider.autoBurst) {
        const { group, cutoff } = decider.autoBurst;
        // A burst fits in one chunk. Re-read membership and ranking on every
        // retry, including keepers added or rescued since candidate selection.
        const current = await tx.get(db.collection(SHOTS).where("groupId", "==", group));
        const keepers = current.docs.filter(
          (doc) => doc.get("status") === "proxy" && isKeeper(doc.get("suggested"))
        );
        if (!keepers.length || keepers.some((doc) => {
          const since = doc.get("rescuedAt") ?? doc.get("createdAt");
          return !(since instanceof Timestamp) || since.toMillis() > cutoff.toMillis() ||
            !lists.approve?.includes(doc.id);
        })) {
          return { changed: [], skipped: chunk.length, rotate: [] };
        }
      }
      const snaps = await tx.getAll(...chunk.map((item) => db.collection(SHOTS).doc(item.sha1)));
      // The gallery docs of shots leaving or re-entering "uploaded". All reads
      // before any write, as a transaction requires.
      const galleryRefs = snaps.map((snap, index) => {
        const { action } = chunk[index];
        const status = snap.get("status");
        const photoId = snap.get("photoId");
        const touches =
          typeof photoId === "string" &&
          ((status === "uploaded" && (action === "keep" || action === "reopen")) ||
            (action === "approve" && typeof snap.get("originalPath") === "string"));
        return touches ? db.collection("galleryPhotos").doc(photoId) : null;
      });
      const present = galleryRefs.filter((ref): ref is DocumentReference => ref !== null);
      const gallerySnaps = present.length ? await tx.getAll(...present) : [];
      const galleryOf = new Map(gallerySnaps.map((g) => [g.ref.path, g]));

      const local = { changed: [] as DecideResult["changed"], skipped: 0, rotate: [] as typeof toRotate };
      const stamp = {
        reviewedBy: decider.uid,
        reviewedAt: FieldValue.serverTimestamp(),
        decidedBy: decider.by,
      };
      snaps.forEach((snap, index) => {
        const { action, sha1 } = chunk[index];
        const from = snap.get("status") as ShotStatus;
        if (decider.by === "auto" && (from !== "proxy" ||
            (action === "approve") !== isKeeper(snap.get("suggested")))) {
          local.skipped += 1;
          return;
        }
        if (!snap.exists || !ACTION_FROM[action].includes(from)) {
          local.skipped += 1;
          return;
        }
        if (decider.cameras && !decider.cameras.includes(snap.get("photographer"))) {
          local.skipped += 1;
          return;
        }
        const gRef = galleryRefs[index];
        const gallery = gRef ? galleryOf.get(gRef.path) : undefined;
        let to: ShotStatus;
        const update: Record<string, unknown> = {};

        switch (action) {
          case "approve": {
            update.photoId =
              typeof snap.get("photoId") === "string" ? snap.get("photoId") : newPhotoId();
            if (gallery?.exists && gallery.get("status") !== "processing") {
              // Its original is already in the gallery, hidden by an earlier
              // un-approve: show it again only if it was showing then.
              to = "uploaded";
              const wasVisible = snap.get("galleryWasVisible") === true;
              tx.update(gallery.ref, {
                visible: wasVisible,
                moderatedAt: FieldValue.serverTimestamp(),
                moderatedBy: "review",
              });
            } else {
              to = "approved";
              if (typeof snap.get("originalPath") === "string" && !gallery?.exists) {
                // The gallery copy is gone: ask the laptop for the original again.
                update.originalPath = null;
              } else if (gallery?.exists) {
                // Still processing: wait rather than race the trigger.
                local.skipped += 1;
                return;
              }
            }
            Object.assign(update, stamp);
            break;
          }
          case "keep":
          case "reopen": {
            to = action === "keep" ? "kept_in_burst" : "proxy";
            if (from === "uploaded") {
              if (!gallery?.exists || gallery.get("status") === "processing") {
                local.skipped += 1;
                return;
              }
              const wasVisible = gallery.get("visible") === true;
              tx.update(gallery.ref, {
                visible: false,
                slideshow: false,
                moderatedAt: FieldValue.serverTimestamp(),
                moderatedBy: decider.uid,
              });
              update.galleryWasVisible = wasVisible;
              if (wasVisible) {
                local.rotate.push({
                  ref: gallery.ref,
                  displayPath: gallery.get("displayPath"),
                  thumbPath: gallery.get("thumbPath"),
                });
              }
            }
            Object.assign(update, stamp);
            break;
          }
          case "bin":
            to = "binned";
            Object.assign(update, {
              binnedFrom: from,
              binnedAt: FieldValue.serverTimestamp(),
              binnedBy: decider.uid,
              previewWanted: false,
              ...stamp,
            });
            break;
          case "restore": {
            const hasPreview = typeof snap.get("proxyPath") === "string";
            const back = snap.get("binnedFrom") as ShotStatus;
            to = RESTORABLE.includes(back) ? back : hasPreview ? "proxy" : "culled";
            if (to !== "culled" && !hasPreview) to = "culled";
            if (to === "culled" && hasPreview) to = "proxy";
            Object.assign(update, { binnedFrom: null, binnedAt: null, binnedBy: null, ...stamp });
            break;
          }
          case "rescue":
            if (snap.get("previewWanted") === true) {
              local.skipped += 1;
              return;
            }
            to = "culled";
            Object.assign(update, {
              previewWanted: true,
              previewWantedAt: FieldValue.serverTimestamp(),
              rescuedBy: decider.uid,
            });
            break;
        }
        tx.update(snap.ref, { ...update, status: to });
        local.changed.push({ sha1, from, to });
      });
      return local;
    });
    totals.skipped += outcome.skipped;
    for (const change of outcome.changed) {
      const action = chunk.find((item) => item.sha1 === change.sha1)!.action;
      totals[counter[action]] += 1;
      totals.changed.push(change);
    }
    toRotate.push(...outcome.rotate);
  }

  // After the commits: a transaction may run more than once, and Storage
  // isn't part of it. A failed rotation leaves the photo hidden with its old
  // token, which is logged; nothing is lost.
  if (toRotate.length) {
    const bucket = getStorage().bucket();
    await Promise.all(
      toRotate.map(async ({ ref, displayPath, thumbPath }) => {
        const [displayUrl, thumbUrl] = await Promise.all([
          rotateDownloadToken(bucket, displayPath),
          rotateDownloadToken(bucket, thumbPath),
        ]);
        if (displayUrl || thumbUrl) {
          await ref.update({
            ...(displayUrl ? { displayUrl } : {}),
            ...(thumbUrl ? { thumbUrl } : {}),
          });
        }
      })
    );
  }
  return totals;
}

function assertReviewer(role: unknown): void {
  // reviewOfficialShots = the photographer lane, or coordinator and up: whoever
  // sits at the venue laptop. Keep in sync with CAPABILITIES in
  // src/lib/auth/roles.ts and isReviewer() in firestore.rules.
  if (!isPhotographer(role) && rankOf(role) < RANK.coordinator) {
    throw new HttpsError("permission-denied", "Only reviewers can decide photographers' shots.");
  }
}

function assertCouple(role: unknown): void {
  // manageRelaySettings = couple (3). Keep in sync with CAPABILITIES in
  // src/lib/auth/roles.ts.
  if (rankOf(role) < RANK.couple) {
    throw new HttpsError("permission-denied", "Only the couple can change the review settings.");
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

/**
 * The review screen's one write path. Each list names shots for one action
 * (see decideShots); `reject` is the pre-9-Dec name for `bin` and still
 * accepted. A shot may appear in one list only.
 */
export const decideOfficialShots = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    assertReviewer(request.auth?.token.role);
    const data = (request.data ?? {}) as Record<string, unknown>;
    const lists: Record<DecideAction, string[]> = {
      approve: sha1List(data.approve, "approve"),
      keep: sha1List(data.keep, "keep"),
      bin: [...new Set([...sha1List(data.bin, "bin"), ...sha1List(data.reject, "reject")])],
      restore: sha1List(data.restore, "restore"),
      reopen: sha1List(data.reopen, "reopen"),
      rescue: sha1List(data.rescue, "rescue"),
    };
    const all = Object.values(lists).flat();
    assert(all.length > 0, "Nothing to decide.");
    assert(all.length <= MAX_DECIDE, `At most ${MAX_DECIDE} shots per call.`);
    assert(new Set(all).size === all.length, "A shot can be in one list only.");
    // A photographer decides their own cameras' shots only; coordinator and
    // up decide any. The rules scope the reads the same way.
    const scoped = isPhotographer(request.auth?.token.role);
    const result = await decideShots(lists, {
      uid: request.auth!.uid,
      by: "reviewer",
      ...(scoped ? { cameras: camerasOf(request.auth?.token as Record<string, unknown>) } : {}),
    });
    logger.info("official shots decided", {
      uid: request.auth?.uid,
      ...result,
      changed: result.changed.length,
    });
    return result;
  }
);

/* ------------------------------------------------- settings and credits -- */

/**
 * Its own document, not `config/live`: nothing on a guest page reads it, and
 * the overlay's callable belongs to the schedule. Reviewer-readable in the
 * rules so the review screen can show what the night will do; couple-written.
 */
export const updateRelaySettings = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    assertCouple(request.auth?.token.role);
    const { autoApprove, afterMinutes, nightStart, nightEnd } = (request.data ?? {}) as Record<
      string,
      unknown
    >;
    assert(
      [autoApprove, afterMinutes, nightStart, nightEnd].some((v) => v !== undefined),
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
    for (const [field, value] of [
      ["nightStart", nightStart],
      ["nightEnd", nightEnd],
    ] as const) {
      assert(
        value === undefined || (typeof value === "string" && HHMM.test(value)),
        `${field} must be HH:MM, India time`
      );
    }
    await db
      .collection("config")
      .doc("relay")
      .set(
        {
          ...(autoApprove !== undefined ? { autoApprove } : {}),
          ...(afterMinutes !== undefined ? { afterMinutes } : {}),
          ...(nightStart !== undefined ? { nightStart } : {}),
          ...(nightEnd !== undefined ? { nightEnd } : {}),
          updatedAt: FieldValue.serverTimestamp(),
          updatedBy: request.auth!.uid,
        },
        { merge: true }
      );
    return { ok: true };
  }
);

/** An unset field means the default — so auto-approve is on unless switched off. */
export function relaySettingsFrom(data: DocumentData): AutoApproveSettings {
  return {
    autoApprove: data.autoApprove !== false,
    afterMinutes:
      typeof data.afterMinutes === "number" &&
      data.afterMinutes >= AFTER_MINUTES_MIN &&
      data.afterMinutes <= AFTER_MINUTES_MAX
        ? data.afterMinutes
        : RELAY_SETTINGS_DEFAULTS.afterMinutes,
    nightStart:
      typeof data.nightStart === "string" && HHMM.test(data.nightStart)
        ? data.nightStart
        : RELAY_SETTINGS_DEFAULTS.nightStart,
    nightEnd:
      typeof data.nightEnd === "string" && HHMM.test(data.nightEnd)
        ? data.nightEnd
        : RELAY_SETTINGS_DEFAULTS.nightEnd,
  };
}

export async function readRelaySettings(): Promise<AutoApproveSettings> {
  return relaySettingsFrom((await db.collection("config").doc("relay").get()).data() ?? {});
}

/** An unset or out-of-range field means the default. */
export function photoLimitsFrom(data: DocumentData): PhotoLimits {
  const pick = (v: unknown, max: number, dflt: number): number =>
    typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= max ? v : dflt;
  return {
    maxPerUploader: pick(
      data.maxPerUploader,
      PHOTO_LIMITS_CEILING.maxPerUploader,
      PHOTO_LIMITS_DEFAULTS.maxPerUploader
    ),
    maxOriginalMb: pick(
      data.maxOriginalMb,
      PHOTO_LIMITS_CEILING.maxOriginalMb,
      PHOTO_LIMITS_DEFAULTS.maxOriginalMb
    ),
    maxOfficialMb: pick(
      data.maxOfficialMb,
      PHOTO_LIMITS_CEILING.maxOfficialMb,
      PHOTO_LIMITS_DEFAULTS.maxOfficialMb
    ),
  };
}

export async function readPhotoLimits(): Promise<PhotoLimits> {
  return photoLimitsFrom((await db.collection("config").doc("photoLimits").get()).data() ?? {});
}

/**
 * How many photos one guest may add and how big a file may be. A lower limit
 * only affects uploads from then on; nothing already in the gallery is
 * removed. Couple rank, written only here.
 */
export const updatePhotoLimits = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    assertCouple(request.auth?.token.role);
    const data = (request.data ?? {}) as Record<string, unknown>;
    const fields = ["maxPerUploader", "maxOriginalMb", "maxOfficialMb"] as const;
    assert(fields.some((f) => data[f] !== undefined), "Nothing to change.");
    const patch: Record<string, number> = {};
    for (const f of fields) {
      const v = data[f];
      if (v === undefined) continue;
      const max = PHOTO_LIMITS_CEILING[f];
      assert(
        typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= max,
        `${f} must be a whole number from 1 to ${max}`
      );
      patch[f] = v as number;
    }
    await db
      .collection("config")
      .doc("photoLimits")
      .set(
        { ...patch, updatedAt: FieldValue.serverTimestamp(), updatedBy: request.auth!.uid },
        { merge: true }
      );
    return { ok: true };
  }
);

/**
 * Names a photographer for the gallery's photo credit ("by …"). The SFTP
 * account name is the slug and the default; the couple replace it with the
 * name the photographer wants printed. May be set before that photographer's
 * first shot arrives. Couple rank, like the settings above.
 */
export const updateOfficialPhotographer = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    assertCouple(request.auth?.token.role);
    const { slug, displayName } = (request.data ?? {}) as Record<string, unknown>;
    assert(typeof slug === "string" && PHOTOGRAPHER_SLUG.test(slug), "slug is not a photographer");
    assert(typeof displayName === "string", "displayName must be text");
    // eslint-disable-next-line no-control-regex
    const name = (displayName as string).replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
    assert(
      name.length >= 1 && name.length <= DISPLAY_NAME_MAX,
      `displayName must be 1–${DISPLAY_NAME_MAX} characters`
    );
    await db.collection(PHOTOGRAPHERS).doc(slug as string).set(
      {
        photographer: slug,
        displayName: name,
        displayNameUpdatedAt: FieldValue.serverTimestamp(),
        displayNameUpdatedBy: request.auth!.uid,
      },
      { merge: true }
    );
    return { ok: true, slug, displayName: name };
  }
);

/* ------------------------------------------------------ night auto-approve -- */

/** Bursts one scheduled run decides at most; the next run picks up the rest. */
const AUTO_GROUPS_PER_RUN = 300;

/**
 * Spec §4.6.7, extended: at night, when nobody is reviewing, take each burst
 * whose keepers have waited N minutes and decide it the way "Approve
 * suggested" would — every keeper (best and alternates) approved, the rest of
 * the burst's waiting frames kept in the burst. On by default, only inside
 * the night window. Recorded as `decidedBy: "auto"`, and undone like any
 * other decision (reopen). Only `proxy` frames are touched, so a reviewer's
 * decision always stands. Same rule as `dueForAutoApprove` in culling.ts.
 */
export async function runAutoApprove(nowMs: number): Promise<{ bursts: number; approved: number }> {
  const settings = await readRelaySettings();
  if (!settings.autoApprove || !inNightWindow(nowMs, settings.nightStart, settings.nightEnd)) {
    return { bursts: 0, approved: 0 };
  }
  const cutoff = Timestamp.fromMillis(nowMs - settings.afterMinutes * 60_000);
  const due = await db
    .collection(SHOTS)
    .where("status", "==", "proxy" satisfies ShotStatus)
    .where("suggested", "in", ["best", "alternate"])
    .where("createdAt", "<=", cutoff)
    .orderBy("createdAt", "asc")
    .limit(MAX_DECIDE)
    .get();
  const groups = [...new Set(due.docs.map((doc) => String(doc.get("groupId"))))].slice(
    0,
    AUTO_GROUPS_PER_RUN
  );
  let approved = 0;
  let bursts = 0;
  for (const group of groups) {
    const frames = (await db.collection(SHOTS).where("groupId", "==", group).get()).docs.filter(
      (doc) => doc.get("status") === "proxy"
    );
    const approve = frames.filter((doc) => isKeeper(doc.get("suggested"))).map((doc) => doc.id);
    const keep = frames.filter((doc) => !isKeeper(doc.get("suggested"))).map((doc) => doc.id);
    if (!approve.length) continue;
    const result = await decideShots(
      { approve, keep },
      { uid: "auto", by: "auto", autoBurst: { group, cutoff } }
    );
    if (result.approved) bursts++;
    approved += result.approved;
  }
  return { bursts, approved };
}

export const autoApproveOfficialShots = onSchedule(
  { schedule: "every 10 minutes", region: REGION, timeZone: "Asia/Kolkata", timeoutSeconds: 300 },
  async () => {
    const result = await runAutoApprove(Date.now());
    if (result.approved) logger.info("official shots auto-approved", result);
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
): Promise<{ photographer: string; sha1: string; retracted: boolean } | null> {
  if (!ownerUid.startsWith(OFFICIAL_OWNER_PREFIX)) return null;
  const photographer = ownerUid.slice(OFFICIAL_OWNER_PREFIX.length);
  if (!PHOTOGRAPHER_SLUG.test(photographer)) return null;
  const snap = await db.collection(SHOTS).where("photoId", "==", photoId).limit(1).get();
  const shot = snap.docs[0];
  if (!shot) return null;
  if (shot.get("photographer") !== photographer) return null;
  // A shot un-approved while its original was in flight is still the
  // photographer's own frame: it keeps its official label and credit, but is
  // `retracted`, so the gallery holds it hidden for staff instead of
  // publishing it.
  const retracted = !["approved", "uploaded"].includes(shot.get("status"));
  return { photographer, sha1: shot.id, retracted };
}
