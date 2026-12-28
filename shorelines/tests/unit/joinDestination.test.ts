import { describe, expect, it } from "vitest";
import type { WeddingConfig } from "../../src/content/schema";
import { photoUploadWindow } from "../../src/content/wedding";
import { weddingConfig } from "../../src/content/wedding.config";
import { joinDestination } from "../../src/lib/guest/joinDestination";
import { VENUE_JOIN_URL } from "../../src/lib/site";

const gallery = (galleryOpen: boolean): WeddingConfig => ({
  ...weddingConfig,
  photos: { ...weddingConfig.photos!, galleryOpen },
});

const { opensAt, closesAt } = photoUploadWindow(weddingConfig);
const DAY = 24 * 60 * 60 * 1000;
const before = new Date(opensAt.getTime() - DAY);
const during = new Date(opensAt.getTime() + 60_000);
const after = new Date(closesAt.getTime() + 60_000);

describe("where /join lands a guest", () => {
  it("is Photos while uploads are open, gallery or not", () => {
    expect(joinDestination(undefined, gallery(false), during)).toBe("/photos?src=qr");
  });

  it("is Photos while the gallery is open, before and after uploads", () => {
    expect(joinDestination(undefined, gallery(true), before)).toBe("/photos?src=qr");
    expect(joinDestination(undefined, gallery(true), after)).toBe("/photos?src=qr");
  });

  it("is Today when neither is open", () => {
    expect(joinDestination(undefined, gallery(false), before)).toBe("/today?tier=f");
    expect(joinDestination(undefined, gallery(false), after)).toBe("/today?tier=f");
  });

  it("keeps a destination the app asked for", () => {
    expect(joinDestination("/polls", gallery(true), during)).toBe("/polls");
    expect(joinDestination(["/today?tier=w", "/polls"], gallery(true), during)).toBe(
      "/today?tier=w"
    );
  });

  it.each(["https://evil.test", "//evil.test", "/\\evil.test", "today", "", `/${"a".repeat(300)}`])(
    "ignores the unsafe destination %j",
    (next) => {
      expect(joinDestination(next, gallery(false), before)).toBe("/today?tier=f");
    }
  );
});

it("prints the permanent address", () => {
  // On paper already. Changing this strands every printed code.
  expect(VENUE_JOIN_URL).toBe("https://amrutashubham.com/join");
});
