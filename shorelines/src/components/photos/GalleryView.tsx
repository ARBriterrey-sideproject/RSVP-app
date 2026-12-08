"use client";

/**
 * The guest gallery: every photo staff have approved, in event sections.
 *
 * Sections come from `groupIntoSections` — a photo sits under the event staff
 * named when approving it, or else the one its camera-written capture time
 * falls in. A ceremony moved from the dashboard takes its photos with it.
 *
 * Only the guest's own tier's events become sections. A photo placed in an
 * event outside their invite is left out of their view rather than shown under
 * a heading naming a ceremony they weren't asked to — the same reason tier
 * codes in URLs are opaque. Uncategorized photos are never shown to guests:
 * approval requires an event, and anything that still lands nowhere (its event
 * hidden, or its time moved) stays out rather than in a catch-all.
 */

import { useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import type { WeddingEvent } from "@/content/schema";
import { eventCopy } from "@/i18n/weddingCopy";
import type { GalleryPhoto } from "@/lib/firebase/gallery";
import { groupIntoSections } from "@/lib/gallery/sections";
import { Lightbox } from "./Lightbox";

export function GalleryView({
  photos,
  events,
  allEvents,
  uid,
  error,
  photographerUrl,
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
}) {
  const t = useTranslations("photos");
  const tWedding = useTranslations("wedding");
  const [mineOnly, setMineOnly] = useState(false);
  const [open, setOpen] = useState<{ section: string; index: number } | null>(null);

  const sections = useMemo(() => {
    if (!photos) return [];
    const shown = mineOnly ? photos.filter((p) => p.ownerUid === uid) : photos;
    const allowed = new Set<string>(events.map((e) => e.id));
    return groupIntoSections(shown, allEvents).filter((s) => allowed.has(s.id));
  }, [photos, mineOnly, uid, events, allEvents]);

  const eventById = useMemo(
    () => new Map<string, WeddingEvent>(allEvents.map((event) => [event.id, event])),
    [allEvents]
  );

  const openSection = open ? sections.find((s) => s.id === open.section) : undefined;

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
        {([false, true] as const).map((mine) => (
          <button
            key={String(mine)}
            type="button"
            onClick={() => setMineOnly(mine)}
            className={`rounded-pill px-3.5 py-2 font-sans text-[13px] font-medium transition-colors ${
              mineOnly === mine
                ? "bg-deeptide text-foam"
                : "border border-deeptide/30 text-deeptide"
            }`}
          >
            {mine ? t("gallery.filterMine") : t("gallery.filterAll")}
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
      ) : sections.length === 0 ? (
        <p className="pt-8 text-center font-sans text-sm text-driftwood-faint">
          {mineOnly ? t("gallery.emptyMine") : t("gallery.empty")}
        </p>
      ) : (
        sections.map((section) => {
          const event = eventById.get(section.id);
          if (!event) return null;
          const title = eventCopy(tWedding, event).name;
          return (
            <section key={section.id} className="mt-7">
              <h2 className="flex items-baseline justify-between font-serif text-xl text-deeptide">
                <span>{title}</span>
                <span className="font-sans text-[12px] text-driftwood-faint">
                  {t("gallery.count", { count: section.photos.length })}
                </span>
              </h2>
              <ul className="mt-3 grid grid-cols-3 gap-1.5">
                {section.photos.map((photo, index) => (
                  <li key={photo.id} className="aspect-square overflow-hidden rounded-[6px] bg-shell">
                    <button
                      type="button"
                      onClick={() => setOpen({ section: section.id, index })}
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
                  </li>
                ))}
              </ul>
            </section>
          );
        })
      )}

      {open && openSection ? (
        <Lightbox
          photos={openSection.photos}
          index={Math.min(open.index, openSection.photos.length - 1)}
          onIndex={(index) => setOpen({ section: open.section, index })}
          onClose={() => setOpen(null)}
        />
      ) : null}
    </div>
  );
}
