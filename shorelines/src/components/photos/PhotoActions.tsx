"use client";

/**
 * The heart and the download buttons, shared by the gallery grid and the
 * Lightbox (docs/face-search/Gallery_Extras.md). Both are optional extras on
 * those screens: without a heart handler or download policy they render
 * nothing, so a screen that reuses the Lightbox needn't wire them.
 */

import { useState } from "react";
import { useTranslations } from "next-intl";
import { COUPLE } from "@/content/wedding";
import type { GalleryPhoto } from "@/lib/firebase/gallery";
import {
  getGalleryDownloadUrl,
  logGalleryEvent,
  photoFilename,
  savePhoto,
} from "@/lib/firebase/galleryExtras";

export function HeartIcon({ filled, className }: { filled: boolean; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10Z" />
    </svg>
  );
}

export function HeartButton({
  on,
  onToggle,
  tone,
  className = "",
}: {
  on: boolean;
  onToggle: () => void;
  /** "tile" sits on a photo thumbnail; "dark" on the Lightbox's tideline. */
  tone: "tile" | "dark";
  className?: string;
}) {
  const t = useTranslations("galleryExtras");
  const colour =
    tone === "tile"
      ? on
        ? "bg-foam/90 text-coral"
        : "bg-driftwood/35 text-foam"
      : on
        ? "text-coral"
        : "text-foam/80";
  return (
    <button
      type="button"
      aria-pressed={on}
      aria-label={on ? t("unfavourite") : t("favourite")}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
      className={`flex items-center justify-center rounded-full transition-colors ${colour} ${className}`}
    >
      <HeartIcon filled={on} className={tone === "tile" ? "h-4 w-4" : "h-5 w-5"} />
    </button>
  );
}

export interface DownloadPolicy {
  enabled: boolean;
  original: boolean;
}

/**
 * Download buttons for one photo, or the hosts' "paused" note.
 *
 * The web size is the display copy the guest is already looking at, so it
 * needs no server call — the switch only decides whether it's offered. Full
 * size goes through `getGalleryDownload`, which re-checks the switches; if it
 * says downloads have since been paused, this flips to the note, and if no
 * full-size copy can be made, the web size is saved instead.
 */
export function DownloadControls({
  photo,
  policy,
}: {
  photo: Pick<GalleryPhoto, "id" | "displayUrl">;
  policy: DownloadPolicy;
}) {
  const t = useTranslations("galleryExtras");
  const [busy, setBusy] = useState<"web" | "original" | null>(null);
  const [paused, setPaused] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  /** Set when the browser refused both the save and the new tab. */
  const [fallbackUrl, setFallbackUrl] = useState<string | null>(null);

  if (!policy.enabled || paused) {
    return <span className="text-foam/70">{t("downloadsPaused")}</span>;
  }
  if (!photo.displayUrl) return null;
  const displayUrl = photo.displayUrl;

  async function save(url: string, size: "web" | "original") {
    const outcome = await savePhoto(url, photoFilename(COUPLE, photo.id, size));
    if (outcome === "blocked") setFallbackUrl(url);
  }

  async function saveWeb() {
    await save(displayUrl, "web");
    logGalleryEvent("download", { photoId: photo.id, meta: { size: "web" } });
  }

  async function run(size: "web" | "original") {
    setBusy(size);
    setNote(null);
    setFallbackUrl(null);
    try {
      if (size === "web") {
        await saveWeb();
        return;
      }
      try {
        const url = await getGalleryDownloadUrl(photo.id);
        await save(url, "original");
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "functions/failed-precondition") {
          setPaused(true);
          return;
        }
        setNote(t("fullSizeUnavailable"));
        await saveWeb();
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <span className="flex flex-col items-center gap-1">
      <span className="flex items-center gap-4">
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => void run("web")}
          className="font-medium text-foam underline underline-offset-4 disabled:opacity-50"
        >
          {busy === "web" ? t("downloading") : t("download")}
        </button>
        {policy.original ? (
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void run("original")}
            className="font-medium text-foam underline underline-offset-4 disabled:opacity-50"
          >
            {busy === "original" ? t("downloading") : t("downloadFull")}
          </button>
        ) : null}
      </span>
      {note ? <span className="text-center text-[12px] text-foam/70">{note}</span> : null}
      {fallbackUrl ? (
        <a
          href={fallbackUrl}
          target="_blank"
          rel="noreferrer"
          className="text-[12px] text-foam underline underline-offset-4"
        >
          {t("openInstead")}
        </a>
      ) : null}
    </span>
  );
}
