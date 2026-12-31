import { describe, expect, it } from "vitest";
import { applyOverlay } from "@/content/overlay";
import { getWeddingConfig, isWeddingLive, isWeddingOver, weddingWindow } from "@/content/wedding";
import type { WeddingConfig } from "@/content/schema";

const config = getWeddingConfig();
const { startsAt, endsAt } = weddingWindow(config);
const at = (date: Date, ms: number) => new Date(date.getTime() + ms);
const withStaysLive = (staysLive?: boolean): WeddingConfig => ({
  ...config,
  dates: { ...config.dates, staysLive },
});

describe("isWeddingLive", () => {
  it("stays live after the last event for this wedding", () => {
    expect(isWeddingLive(config, at(endsAt, 1))).toBe(true);
    expect(isWeddingLive(config, new Date("2027-03-01T12:00:00+05:30"))).toBe(true);
  });

  it("still waits for the wedding to start", () => {
    expect(isWeddingLive(config, at(startsAt, -1))).toBe(false);
    expect(isWeddingLive(config, startsAt)).toBe(true);
  });

  it("closes with the window when staysLive is off", () => {
    for (const off of [withStaysLive(undefined), withStaysLive(false)]) {
      expect(isWeddingLive(off, endsAt)).toBe(true);
      expect(isWeddingLive(off, at(endsAt, 1))).toBe(false);
    }
  });

  it("keeps the setting when the dashboard's saved times are merged in", () => {
    const live = applyOverlay(config, {
      events: {
        haldi: { startsAt: "2026-12-29T11:30:00+05:30", endsAt: "2026-12-29T13:30:00+05:30" },
      },
      hiddenEventIds: [],
      galleryOpen: true,
    } as never);
    expect(isWeddingLive(live, at(endsAt, 1))).toBe(true);
  });
});

/** What turns Today into the couple's thank-you. */
describe("when the wedding is over", () => {
  const config = getWeddingConfig();
  const reception = config.events.find((e) => e.id === "reception")!;
  const end = new Date(reception.endsAt);

  it("is the moment the last event ends, and stays that way", () => {
    expect(isWeddingOver(config, at(end, -1))).toBe(false);
    expect(isWeddingOver(config, end)).toBe(true);
    expect(isWeddingOver(config, at(end, 400 * 24 * 60 * 60 * 1000))).toBe(true);
  });

  it("isn't over between two events", () => {
    const haldi = config.events.find((e) => e.id === "haldi")!;
    expect(isWeddingOver(config, new Date(haldi.endsAt))).toBe(false);
  });

  it("follows a Reception the dashboard has moved later", () => {
    const later = "2026-12-30T23:00:00+05:30";
    const live = applyOverlay(config, {
      events: {
        reception: { startsAt: reception.startsAt, endsAt: later },
      },
    });
    expect(isWeddingOver(live, end)).toBe(false);
    expect(isWeddingOver(live, new Date(later))).toBe(true);
  });
});
