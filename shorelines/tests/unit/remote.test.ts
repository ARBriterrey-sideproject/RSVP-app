import { describe, expect, it } from "vitest";
import { isRemoteGuest } from "@/lib/guest/remote";

describe("isRemoteGuest", () => {
  it("is true when every event is declined", () => {
    expect(
      isRemoteGuest({ loaded: true, perEventAttendance: { a: false, b: false } })
    ).toBe(true);
  });
  it("is false when any event is attended", () => {
    expect(
      isRemoteGuest({ loaded: true, perEventAttendance: { a: false, b: true } })
    ).toBe(false);
  });
  it("is false while not loaded", () => {
    expect(
      isRemoteGuest({ loaded: false, perEventAttendance: { a: false } })
    ).toBe(false);
  });
  it("is false when there is no reply", () => {
    expect(isRemoteGuest({ loaded: true, perEventAttendance: null })).toBe(false);
  });
  it("is false for an empty map", () => {
    expect(isRemoteGuest({ loaded: true, perEventAttendance: {} })).toBe(false);
  });
});
