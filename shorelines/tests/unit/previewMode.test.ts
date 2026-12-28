import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAsOf } from "@/lib/wedding/asOf";
import { PREVIEW_AS_OF, isPreviewMode, withPreviewFeatures } from "@/lib/wedding/preview";

/*
 * Preview mode must never reach production: VERCEL_ENV=production wins over
 * the local switch, and a production build without preview ignores ?asOf=.
 */
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("isPreviewMode", () => {
  it("is on for a Vercel preview deployment", () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    expect(isPreviewMode()).toBe(true);
  });

  it("is off on Vercel production, even with the local switch set", () => {
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("SHORELINES_PREVIEW_MODE", "1");
    expect(isPreviewMode()).toBe(false);
  });

  it("follows the local switch off Vercel", () => {
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("SHORELINES_PREVIEW_MODE", "1");
    expect(isPreviewMode()).toBe(true);
    vi.stubEnv("SHORELINES_PREVIEW_MODE", "");
    expect(isPreviewMode()).toBe(false);
  });
});

describe("resolveAsOf", () => {
  it("ignores ?asOf= on a production build", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "production");
    expect(resolveAsOf("2026-12-29T10:00:00+05:30")).toBeUndefined();
    expect(resolveAsOf(undefined)).toBeUndefined();
  });

  it("defaults to the preview instant on a preview build, and honours ?asOf=", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "preview");
    expect(resolveAsOf(undefined)?.toISOString()).toBe(new Date(PREVIEW_AS_OF).toISOString());
    expect(resolveAsOf("nonsense")?.toISOString()).toBe(new Date(PREVIEW_AS_OF).toISOString());
    expect(resolveAsOf("2026-12-30T11:00:00+05:30")?.toISOString()).toBe(
      "2026-12-30T05:30:00.000Z"
    );
  });

  it("has no default in plain local dev", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("SHORELINES_PREVIEW_MODE", "");
    expect(resolveAsOf(undefined)).toBeUndefined();
  });
});

describe("withPreviewFeatures", () => {
  it("switches every guest feature on and keeps stored times", () => {
    const out = withPreviewFeatures({
      events: { sangeet: { startsAt: "2026-12-29T19:00:00+05:30" } },
      songQueueOffEventIds: ["sangeet"],
      galleryOpen: false,
    });
    expect(out).toMatchObject({
      events: { sangeet: { startsAt: "2026-12-29T19:00:00+05:30" } },
      songRequestsOverride: true,
      songQueueOffEventIds: [],
      galleryOpen: true,
      faceSearchEnabled: true,
      chatOpen: true,
      djGuestFeatures: true,
    });
  });

  it("works with no stored overlay", () => {
    expect(withPreviewFeatures(null).galleryOpen).toBe(true);
  });
});
