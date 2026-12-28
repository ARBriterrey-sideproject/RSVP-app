/**
 * Basic culling for the official photographers' shots — spec §4.6.6
 * (docs/rekognition-face-search-setup.md), translated from the Python sketch.
 *
 * Two decisions, both pure so tests/unit can pin them without an emulator:
 *
 *  - which burst a frame belongs to (`joinsBurst`): same photographer, at most
 *    a few seconds after the frame before it, and a perceptual hash close
 *    enough that it is the same scene;
 *  - which frames of a burst to suggest (`suggestForGroup`): mostly sharpness
 *    relative to the sharpest frame in the burst, a little for sensible
 *    exposure, and a flag on frames that are much softer, very dark or blown.
 *    One frame is the "best" (the burst's cover); up to two more sharp frames
 *    that differ visibly from it (a different moment, by pHash) are
 *    "alternate". Best and alternates together are the burst's keepers: what
 *    "Approve suggested" ticks and what the night auto-approve takes.
 *
 * It ranks; it never deletes and never decides. A reviewer approves. It cannot
 * see closed eyes, expressions or whether the eyes (not the background) are
 * the sharp part. The weights are the spec's starting points, to be tuned on a
 * real sample.
 *
 * The raw scores (sharpness, exposure, clipping, pHash) are measured on the
 * venue laptop (relay_agent.py), which also decides which frames are likely
 * rejects and keeps those to itself: a "culled" frame reaches the server as
 * numbers only, never pixels (docs/face-search/Camera_Relay.md, 9 Dec
 * revision). The ranking here runs on those numbers alone, so it needs no
 * image either; a culled frame is never a keeper.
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

/**
 * Keepers are "best" and "alternate". Not in the spec: it had one best frame
 * per burst; the couple asked for Google-Photos-style bursts with several
 * keepers when a burst holds several good, distinct moments.
 */
export const MAX_KEEPERS = 3;
/** An alternate must be at least this sharp relative to the burst's sharpest. */
const ALTERNATE_MIN_RATIO = 0.8;
/** …and its score within this much of the best frame's. */
const ALTERNATE_MAX_SCORE_GAP = 0.15;
/**
 * …and differ from every other keeper by at least this many pHash bits, so
 * alternates are different moments, not the same frame twice. Bursts join at
 * ≤ 14 bits, so this sits inside a burst's spread.
 */
export const ALTERNATE_MIN_HAMMING = 6;

export type Suggestion = "best" | "alternate" | "similar" | "reject";
export type RejectReason = "soft" | "exposure";

export function isKeeper(suggested: unknown): boolean {
  return suggested === "best" || suggested === "alternate";
}

export function isRejectReason(value: unknown): value is RejectReason {
  return value === "soft" || value === "exposure";
}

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
  /** Needed for alternates; a frame without one is never an alternate. */
  phash?: string;
  /**
   * Culled on the laptop: the server has its numbers but no preview. Never a
   * keeper, and it doesn't set the burst's top sharpness (a very dark frame's
   * sensor noise can read as "sharp").
   */
  culled?: boolean;
  /** The laptop's reason, kept as the frame's rejectReason. */
  cullReason?: RejectReason | null;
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
 * Scores every frame of one burst and names its keepers. Spec weights:
 * 0.7 × sharpness relative to the burst's sharpest frame, + 0.3 × closeness of
 * mean luma to mid grey, − 0.3 × a clipping penalty that saturates at 20 %.
 *
 * The best frame is "best" unless it is a burst of one that is itself badly
 * exposed — then even the only frame is a suggested reject. Then, in score
 * order, up to MAX_KEEPERS − 1 "alternate" frames: sharp (≥ 0.8 of the top),
 * scoring close to the best, not flagged, and at least ALTERNATE_MIN_HAMMING
 * pHash bits from every keeper already chosen. Every other frame is
 * "similar", or "reject" when much softer than the sharpest or badly exposed.
 * Culled frames are always "reject" with the laptop's reason. Ties keep input
 * order, so the result is deterministic for a given order (callers pass
 * frames sorted by capture time, then id).
 */
