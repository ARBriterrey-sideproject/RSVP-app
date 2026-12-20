import { describe, expect, it } from "vitest";
import { applyOverlay, mealsHidden } from "@/content/overlay";
import type { WeddingConfig } from "@/content/schema";

/*
 * Hiding the meals empties `config.schedule` below every derivation, so
 * `mealsForEvents` / `scheduleTimeline` give every guest screen nothing to
 * show. Staff read with `includeHidden` and keep them.
 */
const config = {
  events: [
    {
      id: "haldi",
      startsAt: "2026-12-29T08:00:00+05:30",
      endsAt: "2026-12-29T11:00:00+05:30",
      tiers: ["full"],
    },
  ],
  schedule: [
    { id: "breakfast-29", name: "Breakfast", startsAt: "2026-12-29T08:00:00+05:30" },
    { id: "lunch-29", name: "Lunch", startsAt: "2026-12-29T13:00:00+05:30" },
  ],
  hiddenEventIds: [],
} as unknown as WeddingConfig;

describe("mealsHidden in the runtime overlay", () => {
  it("is off when absent or false", () => {
    expect(mealsHidden(null)).toBe(false);
    expect(mealsHidden({})).toBe(false);
    expect(mealsHidden({ mealsHidden: false })).toBe(false);
    expect(applyOverlay(config, { mealsHidden: false }).schedule).toHaveLength(2);
  });

  it("empties the schedule guests are given, and leaves the ceremonies alone", () => {
    const guest = applyOverlay(config, { mealsHidden: true });
    expect(guest.schedule).toEqual([]);
    expect(guest.events.map((e) => e.id)).toEqual(["haldi"]);
  });

  it("keeps the meals, with their moved times, for staff", () => {
    const staff = applyOverlay(
      config,
      {
        mealsHidden: true,
        schedule: { "lunch-29": { startsAt: "2026-12-29T13:30:00+05:30" } },
      },
      { includeHidden: true }
    );
    expect(staff.schedule.map((m) => m.id)).toEqual(["breakfast-29", "lunch-29"]);
    expect(staff.schedule[1].startsAt).toBe("2026-12-29T13:30:00+05:30");
  });
});
