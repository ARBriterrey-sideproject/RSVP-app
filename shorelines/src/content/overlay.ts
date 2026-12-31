/**
 * MERGING THE RUNTIME OVERLAY ONTO THE COMPILED CONFIG.
 *
 * Core, not instance: nothing here is a fact about anybody's wedding. It is one
 * pure function plus the guards that keep a bad document from taking the site
 * down, and it is the only place the two halves of a wedding's facts meet.
 *
 * Where this sits matters. The merge happens *below* every derivation in
 * `wedding.ts` — `mealsForEvents`, `eventsForTier`, every formatter — because
 * those read times and compute from them. A merge applied above the derivations
 * would move an event on screen while `mealsForEvents` went on windowing meals
 * against the literal, and a guest would quietly be shown the wrong meals with
 * nothing failing anywhere. Merge first, derive second, always.
 */

import type {
  ScheduleItem,
  WeddingConfig,
  WeddingEvent,
  WeddingOverlay,
} from "./schema";

/**
 * The config as it should be rendered right now.
 *
 * Field-by-field, `overlay ?? literal`. An absent overlay returns the literal
 * unchanged — and by identity, not a copy, so the common path costs nothing.
 *
 * This function never throws and never rejects a document. A bad value is
 * dropped and the literal shows through, which is the only acceptable failure
 * mode for a page a guest opens at a venue: the times may be stale, but there
 * is always a time. The callable is where a bad write is *refused*; this is the
 * second line, for anything that got in before the validation did.
 */
export function applyOverlay(
  config: WeddingConfig,
  overlay: WeddingOverlay | null | undefined,
  { includeHidden = false }: { includeHidden?: boolean } = {}
): WeddingConfig {
  if (!overlay) {
    const hidden = includeHidden ? [] : hiddenEventIds(null, config);
    return hidden.length
      ? { ...config, events: config.events.filter((e) => !hidden.includes(e.id)) }
      : config;
  }

  const merged = mergeEvents(config.events, overlay);
  /*
   * Hidden meals: the schedule items go, below every derivation, so
   * `mealsForEvents` and `scheduleTimeline` hand every guest screen an empty
   * meal list with no per-screen code. Staff (`includeHidden`) keep them, so
   * the dashboard can still move a meal and show them again.
   */
  const schedule =
    !includeHidden && mealsHidden(overlay)
      ? []
      : mergeSchedule(config.schedule, overlay);

  /*
   * Hidden events go *after* the time merge and before anything derives from
   * the list, for the same reason the merge sits low: `eventsForTier`,
   * `mealsForEvents`, the landing, Today and the RSVP picker all read
   * `config.events`, so dropping it here hides the event everywhere at once
   * — including the meals that only fell inside its window.
   */
  const hidden = includeHidden ? [] : hiddenEventIds(overlay, config);
  const events = hidden.length
    ? merged.filter((event) => !hidden.includes(event.id))
    : merged;

  return { ...config, events, schedule, photos: mergePhotos(config, overlay) };
}

/**
 * The gallery settings. A close date that doesn't parse is dropped, like a bad
 * event time, and the literal's date shows through.
 */
function mergePhotos(
  config: WeddingConfig,
  overlay: WeddingOverlay
): WeddingConfig["photos"] {
  const closeAt =
    typeof overlay.photoUploadsCloseAt === "string" &&
    !Number.isNaN(Date.parse(overlay.photoUploadsCloseAt))
      ? overlay.photoUploadsCloseAt
      : undefined;
  const base = config.photos;
  const uploadsCloseAt = closeAt ?? base?.uploadsCloseAt;
  if (
    !uploadsCloseAt &&
    overlay.galleryOpen === undefined &&
    overlay.faceSearchEnabled === undefined &&
    overlay.downloadsEnabled === undefined &&
    overlay.originalDownloads === undefined &&
    overlay.galleryKeepUntil === undefined
  ) {
    return base;
  }

  return {
    ...base,
    uploadsCloseAt: uploadsCloseAt ?? "",
    galleryOpen: overlay.galleryOpen === true,
    faceSearchEnabled: overlay.faceSearchEnabled === true,
    // On unless switched off, unlike the others: the setup doc's suggested
    // default is web-size downloads on, full size off.
    downloadsEnabled: overlay.downloadsEnabled !== false,
    originalDownloads: overlay.originalDownloads === true,
    keepUntil:
      typeof overlay.galleryKeepUntil === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(overlay.galleryKeepUntil)
        ? overlay.galleryKeepUntil
        : base?.keepUntil,
    photographerGalleryUrl:
      typeof overlay.photographerGalleryUrl === "string" &&
      overlay.photographerGalleryUrl.startsWith("https://")
        ? overlay.photographerGalleryUrl
        : undefined,
  };
}

/**
 * Ids of the ceremonies hidden from guests. The overlay's list, once one has
 * been saved, replaces the compiled default whole — so saving an empty list
 * from the dashboard un-hides an event the build ships hidden.
 */
export function hiddenEventIds(
  overlay: WeddingOverlay | null | undefined,
  config?: Pick<WeddingConfig, "hiddenEventIds">
): string[] {
  if (Array.isArray(overlay?.hiddenEventIds)) return overlay.hiddenEventIds;
  return config?.hiddenEventIds ?? [];
}