export function suggestForGroup(frames: readonly ScoredFrameInput[]): FrameSuggestion[] {
  if (frames.length === 0) return [];
  const live = frames.filter((f) => !f.culled);
  const reference = live.length ? live : frames;
  const top = Math.max(0, ...reference.map((f) => finite(f.sharpness))) || 1;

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
      exposed: exposureFlag(luma, clip),
      soft: relative < SOFT_RATIO,
      score: 0.7 * relative + 0.3 * exposure - 0.3 * penalty,
    };
  });

  const ranked = scored
    .filter((s) => !s.frame.culled)
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const best = ranked[0] ?? null;
  const bestIsKeeper = best !== null && !(scored.length === 1 && best.exposed);

  const alternates = new Set<(typeof scored)[number]>();
  if (best && bestIsKeeper) {
    const keepers = [best];
    for (const candidate of ranked.slice(1)) {
      if (keepers.length >= MAX_KEEPERS) break;
      if (candidate.exposed || candidate.soft) continue;
      if (candidate.relative < ALTERNATE_MIN_RATIO) continue;
      if (best.score - candidate.score > ALTERNATE_MAX_SCORE_GAP) continue;
      const hash = candidate.frame.phash;
      if (!isPhash(hash)) continue;
      const distinct = keepers.every(
        (k) => isPhash(k.frame.phash) && hamming(k.frame.phash, hash) >= ALTERNATE_MIN_HAMMING
      );
      if (!distinct) continue;
      keepers.push(candidate);
      alternates.add(candidate);
    }
  }

  return scored.map((s) => {
    let suggested: Suggestion;
    let rejectReason: RejectReason | null = null;
    if (s.frame.culled) {
      suggested = "reject";
      rejectReason = isRejectReason(s.frame.cullReason)
        ? s.frame.cullReason
        : s.exposed
          ? "exposure"
          : "soft";
    } else if (s === best) {
      suggested = bestIsKeeper ? "best" : "reject";
      if (!bestIsKeeper) rejectReason = "exposure";
    } else if (alternates.has(s)) {
      suggested = "alternate";
    } else if (s.soft || s.exposed) {
      suggested = "reject";
      rejectReason = s.exposed ? "exposure" : "soft";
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

/** "HH:MM", 24-hour, India time. */
export const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface AutoApproveSettings {
  autoApprove: boolean;
  afterMinutes: number;
  /** India time the night window opens, "HH:MM". */
  nightStart: string;
  /** India time it closes, "HH:MM". May be earlier than nightStart (it wraps midnight). */
  nightEnd: string;
}

/**
 * Whether `nowMs` falls in the night window, read in India time. A window
 * that ends earlier than it starts wraps midnight (22:00–07:00); equal ends
 * mean "all day". Start is inclusive, end exclusive.
 */
export function inNightWindow(nowMs: number, nightStart: string, nightEnd: string): boolean {
  if (!HHMM.test(nightStart) || !HHMM.test(nightEnd)) return false;
  const minutes = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
  const wall = new Date(nowMs + 330 * 60_000);
  const now = wall.getUTCHours() * 60 + wall.getUTCMinutes();
  const start = minutes(nightStart);
  const end = minutes(nightEnd);
  if (start === end) return true;
  return start < end ? now >= start && now < end : now >= start || now < end;
}

/**
 * Whether the night-time auto-approve (spec §4.6.7) should take a shot: the
 * switch is on, it is night in India by the couple's window, the shot is
 * still waiting for review, it is one of its burst's keepers (best or an
 * alternate), and it has waited longer than the chosen number of minutes.
 * Mirrors the query the scheduled function runs, so the rule has one readable
 * statement.
 */
export function dueForAutoApprove(
  shot: { status: unknown; suggested: unknown; createdAtMs: number | null },
  settings: AutoApproveSettings,
  nowMs: number
): boolean {
  if (!settings.autoApprove) return false;
  if (!inNightWindow(nowMs, settings.nightStart, settings.nightEnd)) return false;
  if (shot.status !== "proxy" || !isKeeper(shot.suggested)) return false;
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
