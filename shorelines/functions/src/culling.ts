/**
 * Basic culling for the official photographers' shots — spec §4.6.6
 * (docs/rekognition-face-search-setup.md), translated from the Python sketch.
 *
 * Two decisions, both pure so tests/unit can pin them without an emulator:
 *
 *  - which burst a frame belongs to (`joinsBurst`): same photographer, at most
 *    a few seconds after the frame before it, and a perceptual hash close
 *    enough that it is the same scene;
 *  - which frame of a burst to suggest (`suggestForGroup`): mostly sharpness
 *    relative to the sharpest frame in the burst, a little for sensible
 *    exposure, and a flag on frames that are much softer, very dark or blown.
 *
 * It ranks; it never deletes and never decides. A reviewer approves. It cannot
 * see closed eyes, expressions or whether the eyes (not the background) are
 * the sharp part. The weights are the spec's starting points, to be tuned on a
 * real sample.
 */

/** Spec §4.6.6: a new frame joins a burst at most this long after the last one. */
export const BURST_GAP_MS = 4_000;
/** Spec §4.6.6: and with a 64-bit pHash at most this many bits different. */
export const BURST_MAX_HAMMING = 14;
/**
 * Not in the spec. A photographer holding the shutter through a whole entrance
 * chains frame after frame within 4 s of each other, and an unbounded group
 * would grow into a review row nobody can scan and a transaction that rewrites
 * every frame's suggestion on each new one. Past this, a new burst starts.
 */
export const MAX_BURST_FRAMES = 60;

/** Mid grey on 0–255: the exposure score is best here. */
const LUMA_TARGET = 118;
/** Below this mean luma a frame is flagged "exposure" (very dark). */
const LUMA_DARK = 30;
/** Above this % of crushed-or-blown pixels a frame is flagged "exposure". */
const CLIP_FLAG_PCT = 40;
/** Below this fraction of the burst's best sharpness a frame is flagged "soft". */
const SOFT_RATIO = 0.35;

export type Suggestion = "best" | "similar" | "reject";
export type RejectReason = "soft" | "exposure";

const PHASH = /^[0-9a-f]{16}$/;

export function isPhash(value: unknown): value is string {
  return typeof value === "string" && PHASH.test(value);
}

/** Bits that differ between two 64-bit hex pHashes. */
export function hamming(a: string, b: string): number {
  if (!isPhash(a) || !isPhash(b)) return 64;
  // Two 32-bit halves, not BigInt: the app's tsconfig (which type-checks this
  // file through tests/unit) targets below ES2020.
  let bits = 0;
  for (const at of [0, 8]) {
    let x = (parseInt(a.slice(at, at + 8), 16) ^ parseInt(b.slice(at, at + 8), 16)) >>> 0;
    while (x) {
      bits += x & 1;
      x >>>= 1;
    }
  }
  return bits;
}

export interface BurstFrame {
  takenAtMs: number | null;
  phash: string;
}

/**
 * Whether `next` continues the burst `prev` belongs to. `prev` is the same
 * photographer's frame taken immediately before `next` (or at the same
 * second: EXIF time is whole seconds unless the camera writes sub-seconds).
 * A frame with no camera time never joins anything: there is no way to say it
 * is part of a burst.
 */
export function joinsBurst(
  prev: BurstFrame | null,
  next: BurstFrame,
  groupSize = 0
): boolean {
  if (!prev || prev.takenAtMs === null || next.takenAtMs === null) return false;
  if (groupSize >= MAX_BURST_FRAMES) return false;
  const gap = next.takenAtMs - prev.takenAtMs;
  if (gap < 0 || gap > BURST_GAP_MS) return false;
  return hamming(prev.phash, next.phash) <= BURST_MAX_HAMMING;
}

export interface ScoredFrameInput {
  id: string;
  sharpness: number;
  lumaMean: number;
  clipPct: number;
}

export interface FrameSuggestion {
  id: string;
  cullScore: number;
  suggested: Suggestion;
  /** Why a frame is a suggested reject; null otherwise. */
  rejectReason: RejectReason | null;
}

