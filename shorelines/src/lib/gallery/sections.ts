/**
 * Which event a gallery photo belongs to — derived on every read, never stored.
 *
 * Same shape of decision as `mealsForEvents`: the answer is computed from the
 * *live* event times, so if the couple move a ceremony from the dashboard its
 * photos move with it and nothing stored goes stale. See
 * docs/Single_Gallery_Plan.md §3.
 *
 * Staff can also name the event by hand when they approve a photo
 * (`eventOverride`), which wins over the camera time. Nothing else is stored.
 *
 * The rule is "sure, or Uncategorized". A photo is placed only when its
 * capture time (already filtered server-side to camera-written EXIF, see
 * functions/src/galleryExif.ts) falls inside exactly one event's window,
 * widened by `GALLERY_EVENT_MARGIN_MS` either side. No capture time, a time
 * between events, or a time matching two events: Uncategorized.
 */

export const GALLERY_EVENT_MARGIN_MS = 30 * 60 * 1000;

/** The section id for everything the rule can't place. */
export const UNCATEGORIZED = "uncategorized" as const;

export interface EventWindow {
  id: string;
  startsAt: string;
  endsAt: string;
}

/**
 * The event id whose window contains `at`, or `null`. Two matches is `null`
 * too: the margins can only overlap if the couple move two ceremonies within
 * an hour of each other, and a guess between them is exactly what this rule
 * exists to refuse.
 */
export function eventAt(
  at: Date | null,
  events: readonly EventWindow[],
  marginMs: number = GALLERY_EVENT_MARGIN_MS
): string | null {
  if (!at) return null;
  const t = at.getTime();
  if (Number.isNaN(t)) return null;

  let found: string | null = null;
  for (const event of events) {
    const start = Date.parse(event.startsAt);
    const end = Date.parse(event.endsAt);
    if (Number.isNaN(start) || Number.isNaN(end)) continue;
    if (t >= start - marginMs && t <= end + marginMs) {
      if (found !== null) return null;
      found = event.id;
    }
  }
  return found;
}

/**
 * Where one photo goes: the event staff named, if it is among `events`, else
 * the camera-time rule. An override naming an event that isn't in `events`
 * (hidden by the couple, or outside a guest's view) places nothing — it does
 * not fall back to the camera time, since staff already said where it belongs.
 */
export function placeOf(
  photo: { capturedAt: Date | null; eventOverride?: string | null },
  events: readonly EventWindow[]
): string | null {
  if (photo.eventOverride) {
    return events.some((event) => event.id === photo.eventOverride)
      ? photo.eventOverride
      : null;
  }
  return eventAt(photo.capturedAt, events);
}

export interface Section<T> {
  /** An event id, or `UNCATEGORIZED`. */
  id: string;
  photos: T[];
}

/**
 * Groups photos into sections in the order given by `eventOrder`, then
 * Uncategorized last. Empty sections are dropped. Within a section, photos run
 * oldest first by capture time; Uncategorized runs by upload time, newest
 * first, since it has no trustworthy capture time to order by.
 *
 * `events` decides placement; `eventOrder` only decides display order, so a
 * guest's own events can be listed first without changing where a photo goes.
 */
export function groupIntoSections<
  T extends {
    capturedAt: Date | null;
    uploadedAt: Date | null;
    eventOverride?: string | null;
  },
>(
  photos: readonly T[],
  events: readonly EventWindow[],
  eventOrder: readonly string[] = events.map((e) => e.id)
): Section<T>[] {
  const buckets = new Map<string, T[]>();
  for (const photo of photos) {
    const id = placeOf(photo, events) ?? UNCATEGORIZED;
    const list = buckets.get(id);
    if (list) list.push(photo);
    else buckets.set(id, [photo]);
  }

  const time = (d: Date | null) => (d ? d.getTime() : 0);
  const out: Section<T>[] = [];
  const seen = new Set<string>();
  for (const id of [...eventOrder, ...events.map((e) => e.id)]) {
    if (seen.has(id)) continue;
    seen.add(id);
    const list = buckets.get(id);
    if (!list?.length) continue;
    out.push({
      id,
      photos: [...list].sort((a, b) => time(a.capturedAt) - time(b.capturedAt)),
    });
  }
  const rest = buckets.get(UNCATEGORIZED);
  if (rest?.length) {
    out.push({
      id: UNCATEGORIZED,
      photos: [...rest].sort((a, b) => time(b.uploadedAt) - time(a.uploadedAt)),
    });
  }
  return out;
}

/**
 * The guest gallery as one feed, not event sections: the photos placed in one
 * of `allowedIds` (the guest's own tier's events), oldest capture first.
 *
 * Placement still decides *whether* a photo shows — so approval-first holds and
 * nothing Uncategorized ever reaches a guest, and a photo from a ceremony
 * outside their invite stays out — but no heading names an event any more.
 * `eventId`-style placement data is untouched; only the presentation is flat.
 */
export function guestGalleryPhotos<
  T extends {
    capturedAt: Date | null;
    uploadedAt: Date | null;
    eventOverride?: string | null;
  },
>(
  photos: readonly T[],
  events: readonly EventWindow[],
  allowedIds: ReadonlySet<string>
): T[] {
  const time = (d: Date | null) => (d ? d.getTime() : 0);
  return photos
    .filter((photo) => {
      const place = placeOf(photo, events);
      return place !== null && allowedIds.has(place);
    })
    .sort(
      (a, b) =>
        time(a.capturedAt) - time(b.capturedAt) ||
        time(a.uploadedAt) - time(b.uploadedAt)
    );
}
