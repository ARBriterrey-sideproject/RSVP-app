import { describe, expect, it } from "vitest";
import {
  DEFAULT_POLL_SETTINGS,
  closeReason,
  isResultLocked,
  parsePollSettings,
  type PollSettings,
} from "../../functions/src/pollRules";

const settings = (overrides: Partial<PollSettings> = {}): PollSettings => ({
  ...DEFAULT_POLL_SETTINGS,
  ...overrides,
});

const NOW = Date.parse("2026-12-29T19:00:00+05:30");

describe("isResultLocked", () => {
  it("winner: locks once the leader's lead beats the votes left", () => {
    // 20 left; B could reach 28 against A's 18, so not yet.
    expect(isResultLocked([18, 8, 4], 20, "winner")).toBe(false);
    // 5 left; a lead of 10 can't be closed.
    expect(isResultLocked([18, 8, 4], 5, "winner")).toBe(true);
  });

  it("winner: a lead exactly equal to the votes left could still tie, so it stays open", () => {
    expect(isResultLocked([15, 10], 5, "winner")).toBe(false);
  });

  it("ranking: needs every neighbouring gap to beat the votes left", () => {
    // 1st/2nd gap 10, 2nd/3rd gap 4, 5 left: 3rd could still pass 2nd.
    expect(isResultLocked([18, 8, 4], 5, "ranking")).toBe(false);
    expect(isResultLocked([18, 8, 2], 5, "ranking")).toBe(true);
  });

  it("ranking: options tied on zero never lock while votes remain", () => {
    expect(isResultLocked([30, 0, 0], 2, "ranking")).toBe(false);
    expect(isResultLocked([30, 0, 0], 2, "winner")).toBe(true);
  });

  it("off never locks", () => {
    expect(isResultLocked([50, 0], 1, "off")).toBe(false);
  });

  it("ignores option order", () => {
    expect(isResultLocked([2, 18, 8], 5, "ranking")).toBe(true);
  });
});

describe("closeReason", () => {
  const base = { openedAtMs: NOW - 60_000, nowMs: NOW };

  it("stays open with no votes, even on a tiny pool", () => {
    expect(closeReason({ ...base, counts: [0, 0], eligible: 1, settings: settings() })).toBe(null);
  });

  it("closes on time", () => {
    expect(
      closeReason({
        ...base,
        counts: [0, 0],
        eligible: 50,
        settings: settings({ closeAfterMinutes: 1 }),
      })
    ).toBe("time");
  });

  it("closes on percent of the pool", () => {
    const s = settings({ closeAtPercent: 60, lockMode: "off" });
    expect(closeReason({ ...base, counts: [20, 9], eligible: 50, settings: s })).toBe(null);
    expect(closeReason({ ...base, counts: [20, 10], eligible: 50, settings: s })).toBe("percent");
  });

  it("closes when the result is locked", () => {
    expect(
      closeReason({ ...base, counts: [41, 5, 0], eligible: 50, settings: settings() })
    ).toBe("locked");
  });

  it("closes once everyone has voted, even on a tie", () => {
    expect(closeReason({ ...base, counts: [5, 5], eligible: 10, settings: settings() })).toBe(
      "everyone"
    );
  });

  it("a growing pool keeps a poll open that a smaller one would have closed", () => {
    const s = settings({ closeAtPercent: 50, lockMode: "off" });
    expect(closeReason({ ...base, counts: [6, 4], eligible: 20, settings: s })).toBe("percent");
    expect(closeReason({ ...base, counts: [6, 4], eligible: 30, settings: s })).toBe(null);
  });

  it("never treats the pool as smaller than the votes already in", () => {
    expect(closeReason({ ...base, counts: [3, 1], eligible: 2, settings: settings() })).toBe(
      "everyone"
    );
  });

  it("with no pool at all, only time can close it", () => {
    expect(
      closeReason({ ...base, counts: [5, 0], eligible: 0, settings: settings({ closeAtPercent: 1 }) })
    ).toBe(null);
  });
});

describe("parsePollSettings", () => {
  it("falls back to the defaults on junk", () => {
    expect(parsePollSettings(undefined)).toEqual(DEFAULT_POLL_SETTINGS);
    expect(
      parsePollSettings({ voterPool: "x", closeAfterMinutes: -5, closeAtPercent: "60", lockMode: 1 })
    ).toEqual(DEFAULT_POLL_SETTINGS);
  });

  it("clamps out-of-range values", () => {
    expect(parsePollSettings({ closeAtPercent: 250, closeAfterMinutes: 99_999 })).toMatchObject({
      closeAtPercent: 100,
      closeAfterMinutes: 1440,
    });
  });
});