function finite(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

function exposureFlag(lumaMean: number, clipPct: number): boolean {
  return lumaMean < LUMA_DARK || clipPct > CLIP_FLAG_PCT;
}

/**
 * Scores every frame of one burst and names the suggested best. Spec weights:
 * 0.7 × sharpness relative to the burst's sharpest frame, + 0.3 × closeness of
 * mean luma to mid grey, − 0.3 × a clipping penalty that saturates at 20 %.
 *
 * The best frame is "best" unless it is a burst of one that is itself badly
 * exposed — then even the only frame is a suggested reject. Every other frame
 * is "similar", or "reject" when much softer than the sharpest or badly
 * exposed. Ties keep input order, so the result is deterministic for a given
 * order (callers pass frames sorted by capture time, then id).
 */
export function suggestForGroup(frames: readonly ScoredFrameInput[]): FrameSuggestion[] {
  if (frames.length === 0) return [];
  const top = Math.max(0, ...frames.map((f) => finite(f.sharpness))) || 1;

  const scored = frames.map((frame, index) => {
    const sharp = finite(frame.sharpness);
    const luma = finite(frame.lumaMean, LUMA_TARGET);
    const clip = finite(frame.clipPct);
    const relative = sharp / top;
    const exposure = 1 - Math.min(1, Math.abs(luma - LUMA_TARGET) / LUMA_TARGET);
    const penalty = Math.min(1, clip / 20);
    return {
      frame,
      index,
      relative,
      luma,
      clip,
      score: 0.7 * relative + 0.3 * exposure - 0.3 * penalty,
    };
  });

  const best = [...scored].sort((a, b) => b.score - a.score || a.index - b.index)[0];

  return scored.map((s) => {
    const exposed = exposureFlag(s.luma, s.clip);
    const soft = s.relative < SOFT_RATIO;
    let suggested: Suggestion;
    let rejectReason: RejectReason | null = null;
    if (s === best) {
      suggested = scored.length === 1 && exposed ? "reject" : "best";
      if (suggested === "reject") rejectReason = "exposure";
    } else if (soft || exposed) {
      suggested = "reject";
      rejectReason = exposed ? "exposure" : "soft";
    } else {
      suggested = "similar";
    }
    return {
      id: s.frame.id,
      cullScore: Math.round(s.score * 1000) / 1000,
      suggested,
      rejectReason,
    };
  });
}

/**
 * Whether the night-time auto-approve (spec §4.6.7) should take a shot: it is
 * still waiting for review, it is its burst's suggested best, and it has
 * waited longer than the couple's chosen number of minutes. Mirrors the query
 * the scheduled function runs, so the rule has one readable statement.
 */
export function dueForAutoApprove(
  shot: { status: unknown; suggested: unknown; createdAtMs: number | null },
  settings: { autoApprove: boolean; afterMinutes: number },
  nowMs: number
): boolean {
  if (!settings.autoApprove) return false;
  if (shot.status !== "proxy" || shot.suggested !== "best") return false;
  if (shot.createdAtMs === null) return false;
  return shot.createdAtMs <= nowMs - settings.afterMinutes * 60_000;
}

/**
 * The camera's wall-clock time as sent by the relay — "YYYY-MM-DDTHH:MM:SS"
 * with optional fractional seconds and no zone — read as India time. Cameras
 * record local time with no offset (spec §4.6.1, setting 5), and everyone is
 * in Gopalpur. Returns null for anything that isn't exactly that shape or is
 * not a real calendar date.
 */
const LOCAL_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?$/;

export function cameraTimeToDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const m = LOCAL_TIME.exec(value);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, frac] = m;
  const year = Number(y);
  if (year < 2000 || year > 2100) return null;
  const ms = frac ? Math.round(Number(`0${frac}`) * 1000) : 0;
  const utc =
    Date.UTC(year, Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), ms) -
    330 * 60_000;
  const at = new Date(utc);
  if (Number.isNaN(at.getTime())) return null;
  // Date.UTC rolls 31 Feb into March; refuse a day the camera never wrote.
  const wall = new Date(utc + 330 * 60_000);
  if (
    wall.getUTCFullYear() !== year ||
    wall.getUTCMonth() + 1 !== Number(mo) ||
    wall.getUTCDate() !== Number(d) ||
    wall.getUTCHours() !== Number(h) ||
    wall.getUTCMinutes() !== Number(mi)
  ) {
    return null;
  }
  return at;
}
