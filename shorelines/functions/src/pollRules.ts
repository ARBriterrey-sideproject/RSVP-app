/**
 * When a live poll closes. Pure: no Firestore, no clock of its own, so the
 * unit tests (tests/unit/pollRules.test.ts) can pin every branch.
 *
 * Staff set three independent limits per poll and whichever trips first wins:
 *   - time:    `closeAfterMinutes` after the poll opened
 *   - percent: `closeAtPercent` of the voter pool has voted
 *   - locked:  the remaining votes can no longer change the result
 * A poll also closes once the whole pool has voted. Staff can always close by
 * hand, which needs none of this.
 */

/** How settled the result must be before the "locked" rule closes the poll. */
export type LockMode = "ranking" | "winner" | "off";

/**
 * Who counts toward the percentages, and who may vote.
 *   rsvp      — households that replied yes to the poll's event
 *   everyone  — those, plus anyone else signed in at the venue (QR walk-ins),
 *               counted as they turn up, so the pool grows during the event
 */
export type VoterPool = "rsvp" | "everyone";

export interface PollSettings {
  voterPool: VoterPool;
  closeAfterMinutes: number | null;
  closeAtPercent: number | null;
  lockMode: LockMode;
}

export const DEFAULT_POLL_SETTINGS: PollSettings = {
  voterPool: "rsvp",
  closeAfterMinutes: null,
  closeAtPercent: null,
  lockMode: "ranking",
};

export type CloseReason = "time" | "percent" | "locked" | "everyone";

/** Whatever staff wrote, clamped to something safe; unknown values fall back to the defaults. */
export function parsePollSettings(raw: unknown): PollSettings {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const minutes = input.closeAfterMinutes;
  const percent = input.closeAtPercent;
  return {
    voterPool: input.voterPool === "everyone" ? "everyone" : "rsvp",
    closeAfterMinutes:
      typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0
        ? Math.min(minutes, 24 * 60)
        : null,
    closeAtPercent:
      typeof percent === "number" && Number.isFinite(percent) && percent > 0
        ? Math.min(percent, 100)
        : null,
    lockMode:
      input.lockMode === "winner" || input.lockMode === "off"
        ? input.lockMode
        : "ranking",
  };
}

/**
 * Whether `remaining` more votes could still change the result.
 *
 * Votes only ever add, so an option can only be overtaken by one below it.
 * "winner": the leader is ahead of second place by more than `remaining`,
 * so even if every vote left went to second place it couldn't catch up.
 * "ranking": the same test between every pair of neighbours (1st/2nd,
 * 2nd/3rd, …). If no option can reach the one directly above it, none can
 * reach anything higher either, so the whole order is final.
 *
 * A tie is never locked: a gap of 0 is not more than 0 remaining. A tied
 * poll still closes when everyone has voted, or on time or percent.
 */
export function isResultLocked(
  counts: number[],
  remaining: number,
  mode: LockMode
): boolean {
  if (mode === "off" || counts.length < 2) return false;
  const sorted = [...counts].sort((a, b) => b - a);
  const pairs = mode === "winner" ? 1 : sorted.length - 1;
  for (let i = 0; i < pairs; i++) {
    if (sorted[i] - sorted[i + 1] <= remaining) return false;
  }
  return true;
}

export interface CloseCheck {
  /** Votes per option, in any order. */
  counts: number[];
  /** Size of the voter pool right now. */
  eligible: number;
  settings: PollSettings;
  openedAtMs: number | null;
  nowMs: number;
}

/** The reason this poll should close now, or null to keep it open. */
export function closeReason({
  counts,
  eligible,
  settings,
  openedAtMs,
  nowMs,
}: CloseCheck): CloseReason | null {
  if (
    settings.closeAfterMinutes !== null &&
    openedAtMs !== null &&
    nowMs >= openedAtMs + settings.closeAfterMinutes * 60_000
  ) {
    return "time";
  }

  const total = counts.reduce((sum, n) => sum + n, 0);
  // No pool to measure against (nobody replied yes yet): percent and lock
  // can't mean anything, so only time or staff can close it.
  if (eligible <= 0 || total === 0) return null;

  // Someone outside the count may have voted before they were counted;
  // never let the pool read smaller than the votes already in.
  const pool = Math.max(eligible, total);
  const remaining = pool - total;

  if (remaining === 0) return "everyone";
  if (settings.closeAtPercent !== null && total * 100 >= settings.closeAtPercent * pool) {
    return "percent";
  }
  if (isResultLocked(counts, remaining, settings.lockMode)) return "locked";
  return null;
}
