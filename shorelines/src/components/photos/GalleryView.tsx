"use client";

/**
 * The guest gallery: every photo staff have approved, as ONE wedding gallery —
 * a single grid in capture-time order, with no event headings.
 *
 * Placement still decides what a guest is shown (`guestGalleryPhotos`): a photo
 * counts when it sits in one of the guest's own tier's events — the event staff
 * named when approving it, or else the one its camera-written capture time
 * falls in. A photo placed in an event outside their invite is left out, the
 * same reason tier codes in URLs are opaque. Uncategorized photos are never
 * shown to guests: approval requires an event, and anything that still lands
 * nowhere (its event hidden, or its time moved) stays out rather than in a
 * catch-all. The event stays on the photo's data; only the page is flat.
 *
 * Favourites (docs/face-search/Gallery_Extras.md) filter the same feed, so a
 * hearted photo the couple later hide drops out of the list by itself.
 */

import { useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import type { WeddingEvent } from "@/content/schema";
import type { GalleryPhoto } from "@/lib/firebase/gallery";
import { guestGalleryPhotos } from "@/lib/gallery/sections";
import { Lightbox } from "./Lightbox";
import { HeartButton, type DownloadPolicy } from "./PhotoActions";
import type { Favourites } from "./useFavourites";

type Filter = "all" | "mine" | "favourites";

export function GalleryView({
  photos,
  events,
  allEvents,
  uid,
  error,
  photographerUrl,
  favourites,
  downloads,
}: {
  /** Visible, processed photos — the guest feed. `null` while loading. */
  photos: GalleryPhoto[] | null;
  /** The guest's tier's events: the sections they are shown. */
  events: WeddingEvent[];
  /** Every visible event: what placement is decided against. */
  allEvents: WeddingEvent[];
  uid: string | null;
  error: boolean;
  photographerUrl?: string;
  favourites: Favourites;
  downloads: DownloadPolicy;
}) {
  const t = useTranslations("photos");
  const tExtras = useTranslations("galleryExtras");
  const [chosen, setFilter] = useState<Filter>("all");
  // "Your uploads" is offered only to a guest with an approved photo in the
  // feed: an empty filter is a dead end, and it outlives the Share yours tab,
  // which goes when uploads close. Fall back if it disappears mid-visit.
  const showMine = uid !== null && (photos ?? []).some((p) => p.ownerUid === uid);
  const filter: Filter = chosen === "mine" && !showMine ? "all" : chosen;
  const options: Filter[] = showMine ? ["all", "mine", "favourites"] : ["all", "favourites"];
  const [open, setOpen] = useState<number | null>(null);

  const feed = useMemo(() => {
    if (!photos) return [];
    const shown =
      filter === "mine"
        ? photos.filter((p) => p.ownerUid === uid)
        : filter === "favourites"
          ? photos.filter((p) => favourites.ids.has(p.id))
          : photos;
    const allowed = new Set<string>(events.map((e) => e.id));
    return guestGalleryPhotos(shown, allEvents, allowed);
  }, [photos, filter, uid, favourites.ids, events, allEvents]);

  return (
    <div>
      {photographerUrl ? (
        <a
          href={photographerUrl}
          target="_blank"
          rel="noreferrer"
          className="mb-5 flex items-center justify-between gap-4 rounded-card bg-card px-4 py-3.5"
        >
          <span>
            <span className="block font-sans text-[14px] font-medium text-driftwood">
              {t("photographer.title")}
            </span>
            <span className="mt-0.5 block font-sans text-[12.5px] leading-snug text-driftwood-soft">
              {t("photographer.body")}
            </span>
          </span>
          <span className="shrink-0 font-sans text-[13px] font-medium text-deeptide">
            {t("photographer.cta")}
          </span>
        </a>
      ) : null}

      <div className="flex gap-2">
        {options.map((option) => (
          <button
            key={option}
            type="button"
            onClick={() => setFilter(option)}
            aria-pressed={filter === option}
            className={`rounded-pill px-3.5 py-2 font-sans text-[13px] font-medium transition-colors ${
              filter === option
                ? "bg-deeptide text-foam"
                : "border border-deeptide/30 text-deeptide"
            }`}
          >
            {option === "mine"
              ? t("gallery.filterMine")
              : option === "favourites"
                ? tExtras("filterFavourites")
                : t("gallery.filterAll")}
          </button>
        ))}
      </div>

      {error ? (
        <p className="pt-8 text-center font-sans text-sm text-coral-ink">
          {t("gallery.loadFailed")}
        </p>
      ) : photos === null ? (
        <p className="pt-8 text-center font-sans text-sm text-driftwood-faint">
          {t("gallery.loading")}
        </p>
      ) : feed.length === 0 ? (
        <p className="pt-8 text-center font-sans text-sm text-driftwood-faint">
          {filter === "mine"
            ? t("gallery.emptyMine")
            : filter === "favourites"
              ? tExtras("emptyFavourites")
              : t("gallery.empty")}
        </p>
      ) : (
        <section data-testid="guest-gallery" className="mt-7">
          <p className="text-right font-sans text-[12px] text-driftwood-faint">
            {t("gallery.count", { count: feed.length })}
          </p>
          <ul className="mt-3 grid grid-cols-3 gap-1.5">
            {feed.map((photo, index) => (
              <li key={photo.id} className="relative aspect-square overflow-hidden rounded-[6px] bg-shell">
                <button
                  type="button"
                  onClick={() => setOpen(index)}
                  className="block h-full w-full"
                >
                  {photo.thumbUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element -- token URLs from Storage
                    <img
                      src={photo.thumbUrl}
                      alt=""
                      loading="lazy"
                      decoding="async"
                      className="h-full w-full object-cover"
                    />
                  ) : null}
                </button>
                <HeartButton
                  tone="tile"
                  on={favourites.isFavourite(photo.id)}
                  onToggle={() => favourites.toggle(photo.id)}
                  className="absolute right-1 bottom-1 h-7 w-7"
                />
              </li>
            ))}
          </ul>
        </section>
      )}

      {open !== null && feed.length > 0 ? (
        <Lightbox
          photos={feed}
          index={Math.min(open, feed.length - 1)}
          onIndex={(index) => setOpen(index)}
          onClose={() => setOpen(null)}
          favourites={favourites}
          downloads={downloads}
        />
      ) : null}
    </div>
  );
}
