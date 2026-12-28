import { describe, expect, it } from "vitest";
import { weddingConfig } from "@/content/wedding";
import { inviteDays } from "@/lib/wedding/inviteDays";

/*
 * The family invite lists every event the mirror marks as attended, grouped by
 * calendar day in the wedding's own zone, days ascending. The 28th (the
 * Engagement — the only ceremony before the 29th) must lead the page when it is
 * on the reply, whatever "now" is and wherever the reader's browser is.
 */
const ALL_SIX = {
  engagement: true,
  mehendi: true,
  haldi: true,
  sangeet: true,
  wedding: true,
  reception: true,
};

const eventIds = (days: ReturnType<typeof inviteDays>["days"]) =>
  days.map(([key, entries]) => [
    key,
    entries.flatMap((e) => (e.kind === "event" ? [e.event.id] : [])),
  ]);

describe("inviteDays", () => {
  it("lists all six attended events, the 28th first, in date order", () => {
    const { days } = inviteDays("full", ALL_SIX, weddingConfig);
    expect(eventIds(days)).toEqual([
      ["2026-12-28", ["engagement"]],
      ["2026-12-29", ["haldi", "mehendi", "sangeet"]],
      ["2026-12-30", ["wedding", "reception"]],
    ]);
  });

  it("is not affected by the reader's time zone or the clock", () => {
    const realTz = process.env.TZ;
    for (const tz of ["Pacific/Honolulu", "Asia/Kolkata", "Pacific/Kiritimati"]) {
      process.env.TZ = tz;
      const { days } = inviteDays("full", ALL_SIX, weddingConfig);
      expect(days[0][0]).toBe("2026-12-28");
    }
    process.env.TZ = realTz;
  });

  it("starts on the 29th only when the reply does not attend the Engagement", () => {
    // The seed the first browser check used: engagement false, mehendi true.
    // Mehendi is on the 29th in the config, so nothing is dropped — the 28th
    // is simply absent from the reply.
    const { days, notOnReply } = inviteDays(
      "full",
      { ...ALL_SIX, engagement: false },
      weddingConfig
    );
    expect(days[0][0]).toBe("2026-12-29");
    expect(notOnReply.map((e) => e.id)).toEqual(["engagement"]);
  });

  it("drops the meals outside the days the family is here for", () => {
    const { days } = inviteDays("reception_only", { reception: true }, weddingConfig);
    expect(days.map(([k]) => k)).toEqual(["2026-12-30"]);
  });

  it("falls back to the whole tier when the reply names nothing", () => {
    const { days } = inviteDays("full", {}, weddingConfig);
    expect(days[0][0]).toBe("2026-12-28");
  });
});
