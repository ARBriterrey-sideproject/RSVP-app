import { describe, expect, it } from "vitest";
import { inferTier } from "@/lib/wedding/inferTier";

const events = [
  { id: "mehendi", tiers: ["full"] },
  { id: "haldi", tiers: ["full"] },
  { id: "wedding", tiers: ["full", "wedding_only"] },
  { id: "reception", tiers: ["full", "reception_only"] },
] as Parameters<typeof inferTier>[0];

describe("inferTier", () => {
  it("picks the narrowest tier that covers every attended event", () => {
    expect(inferTier(events, ["reception"])).toBe("reception_only");
    expect(inferTier(events, ["wedding"])).toBe("wedding_only");
  });

  it("widens to full when the party spans tiers", () => {
    expect(inferTier(events, ["wedding", "reception"])).toBe("full");
    expect(inferTier(events, ["haldi"])).toBe("full");
  });

  it("falls back to full when there is nothing to go on", () => {
    expect(inferTier(events, [])).toBe("full");
    expect(inferTier(events, ["unknown"])).toBe("full");
  });

  it("ignores an attended id that names an event no longer in the config", () => {
    expect(inferTier(events, ["reception", "sundowner"])).toBe("reception_only");
  });
});
