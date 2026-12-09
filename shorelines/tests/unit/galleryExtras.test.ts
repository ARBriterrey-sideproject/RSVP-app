import { describe, expect, it } from "vitest";
import QRCode from "qrcode";
import {
  indiaDay,
  summariseGalleryActivity,
  type PhotoRow,
} from "../../functions/src/galleryActivity";
import { applyOverlay } from "../../src/content/overlay";
import type { WeddingConfig } from "../../src/content/schema";
import { composeQrPoster, photosQrCaption, photosQrUrl } from "../../src/lib/gallery/commonQr";

/**
 * Gallery extras' pure parts (docs/face-search/Gallery_Extras.md): the
 * analytics arithmetic, the download defaults the overlay merges, and the
 * printable QR. No emulator.
 */

const at = (iso: string) => Date.parse(iso);

function photo(id: string, extra: Partial<PhotoRow> = {}): PhotoRow {
  return {
    id,
    status: "ready",
    visible: true,
    reviewed: true,
    faceStatus: null,
    uploadedAt: at("2026-12-29T10:00:00+05:30"),
    thumbUrl: `https://example.test/${id}.jpg`,
    ...extra,
  };
}

describe("indiaDay", () => {
  it("rolls over at midnight in India, not UTC", () => {
    // 20:00 UTC on the 28th is 01:30 on the 29th in India.
    expect(indiaDay(at("2026-12-28T20:00:00Z"))).toBe("2026-12-29");
    expect(indiaDay(at("2026-12-28T18:29:00Z"))).toBe("2026-12-28");
  });
});

describe("summariseGalleryActivity", () => {
  // A scripted evening: 3 QR opens by 2 guests, 5 downloads by 2 guests (one
  // full size), 2 searches (one found nothing).
  const summary = summariseGalleryActivity({
    events: [
      { uid: "a", kind: "qr_open", at: at("2026-12-29T19:00:00+05:30") },
      { uid: "a", kind: "qr_open", at: at("2026-12-29T19:05:00+05:30") },
      { uid: "b", kind: "qr_open", at: at("2026-12-29T19:10:00+05:30") },
      { uid: "a", kind: "gallery_open", at: at("2026-12-29T19:11:00+05:30") },
      { uid: "a", kind: "download", at: at("2026-12-29T19:12:00+05:30"), size: "web" },
      { uid: "a", kind: "download", at: at("2026-12-29T19:13:00+05:30"), size: "web" },
      { uid: "a", kind: "download", at: at("2026-12-30T00:30:00+05:30"), size: "web" },
      { uid: "b", kind: "download", at: at("2026-12-30T09:00:00+05:30"), size: "original" },
      { uid: "b", kind: "download", at: at("2026-12-30T09:01:00+05:30"), size: null },
      { uid: "b", kind: "view", at: at("2026-12-30T09:01:00+05:30") },
    ],
    searches: [
      { uid: "a", matches: 4, at: at("2026-12-29T20:00:00+05:30") },
      { uid: "b", matches: 0, at: at("2026-12-30T08:00:00+05:30") },
    ],
    favourites: [
      { uid: "a", photoId: "p1" },
      { uid: "b", photoId: "p1" },
      { uid: "b", photoId: "p2" },
      { uid: "c", photoId: "gone" },
    ],
    photos: [
      photo("p1"),
      photo("p2", { visible: false }),
      photo("p3", { visible: false, reviewed: false, faceStatus: "indexed" }),
      photo("p4", { status: "processing", visible: false, reviewed: false, uploadedAt: at("2026-12-30T11:00:00+05:30") }),
    ],
  });

  it("counts guests once however often they acted", () => {
    expect(summary.tiles.guestsViaQr).toBe(2);
    expect(summary.tiles.guestsOpenedGallery).toBe(1);
    expect(summary.tiles.guestsDownloaded).toBe(2);
  });

  it("counts every download, split by size", () => {
    expect(summary.tiles.downloads).toBe(5);
    expect(summary.tiles.downloadsOriginal).toBe(1);
    expect(summary.tiles.downloadsWeb).toBe(4);
  });

  it("works out the search success rate", () => {
    expect(summary.tiles.faceSearches).toBe(2);
    expect(summary.tiles.faceSearchGuests).toBe(2);
    expect(summary.tiles.faceSearchSuccessRate).toBe(0.5);
  });

  it("buckets per India-time day", () => {
    expect(summary.days).toEqual([
      { day: "2026-12-29", searches: 1, searchSuccesses: 1, uploads: 3, downloads: 2 },
      { day: "2026-12-30", searches: 1, searchSuccesses: 0, uploads: 1, downloads: 3 },
    ]);
  });

  it("ranks favourites and marks hidden or missing photos", () => {
    expect(summary.tiles.favourites).toBe(4);
    expect(summary.tiles.guestsFavouriting).toBe(3);
    expect(summary.topFavourites[0]).toMatchObject({ photoId: "p1", hearts: 2, visible: true });
    expect(summary.topFavourites.find((f) => f.photoId === "p2")?.visible).toBe(false);
    expect(summary.topFavourites.find((f) => f.photoId === "gone")?.thumbUrl).toBeNull();
  });

  it("reports pipeline health, and face status only once there is one", () => {
    expect(summary.pipeline).toMatchObject({
      total: 4,
      status: { ready: 3, processing: 1 },
      approved: 1,
      awaitingApproval: 1,
      hidden: 1,
      faceStatus: { indexed: 1 },
    });
    const empty = summariseGalleryActivity({ events: [], searches: [], favourites: [], photos: [photo("x")] });
    expect(empty.pipeline.faceStatus).toBeNull();
    expect(empty.tiles.faceSearchSuccessRate).toBeNull();
  });
});

