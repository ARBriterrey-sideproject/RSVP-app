import { describe, expect, it } from "vitest";
import { can, STAFF_ROLES } from "../../src/lib/auth/roles";
import { eventAt as serverEventAt } from "../../functions/src/gallerySort";
import { captureFromExif } from "../../functions/src/galleryExif";
import {
  eventAt,
  groupIntoSections,
  guestGalleryPhotos,
  placeOf,
  UNCATEGORIZED,
  type EventWindow,
} from "../../src/lib/gallery/sections";

/**
 * The single gallery's two pure decisions (docs/Single_Gallery_Plan.md §3):
 * when a photo was taken, and which event that puts it in. No emulator.
 */

describe("captureFromExif", () => {
  const camera = { Make: "Apple", Model: "iPhone 15 Pro" };

  it("uses the camera's own offset when it wrote one", () => {
    const info = captureFromExif({
      ...camera,
      DateTimeOriginal: "2026:12:29 19:42:10",
      OffsetTimeOriginal: "+05:30",
    });
    expect(info.capturedAt?.toISOString()).toBe("2026-12-29T14:12:10.000Z");
    expect(info.offsetSource).toBe("exif");
    expect(info.camera).toEqual({ make: "Apple", model: "iPhone 15 Pro" });
  });

  it("honours a foreign offset rather than assuming India", () => {
    const info = captureFromExif({
      ...camera,
      DateTimeOriginal: "2026:12:29 09:12:10",
      OffsetTimeOriginal: "+00:00",
    });
    expect(info.capturedAt?.toISOString()).toBe("2026-12-29T09:12:10.000Z");
  });

  it("assumes India time when the camera wrote no offset", () => {
    const info = captureFromExif({ Make: "Canon", DateTimeOriginal: "2026:12:30 10:15:00" });
    expect(info.capturedAt?.toISOString()).toBe("2026-12-30T04:45:00.000Z");
    expect(info.offsetSource).toBe("assumed-ist");
  });

  it("refuses a time with no camera make or model (an export or a screenshot)", () => {
    const info = captureFromExif({ DateTimeOriginal: "2026:12:29 19:42:10" });
    expect(info.capturedAt).toBeNull();
    expect(info.camera).toBeNull();
  });

  it("returns nothing for a stripped file (WhatsApp)", () => {
    expect(captureFromExif(undefined).capturedAt).toBeNull();
    expect(captureFromExif(null).capturedAt).toBeNull();
    expect(captureFromExif({}).capturedAt).toBeNull();
  });

  it("refuses placeholder, impossible and malformed dates", () => {
    for (const DateTimeOriginal of [
      "0000:00:00 00:00:00",
      "1970:01:01 00:00:00",
      "2026:02:31 10:00:00",
      "2026-12-29",
      "",
    ]) {
      expect(captureFromExif({ ...camera, DateTimeOriginal }).capturedAt).toBeNull();
    }
  });

  it("cleans NUL padding and ignores a nonsense offset", () => {
    const info = captureFromExif({
      Make: "SAMSUNG\u0000\u0000",
      DateTimeOriginal: "2026:12:29 19:42:10\u0000",
      OffsetTimeOriginal: "+99:99",
    });
    expect(info.camera?.make).toBe("SAMSUNG");
    expect(info.offsetSource).toBe("assumed-ist");
  });
});

const EVENTS: EventWindow[] = [
  { id: "engagement", startsAt: "2026-12-28T17:00:00+05:30", endsAt: "2026-12-28T18:30:00+05:30" },
  { id: "haldi", startsAt: "2026-12-29T08:00:00+05:30", endsAt: "2026-12-29T10:00:00+05:30" },
  { id: "sangeet", startsAt: "2026-12-29T18:30:00+05:30", endsAt: "2026-12-29T21:30:00+05:30" },
];
const at = (iso: string) => new Date(iso);

describe.each([["client", eventAt], ["server", serverEventAt]] as const)("%s eventAt", (_, eventAt) => {
  it("places a photo inside an event", () => {
    expect(eventAt(at("2026-12-29T19:42:00+05:30"), EVENTS)).toBe("sangeet");
  });

  it("allows 30 minutes either side, and not a minute more", () => {
    expect(eventAt(at("2026-12-29T18:00:00+05:30"), EVENTS)).toBe("sangeet");
    expect(eventAt(at("2026-12-29T22:00:00+05:30"), EVENTS)).toBe("sangeet");
    expect(eventAt(at("2026-12-29T17:59:00+05:30"), EVENTS)).toBeNull();
    expect(eventAt(at("2026-12-29T22:01:00+05:30"), EVENTS)).toBeNull();
  });

  it("leaves the gaps between events uncategorized", () => {
    expect(eventAt(at("2026-12-29T13:00:00+05:30"), EVENTS)).toBeNull();
  });

  it("refuses to choose when two moved events overlap", () => {
    const overlapping: EventWindow[] = [
      ...EVENTS,
      { id: "mehendi", startsAt: "2026-12-29T10:15:00+05:30", endsAt: "2026-12-29T12:00:00+05:30" },
    ];
    // 10:20 is inside Mehendi and inside Haldi's trailing margin.
    expect(eventAt(at("2026-12-29T10:20:00+05:30"), overlapping)).toBeNull();
  });

  it("has nothing to say about a photo without a capture time", () => {
    expect(eventAt(null, EVENTS)).toBeNull();
  });
});