/** Whether the couple have hidden the meals from guests. Absent means shown. */
export function mealsHidden(overlay: WeddingOverlay | null | undefined): boolean {
  return overlay?.mealsHidden === true;
}

/**
 * Emergency contacts, which exist only in the overlay.
 *
 * Separate from `applyOverlay` because they are not part of `WeddingConfig` and
 * putting them there would have meant every instance literal carrying an empty
 * array forever to satisfy a type.
 */
export function emergencyContacts(
  overlay: WeddingOverlay | null | undefined
): WeddingOverlay["emergencyContacts"] {
  return overlay?.emergencyContacts ?? [];
}

/**
 * Whether song requests stay open past the normal 1-hour-before-the-event
 * cutoff, for every event. Runtime-only, like the contacts above — there is
 * no literal counterpart to fall back to, so absent just means "off".
 */
export function songRequestsOverride(
  overlay: WeddingOverlay | null | undefined
): boolean {
  return overlay?.songRequestsOverride === true;
}

/** Event ids whose song queue is switched off. Absent means none are. */
export function songQueueOffEventIds(
  overlay: WeddingOverlay | null | undefined
): string[] {
  return overlay?.songQueueOffEventIds ?? [];
}

/** Whether guests may post anonymously in the group chat. On unless switched off. */
export function chatAnonymousAllowed(
  overlay: WeddingOverlay | null | undefined
): boolean {
  return overlay?.chatAnonymousOff !== true;
}

function mergeEvents(
  events: WeddingEvent[],
  overlay: WeddingOverlay
): WeddingEvent[] {
  if (!overlay.events) return events;

  const merged = events.map((event) => {
    const patch = overlay.events?.[event.id];
    if (!patch) return event;

    const startsAt = validInstant(patch.startsAt) ?? event.startsAt;
    const endsAt = validInstant(patch.endsAt) ?? event.endsAt;

    /*
     * An inverted window is rejected as a pair rather than field by field.
     * Taking a good `startsAt` and leaving a stale `endsAt` behind it produces
     * an event that ends before it begins, and `mealsForEvents` reads exactly
     * that pair to decide which meals a guest is here for — it would return an
     * empty list and look like a guest simply had no meals.
     */
    if (Date.parse(endsAt) < Date.parse(startsAt)) return event;

    return { ...event, startsAt, endsAt };
  });

  return sortByStart(merged);
}

function mergeSchedule(
  schedule: ScheduleItem[],
  overlay: WeddingOverlay
): ScheduleItem[] {
  if (!overlay.schedule) return schedule;

  const merged = schedule.map((item) => {
    const startsAt = validInstant(overlay.schedule?.[item.id]?.startsAt);
    return startsAt ? { ...item, startsAt } : item;
  });

  return sortByStart(merged);
}

/**
 * The config with both lists in start-time order, whatever order it was
 * written in.
 *
 * Order is *derived*, never authored. The landing, the timeline, the day-picker
 * and the dashboard all render events in the order given, and relying on the
 * literal to be hand-sorted is how the Haldi (8 am) came to be shown after the
 * Mehendi (1 pm) once the couple swapped them on the 29th: the times moved and
 * the array didn't. `getWeddingConfig()` runs the literal through this, and
 * `applyOverlay` re-sorts after every merge, so a time edited from the
 * dashboard reorders every screen with it.
 */
export function inChronologicalOrder(config: WeddingConfig): WeddingConfig {
  return {
    ...config,
    events: sortByStart(config.events),
    schedule: sortByStart(config.schedule),
  };
}

/**
 * Re-sorting is not cosmetic — see `inChronologicalOrder`.
 *
 * Compared as instants, not strings: string order only agrees with time order
 * while every value carries the same offset, and nothing guarantees that of a
 * value written from a dashboard. Stable, so two items at the same minute keep
 * their written order.
 */
function sortByStart<T extends { startsAt: string }>(items: T[]): T[] {
  return [...items].sort(
    (a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt)
  );
}

/**
 * An ISO 8601 instant, or `undefined` if it is anything else.
 *
 * `Date.parse` alone is too permissive — it accepts "December 28" and resolves
 * it against the *current* year in the server's own zone, so a half-typed value
 * would land as a real date in the wrong place rather than being rejected. The
 * shape check first means only a full timestamp with an offset gets through,
 * which is what the config literal uses and what the callable writes.
 */
function validInstant(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?([+-]\d{2}:\d{2}|Z)$/.test(value))
    return undefined;
  return Number.isNaN(Date.parse(value)) ? undefined : value;
}

/** The ceremony's live stream: a YouTube video id or a Facebook address. */
export type LiveStream =
  | { kind: "youtube"; videoId: string }
  | { kind: "facebook"; url: string };

/**
 * The ceremony's live stream, or `null` while none is set. Runtime-only,
 * like the contacts above: there is no literal to fall back to.
 */
export function liveStream(
  overlay: WeddingOverlay | null | undefined
): LiveStream | null {
  const stream = overlay?.stream;
  if (!stream) return null;
  return "facebookUrl" in stream
    ? { kind: "facebook", url: stream.facebookUrl }
    : { kind: "youtube", videoId: stream.videoId };
}
