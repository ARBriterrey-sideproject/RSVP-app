import { describe, expect, it } from "vitest";
import { faceMinAge, isMinorFace } from "../../functions/src/faceAge";

describe("isMinorFace", () => {
  it("judges by the midpoint of the estimated range", () => {
    expect(isMinorFace({ Low: 25, High: 35 })).toBe(false);
    expect(isMinorFace({ Low: 4, High: 12 })).toBe(true);
    // 16-24 → 20: an adult. 10-18 → 14: a child.
    expect(isMinorFace({ Low: 16, High: 24 })).toBe(false);
    expect(isMinorFace({ Low: 10, High: 18 })).toBe(true);
  });

  it("treats exactly the minimum age as an adult", () => {
    expect(isMinorFace({ Low: 16, High: 20 })).toBe(false); // mid 18
    expect(isMinorFace({ Low: 15, High: 20 })).toBe(true); // mid 17.5
  });

  it("fails closed when there is no estimate", () => {
    expect(isMinorFace(undefined)).toBe(true);
    expect(isMinorFace(null)).toBe(true);
    expect(isMinorFace({})).toBe(true);
  });

  it("copes with a half-open range", () => {
    expect(isMinorFace({ Low: 30 })).toBe(false);
    expect(isMinorFace({ High: 9 })).toBe(true);
  });

  it("honours a different minimum age", () => {
    expect(isMinorFace({ Low: 16, High: 24 }, 21)).toBe(true);
    expect(isMinorFace({ Low: 4, High: 12 }, 5)).toBe(false);
  });
});

describe("faceMinAge", () => {
  it("defaults to 18", () => {
    expect(faceMinAge(undefined)).toBe(18);
    expect(faceMinAge("")).toBe(18);
    expect(faceMinAge("nope")).toBe(18);
    expect(faceMinAge("0")).toBe(18);
  });
  it("reads the env value", () => {
    expect(faceMinAge("21")).toBe(21);
  });
});