describe("placeOf", () => {
  const WITH_WEDDING: EventWindow[] = [
    ...EVENTS,
    { id: "wedding", startsAt: "2026-12-30T10:00:00+05:30", endsAt: "2026-12-30T14:00:00+05:30" },
  ];

  it("lets an event staff picked win over the camera time", () => {
    expect(
      placeOf({ capturedAt: at("2026-12-29T19:00:00+05:30"), eventOverride: "wedding" }, WITH_WEDDING)
    ).toBe("wedding");
  });

  it("places an undated photo by the picked event alone", () => {
    expect(placeOf({ capturedAt: null, eventOverride: "sangeet" }, EVENTS)).toBe("sangeet");
  });

  it("places nothing when the picked event isn't in view, rather than guessing", () => {
    // e.g. the couple hid it, or it's outside a guest's invite.
    const withoutWedding = WITH_WEDDING.filter((event) => event.id !== "wedding");
    expect(
      placeOf(
        { capturedAt: at("2026-12-29T19:00:00+05:30"), eventOverride: "wedding" },
        withoutWedding
      )
    ).toBeNull();
  });

  it("falls back to the camera time when nothing was picked", () => {
    expect(placeOf({ capturedAt: at("2026-12-29T19:00:00+05:30") }, EVENTS)).toBe("sangeet");
  });
});

describe("groupIntoSections", () => {
  const photo = (id: string, captured: string | null, uploaded: string) => ({
    id,
    capturedAt: captured ? at(captured) : null,
    uploadedAt: at(uploaded),
  });

  it("orders sections by event, puts Uncategorized last, and drops empty ones", () => {
    const sections = groupIntoSections(
      [
        photo("a", "2026-12-29T19:00:00+05:30", "2026-12-29T19:05:00+05:30"),
        photo("b", null, "2026-12-29T19:10:00+05:30"),
        photo("c", "2026-12-28T17:30:00+05:30", "2026-12-30T09:00:00+05:30"),
        photo("d", null, "2026-12-30T12:00:00+05:30"),
      ],
      EVENTS
    );
    expect(sections.map((s) => s.id)).toEqual(["engagement", "sangeet", UNCATEGORIZED]);
    // Uncategorized runs newest upload first.
    expect(sections[2].photos.map((p) => p.id)).toEqual(["d", "b"]);
  });

  it("follows a moved event: the same photo lands in its new window", () => {
    const p = photo("a", "2026-12-29T12:00:00+05:30", "2026-12-29T12:05:00+05:30");
    expect(groupIntoSections([p], EVENTS)[0].id).toBe(UNCATEGORIZED);
    const moved = EVENTS.map((e) =>
      e.id === "haldi"
        ? { ...e, startsAt: "2026-12-29T11:00:00+05:30", endsAt: "2026-12-29T13:00:00+05:30" }
        : e
    );
    expect(groupIntoSections([p], moved)[0].id).toBe("haldi");
  });
});

describe("guestGalleryPhotos — one gallery, not event sections", () => {
  const at = (iso: string | null) => (iso ? new Date(iso) : null);
  const photo = (id: string, captured: string | null, extra: Record<string, unknown> = {}) => ({
    id,
    capturedAt: at(captured),
    uploadedAt: at("2026-12-31T00:00:00+05:30"),
    ...extra,
  });
  const WINDOWS = [
    { id: "haldi", startsAt: "2026-12-29T08:00:00+05:30", endsAt: "2026-12-29T11:00:00+05:30" },
    { id: "sangeet", startsAt: "2026-12-29T18:30:00+05:30", endsAt: "2026-12-29T23:00:00+05:30" },
    { id: "reception", startsAt: "2026-12-30T18:30:00+05:30", endsAt: "2026-12-30T23:00:00+05:30" },
  ];

  it("returns one flat list across events, oldest capture first", () => {
    const out = guestGalleryPhotos(
      [
        photo("s1", "2026-12-29T20:00:00+05:30"),
        photo("h1", "2026-12-29T09:00:00+05:30"),
        photo("r1", "2026-12-30T19:00:00+05:30"),
      ],
      WINDOWS,
      new Set(["haldi", "sangeet", "reception"])
    );
    expect(out.map((p) => p.id)).toEqual(["h1", "s1", "r1"]);
  });

  it("never shows a photo it can't place, nor one outside the guest's events", () => {
    const out = guestGalleryPhotos(
      [
        photo("nowhere", "2026-12-29T14:00:00+05:30"),
        photo("notime", null),
        photo("sangeet", "2026-12-29T20:00:00+05:30"),
        photo("named", null, { eventOverride: "reception" }),
      ],
      WINDOWS,
      new Set(["reception"])
    );
    expect(out.map((p) => p.id)).toEqual(["named"]);
  });
});

it("lets the photographer lane hide photos without granting gallery management", () => {
  for (const role of [...STAFF_ROLES, null]) {
    expect(can(role, "hideGalleryPhotos")).toBe(role !== null && role !== "dj");
    expect(can(role, "manageGallery")).toBe(role === "couple" || role === "admin");
  }
});
