import { describe, expect, it } from "vitest";
import {
  songRequestState,
  takesSongRequests,
} from "@/lib/wedding/songRequestWindow";

const sangeet = { id: "sangeet", startsAt: "2026-12-29T18:30:00+05:30" };

function state(time: string, override = false, off: string[] = []) {
  return songRequestState({
    event: sangeet,
    now: new Date(`2026-12-29T${time}+05:30`),
    override,
    queueOffEventIds: off,
  });
}

describe("songRequestState", () => {
  it("closes 30 minutes before the start", () => {
    expect(state("17:59:59")).toBe("open");
    expect(state("18:00:00")).toBe("closed");
  });

  it("stays open past the cutoff only with the override", () => {
    expect(state("17:00:00", true)).toBe("open");
    expect(state("20:00:00", true)).toBe("override");
  });

  it("is unavailable with the queue off, override or not", () => {
    expect(state("12:00:00", false, ["sangeet"])).toBe("unavailable");
    expect(state("20:00:00", true, ["sangeet"])).toBe("unavailable");
  });

  it("is unavailable to a guest with no Sangeet", () => {
    expect(
      songRequestState({
        event: undefined,
        now: new Date("2026-12-29T12:00:00+05:30"),
        override: true,
        queueOffEventIds: [],
      })
    ).toBe("unavailable");
  });
});

it("takes requests only while open or held open", () => {
  expect(
    (["unavailable", "open", "override", "closed"] as const).filter(takesSongRequests)
  ).toEqual(["open", "override"]);
});
