/**
 * The gallery activity numbers behind the dashboard's "Gallery activity"
 * panel, as a pure function over plain rows. Kept apart from the callable in
 * galleryExtras.ts so it can be unit-tested without an emulator (and without
 * shared.ts running `initializeApp()` on import), the same split as
 * gallerySort.ts.
 *
 * Every "guests" figure counts distinct uids, never rows. The activity log is
 * a direct client write (firestore.rules), so one guest can add rows at will;
 * a distinct count is what a scripted guest can't inflate past one.
 */

export const GALLERY_EVENT_KINDS = [
  "qr_open",
  "gallery_open",
  "view",
  "favourite",
  "unfavourite",
  "download",
  "upload",
] as const;
export type GalleryEventKind = (typeof GALLERY_EVENT_KINDS)[number];

export interface ActivityEventRow {
  uid: string;
  kind: string;
  /** Milliseconds since the epoch; `null` for a row whose timestamp didn't resolve. */
  at: number | null;
  /** `meta.size` for a download. */
  size?: string | null;
}

export interface SearchRow {
  uid: string;
  matches: number;
  at: number | null;
}

export interface PhotoRow {
  id: string;
  status: string;
  visible: boolean;
  /** Staff have approved, hidden or starred it at least once. */
  reviewed: boolean;
  faceStatus: string | null;
  uploadedAt: number | null;
  thumbUrl: string | null;
}

export interface GalleryActivity {
  tiles: {
    guestsViaQr: number;
    guestsOpenedGallery: number;
    guestsDownloaded: number;
    downloads: number;
    downloadsWeb: number;
    downloadsOriginal: number;
    favourites: number;
    guestsFavouriting: number;
    faceSearches: number;
    faceSearchGuests: number;
    /** Searches that returned at least one photo, over all searches. `null` before the first. */
    faceSearchSuccessRate: number | null;
  };
  /** One row per India-time calendar day that had anything, oldest first. */
  days: {
    day: string;
    searches: number;
    searchSuccesses: number;
    uploads: number;
    downloads: number;
  }[];
  topFavourites: {
    photoId: string;
    hearts: number;
    thumbUrl: string | null;
    visible: boolean;
  }[];
  pipeline: {
    total: number;
    status: Record<string, number>;
    approved: number;
    awaitingApproval: number;
    hidden: number;
    /** `null` when no photo carries a `faceStatus` yet. */
    faceStatus: Record<string, number> | null;
  };
}

const IST_OFFSET_MS = 330 * 60 * 1000;

/** The India-time calendar day an instant falls on, as YYYY-MM-DD. */
export function indiaDay(ms: number): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export const TOP_FAVOURITES = 20;

export function summariseGalleryActivity(input: {
  events: ActivityEventRow[];
  searches: SearchRow[];
  favourites: { uid: string; photoId: string }[];
  photos: PhotoRow[];
}): GalleryActivity {
  const { events, searches, favourites, photos } = input;

  const guests = (kind: GalleryEventKind) =>
    new Set(events.filter((e) => e.kind === kind && e.uid).map((e) => e.uid)).size;
  const downloads = events.filter((e) => e.kind === "download");

  const days = new Map<string, GalleryActivity["days"][number]>();
  const day = (ms: number | null) => {
    if (ms === null || !Number.isFinite(ms)) return null;
    const key = indiaDay(ms);
    let row = days.get(key);
    if (!row) {
      row = { day: key, searches: 0, searchSuccesses: 0, uploads: 0, downloads: 0 };
      days.set(key, row);
    }
    return row;
  };

  for (const search of searches) {
    const row = day(search.at);
    if (!row) continue;
    row.searches += 1;
    if (search.matches > 0) row.searchSuccesses += 1;
  }
  // Uploads come from the photos themselves, not the log: every upload has a
  // doc, including ones made before logging existed or from a client whose
  // log write failed.
  for (const photo of photos) {
    const row = day(photo.uploadedAt);
    if (row) row.uploads += 1;
  }
  for (const download of downloads) {
    const row = day(download.at);
    if (row) row.downloads += 1;
  }

  const hearts = new Map<string, number>();
  for (const fav of favourites) {
    hearts.set(fav.photoId, (hearts.get(fav.photoId) ?? 0) + 1);
  }
  const photoById = new Map(photos.map((p) => [p.id, p]));
  const topFavourites = [...hearts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TOP_FAVOURITES)
    .map(([photoId, count]) => {
      const photo = photoById.get(photoId);
      return {
        photoId,
        hearts: count,
        thumbUrl: photo?.thumbUrl ?? null,
        visible: photo?.visible === true,
      };
    });

  const status: Record<string, number> = {};
  const faceStatus: Record<string, number> = {};
  let anyFace = false;
  let approved = 0;
  let awaitingApproval = 0;
  let hidden = 0;
  for (const photo of photos) {
    status[photo.status] = (status[photo.status] ?? 0) + 1;
    if (photo.faceStatus) {
      anyFace = true;
      faceStatus[photo.faceStatus] = (faceStatus[photo.faceStatus] ?? 0) + 1;
    }
    if (photo.visible) approved += 1;
    else if (photo.status === "ready" && !photo.reviewed) awaitingApproval += 1;
    else if (photo.status === "ready") hidden += 1;
  }

  const successes = searches.filter((s) => s.matches > 0).length;

  return {
    tiles: {
      guestsViaQr: guests("qr_open"),
      guestsOpenedGallery: guests("gallery_open"),
      guestsDownloaded: guests("download"),
      downloads: downloads.length,
      downloadsWeb: downloads.filter((d) => d.size !== "original").length,
      downloadsOriginal: downloads.filter((d) => d.size === "original").length,
      favourites: favourites.length,
      guestsFavouriting: new Set(favourites.map((f) => f.uid)).size,
      faceSearches: searches.length,
      faceSearchGuests: new Set(searches.map((s) => s.uid).filter(Boolean)).size,
      faceSearchSuccessRate: searches.length ? successes / searches.length : null,
    },
    days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    topFavourites,
    pipeline: {
      total: photos.length,
      status,
      approved,
      awaitingApproval,
      hidden,
      faceStatus: anyFace ? faceStatus : null,
    },
  };
}
