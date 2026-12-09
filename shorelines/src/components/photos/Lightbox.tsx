"use client";

/**
 * Full-screen viewer for one gallery photo, with previous/next. Plays the
 * 2048 px display copy; the thumbnail sits underneath as a placeholder so the
 * screen is never blank on a slow connection.
 *
 * Keyboard: arrows move, Escape closes. Touch: a horizontal swipe moves.
 *
 * With `favourites` and `downloads` (docs/face-search/Gallery_Extras.md) it
 * also carries a heart and the download buttons, and each photo shown is
 * logged once per tab session as a `view`.
 */

import { useEffect, useRef, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import type { GalleryPhoto } from "@/lib/firebase/gallery";
import { logGalleryEvent } from "@/lib/firebase/galleryExtras";
import { DownloadControls, HeartButton, type DownloadPolicy } from "./PhotoActions";

/** Photos already logged as viewed this tab session; swiping back adds nothing. */
const viewed = new Set<string>();

/** What the viewer needs of a photo; the gallery's docs and search results both fit. */
export type LightboxPhoto = Pick<GalleryPhoto, "id" | "displayUrl" | "thumbUrl" | "width" | "height"> & {
  credit?: string | null;
};

export function Lightbox<P extends LightboxPhoto>({
  photos,
  index,
  onIndex,
  onClose,
  extra,
  favourites,
  downloads,
}: {
  photos: P[];
  index: number;
  onIndex: (index: number) => void;
  onClose: () => void;
  /** An action for the current photo, under it (Find my photos: "Hide this photo of me"). */
  extra?: (photo: P) => ReactNode;
  favourites?: { isFavourite: (photoId: string) => boolean; toggle: (photoId: string) => void };
  /** Omitted: the old "Open full size" link. Given: download buttons or the paused note. */
  downloads?: DownloadPolicy;
}) {
  const t = useTranslations("photos.lightbox");
  const photo = photos[index];
  const touchX = useRef<number | null>(null);

  const hasPrev = index > 0;
  const hasNext = index < photos.length - 1;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
      if (event.key === "ArrowLeft" && hasPrev) onIndex(index - 1);
      if (event.key === "ArrowRight" && hasNext) onIndex(index + 1);
    };
    window.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
    };
  }, [index, hasPrev, hasNext, onIndex, onClose]);

  // Warm the next display copy so "next" is instant.
  const upcoming = photos[index + 1]?.displayUrl;
  useEffect(() => {
    if (!upcoming) return;
    const img = new Image();
    img.src = upcoming;
  }, [upcoming]);

  const photoId = photo?.id;
  useEffect(() => {
    if (!photoId || viewed.has(photoId)) return;
    viewed.add(photoId);
    logGalleryEvent("view", { photoId });
  }, [photoId]);

  if (!photo) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("label")}
      className="fixed inset-0 z-50 flex flex-col bg-tideline"
      onTouchStart={(event) => {
        touchX.current = event.touches[0]?.clientX ?? null;
      }}
      onTouchEnd={(event) => {
        const start = touchX.current;
        touchX.current = null;
        const end = event.changedTouches[0]?.clientX;
        if (start === null || end === undefined) return;
        const dx = end - start;
        if (dx > 50 && hasPrev) onIndex(index - 1);
        if (dx < -50 && hasNext) onIndex(index + 1);
      }}
    >
      <div className="flex flex-none items-center justify-between px-4 py-3 font-sans text-[13px] text-foam/80">
        <span>{t("position", { index: index + 1, total: photos.length })}</span>
        {favourites ? (
          <HeartButton
            tone="dark"
            on={favourites.isFavourite(photo.id)}
            onToggle={() => favourites.toggle(photo.id)}
            className="ml-auto mr-2 h-9 w-9"
          />
        ) : null}
        <button
          type="button"
          onClick={onClose}
          className="rounded-pill px-3 py-1.5 font-medium text-foam"
        >
          {t("close")}
        </button>
      </div>

      <div className="relative flex min-h-0 flex-1 items-center justify-center px-2">
        {/* eslint-disable-next-line @next/next/no-img-element -- token URLs from Storage; next/image would proxy and re-encode them */}
        <img
          key={photo.id}
          src={photo.displayUrl ?? photo.thumbUrl ?? ""}
          alt=""
          className="max-h-full max-w-full object-contain"
          style={{
            backgroundImage: photo.thumbUrl ? `url(${photo.thumbUrl})` : undefined,
            backgroundSize: "contain",
            backgroundRepeat: "no-repeat",
            backgroundPosition: "center",
            aspectRatio:
              photo.width && photo.height ? `${photo.width} / ${photo.height}` : undefined,
          }}
        />

        {hasPrev ? (
          <button
            type="button"
            aria-label={t("previous")}
            onClick={() => onIndex(index - 1)}
            className="absolute left-2 top-1/2 hidden -translate-y-1/2 rounded-full bg-foam/15 px-3 py-2 text-foam md:block"
          >
            ‹
          </button>
        ) : null}
        {hasNext ? (
          <button
            type="button"
            aria-label={t("next")}
            onClick={() => onIndex(index + 1)}
            className="absolute right-2 top-1/2 hidden -translate-y-1/2 rounded-full bg-foam/15 px-3 py-2 text-foam md:block"
          >
            ›
          </button>
        ) : null}
      </div>

      {photo.credit ? (
        <p className="flex-none px-4 pt-2 text-center font-sans text-[12.5px] text-foam/75">
          {t("credit", { name: photo.credit })}
        </p>
      ) : null}

      {extra ? (
        <div className="flex flex-none justify-center px-4 pt-3">{extra(photo)}</div>
      ) : null}

      <div className="flex flex-none items-center justify-center gap-6 px-4 py-4 font-sans text-[13px] text-foam/80">
        <button
          type="button"
          disabled={!hasPrev}
          onClick={() => onIndex(index - 1)}
          className="disabled:opacity-30 md:hidden"
        >
          {t("previous")}
        </button>
        {downloads ? (
          <DownloadControls key={photo.id} photo={photo} policy={downloads} />
        ) : photo.displayUrl ? (
          <a href={photo.displayUrl} target="_blank" rel="noreferrer" className="underline underline-offset-4">
            {t("openFull")}
          </a>
        ) : null}
        <button
          type="button"
          disabled={!hasNext}
          onClick={() => onIndex(index + 1)}
          className="disabled:opacity-30 md:hidden"
        >
          {t("next")}
        </button>
      </div>
    </div>
  );
}
