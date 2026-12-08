import { describe, expect, it } from "vitest";
import {
  BURST_GAP_MS,
  MAX_BURST_FRAMES,
  cameraTimeToDate,
  dueForAutoApprove,
  hamming,
  joinsBurst,
  suggestForGroup,
} from "../../functions/src/culling";

/**
 * Basic culling for the official photographers (spec §4.6.6): which burst a
 * frame joins, which frame is suggested, and when the night-time auto-approve
 * takes one. Pure functions, no emulator.
 */

describe("hamming", () => {
  it("counts differing bits between two 64-bit hex hashes", () => {
    expect(hamming("0000000000000000", "0000000000000000")).toBe(0);
    expect(hamming("0000000000000000", "000000000000000f")).toBe(4);
    expect(hamming("ffffffffffffffff", "0000000000000000")).toBe(64);
    expect(hamming("8000000000000001", "0000000000000000")).toBe(2);
  });

  it("treats a malformed hash as entirely different", () => {
    expect(hamming("xyz", "0000000000000000")).toBe(64);
  });
});

describe("joinsBurst", () => {
  const at = (s: number) => Date.UTC(2026, 11, 30, 5, 0, 0) + s * 1000;
  const frame = (s: number, phash = "a5a5a5a5a5a5a5a5") => ({ takenAtMs: at(s), phash });

  it("joins a similar frame within four seconds", () => {
    expect(joinsBurst(frame(0), frame(3))).toBe(true);
    expect(joinsBurst(frame(0), frame(4))).toBe(true);
    // Same EXIF second: a 20 fps burst has many.
    expect(joinsBurst(frame(0), frame(0))).toBe(true);
  });

  it("starts a new burst after a longer gap", () => {
    expect(joinsBurst(frame(0), { ...frame(0), takenAtMs: at(0) + BURST_GAP_MS + 1 })).toBe(false);
  });

  it("starts a new burst when the scene changed (pHash too far apart)", () => {
    // 16 bits differ: past the spec's 14.
    expect(joinsBurst(frame(0, "0000000000000000"), frame(1, "000000000000ffff"))).toBe(false);
    // 14 bits differ: still the same scene.
    expect(joinsBurst(frame(0, "0000000000000000"), frame(1, "0000000000003fff"))).toBe(true);
  });

  it("never joins a frame with no camera time, or with nothing before it", () => {
    expect(joinsBurst(null, frame(0))).toBe(false);
    expect(joinsBurst(frame(0), { takenAtMs: null, phash: "a5a5a5a5a5a5a5a5" })).toBe(false);
    expect(joinsBurst({ takenAtMs: null, phash: "a5a5a5a5a5a5a5a5" }, frame(0))).toBe(false);
  });

  it("caps a burst so a held shutter can't grow one row forever", () => {
    expect(joinsBurst(frame(0), frame(1), MAX_BURST_FRAMES - 1)).toBe(true);
    expect(joinsBurst(frame(0), frame(1), MAX_BURST_FRAMES)).toBe(false);
  });
});

describe("suggestForGroup", () => {
  const f = (id: string, sharpness: number, lumaMean = 118, clipPct = 0) => ({
    id,
    sharpness,
    lumaMean,
    clipPct,
  });

  it("suggests the sharpest well-exposed frame and calls the rest similar", () => {
    const out = suggestForGroup([f("a", 300), f("b", 500), f("c", 450)]);
    expect(out.map((s) => [s.id, s.suggested])).toEqual([
      ["a", "similar"],
      ["b", "best"],
      ["c", "similar"],
    ]);
    expect(out[1].cullScore).toBe(1);
    expect(out.every((s) => s.rejectReason === null)).toBe(true);
  });

  it("flags a much softer frame as a soft reject", () => {
    const out = suggestForGroup([f("a", 500), f("b", 100)]);
    expect(out[1]).toMatchObject({ suggested: "reject", rejectReason: "soft" });
  });

  it("flags very dark or blown frames as exposure rejects", () => {
    const out = suggestForGroup([f("a", 500), f("dark", 500, 12), f("blown", 500, 200, 55)]);
    expect(out[0].suggested).toBe("best");
    expect(out[1]).toMatchObject({ suggested: "reject", rejectReason: "exposure" });
    expect(out[2]).toMatchObject({ suggested: "reject", rejectReason: "exposure" });
  });

  it("lets exposure outweigh a little extra sharpness", () => {
    // b is 10 % sharper but far from mid grey with clipping; a wins.
    const out = suggestForGroup([f("a", 450, 120, 0), f("b", 500, 230, 15)]);
    expect(out.find((s) => s.suggested === "best")?.id).toBe("a");
  });

  it("rejects even the only frame of a burst when it is badly exposed", () => {
    expect(suggestForGroup([f("solo", 500, 10)])[0]).toMatchObject({
      suggested: "reject",
      rejectReason: "exposure",
    });
    expect(suggestForGroup([f("solo", 1)])[0].suggested).toBe("best");
  });

  it("breaks ties by input order, so the result is deterministic", () => {
    const out = suggestForGroup([f("first", 400), f("second", 400)]);
    expect(out[0].suggested).toBe("best");
    expect(out[1].suggested).toBe("similar");
  });

  it("copes with an all-zero burst (a lens cap)", () => {
    const out = suggestForGroup([f("a", 0, 0, 100), f("b", 0, 0, 100)]);
    expect(out.every((s) => s.suggested === "reject")).toBe(false);
    expect(out[1]).toMatchObject({ suggested: "reject", rejectReason: "exposure" });
  });
});

describe("cameraTimeToDate", () => {
  it("reads the camera's wall clock as India time", () => {
    expect(cameraTimeToDate("2026-12-30T10:15:00")?.toISOString()).toBe("2026-12-30T04:45:00.000Z");
    expect(cameraTimeToDate("2026-12-30T10:15:00.25")?.toISOString()).toBe("2026-12-30T04:45:00.250Z");
  });

  it("refuses a zone, a loose date, an impossible day and a reset clock", () => {
    expect(cameraTimeToDate("2026-12-30T10:15:00+05:30")).toBeNull();
    expect(cameraTimeToDate("30 Dec 2026")).toBeNull();
    expect(cameraTimeToDate("2026-02-31T10:00:00")).toBeNull();
    expect(cameraTimeToDate("1970-01-01T00:00:00")).toBeNull();
    expect(cameraTimeToDate(null)).toBeNull();
  });
});

describe("dueForAutoApprove", () => {
  const now = Date.UTC(2026, 11, 29, 20, 0, 0);
  const on = { autoApprove: true, afterMinutes: 60 };
  const shot = (over: Record<string, unknown> = {}) => ({
    status: "proxy",
    suggested: "best",
    createdAtMs: now - 61 * 60_000,
    ...over,
  });

  it("takes a waiting best frame older than the setting", () => {
    expect(dueForAutoApprove(shot(), on, now)).toBe(true);
  });

  it("does nothing while switched off, or for a young, non-best or decided shot", () => {
    expect(dueForAutoApprove(shot(), { ...on, autoApprove: false }, now)).toBe(false);
    expect(dueForAutoApprove(shot({ createdAtMs: now - 30 * 60_000 }), on, now)).toBe(false);
    expect(dueForAutoApprove(shot({ suggested: "similar" }), on, now)).toBe(false);
    expect(dueForAutoApprove(shot({ status: "rejected" }), on, now)).toBe(false);
    expect(dueForAutoApprove(shot({ createdAtMs: null }), on, now)).toBe(false);
  });
});