describe("download settings in the overlay", () => {
  const config = {
    events: [],
    schedule: [],
    photos: { uploadsCloseAt: "2027-01-15T23:59:59+05:30" },
  } as unknown as WeddingConfig;

  it("defaults to web downloads on and full size off", () => {
    const merged = applyOverlay(config, { galleryOpen: true });
    expect(merged.photos?.downloadsEnabled).toBe(true);
    expect(merged.photos?.originalDownloads).toBe(false);
  });

  it("carries the couple's switches through", () => {
    const merged = applyOverlay(config, { downloadsEnabled: false, originalDownloads: true });
    expect(merged.photos?.downloadsEnabled).toBe(false);
    expect(merged.photos?.originalDownloads).toBe(true);
  });
});

describe("the common QR", () => {
  it("points at the Photos tab with the scan marker", () => {
    expect(photosQrUrl("https://www.amrutashubham.com/")).toBe(
      "https://www.amrutashubham.com/photos?src=qr"
    );
    expect(photosQrCaption("https://www.amrutashubham.com")).toBe("www.amrutashubham.com/photos");
  });

  it("wraps the code in a print-sized poster with the caption under it", async () => {
    const qr = await QRCode.toString("https://example.test/photos?src=qr", {
      type: "svg",
      errorCorrectionLevel: "H",
      margin: 4,
    });
    const svg = composeQrPoster(qr, { heading: "Scan to find your photos", address: "a & b/photos" });
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="60mm"/);
    expect(svg).toContain("Scan to find your photos");
    expect(svg).toContain("a &amp; b/photos");
    expect(() => composeQrPoster("<svg/>", { heading: "", address: "" })).toThrow();
  });
});

describe("the most-loved photographers", () => {
  const hearts = (photoId: string, ...uids: string[]) => uids.map((uid) => ({ uid, photoId }));
  const board = (photos: PhotoRow[], favourites: { uid: string; photoId: string }[]) =>
    summariseGalleryActivity({ events: [], searches: [], favourites, photos });

  it("adds up hearts per person, leaving out their own and hidden photos", () => {
    const summary = board(
      [
        photo("a1", { ownerUid: "asha", credit: "Asha" }),
        photo("a2", { ownerUid: "asha" }),
        photo("a3", { ownerUid: "asha", credit: "Asha", visible: false }),
        photo("b1", { ownerUid: "official-ravi", credit: "Ravi Studio" }),
        photo("c1", { ownerUid: "nameless" }),
        photo("d1", { ownerUid: "unloved", credit: "Dev" }),
      ],
      [
        ...hearts("a1", "asha", "x", "y"),
        ...hearts("a2", "x", "z"),
        ...hearts("a3", "x", "y", "z"),
        ...hearts("b1", "x", "y"),
        ...hearts("c1", "x"),
        ...hearts("d1", "unloved"),
      ]
    );
    expect(summary.leaderboard).toEqual([
      // asha: x, y on a1 and x, z on a2. Their own heart and a3's don't count.
      { name: "Asha", official: false, hearts: 4, fans: 3, photos: 2, topThumbUrl: "https://example.test/a1.jpg" },
      { name: "Ravi Studio", official: true, hearts: 2, fans: 2, photos: 1, topThumbUrl: "https://example.test/b1.jpg" },
      { name: null, official: false, hearts: 1, fans: 1, photos: 1, topThumbUrl: "https://example.test/c1.jpg" },
    ]);
    expect(summary.topFavourites.find((f) => f.photoId === "a1")?.credit).toBe("Asha");
    expect(summary.topFavourites.find((f) => f.photoId === "c1")?.credit).toBeNull();
  });

  it("breaks a tie on hearts by more fans, then by fewer photos", () => {
    const summary = board(
      [
        photo("n1", { ownerUid: "narrow", credit: "Narrow" }),
        photo("n2", { ownerUid: "narrow", credit: "Narrow" }),
        photo("w1", { ownerUid: "wide", credit: "Wide" }),
        photo("w2", { ownerUid: "wide", credit: "Wide" }),
        photo("o1", { ownerUid: "one", credit: "One" }),
      ],
      [...hearts("n1", "x"), ...hearts("n2", "x"), ...hearts("w1", "x", "y"), ...hearts("o1", "x", "y")]
    );
    expect(summary.leaderboard.map((row) => row.name)).toEqual(["One", "Wide", "Narrow"]);
  });
});
