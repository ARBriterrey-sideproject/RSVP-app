"use client";

import { useEffect, useState } from "react";
import { moderateGalleryPhoto, subscribeGallery, type GalleryPhoto } from "@/lib/firebase/gallery";
import { PanelNote } from "./panelKit";

export function HidePhotosPanel() {
  const [photos, setPhotos] = useState<GalleryPhoto[] | null>(null);
  const [error, setError] = useState(false);

  useEffect(
    () =>
      subscribeGallery(
        { kind: "guest" },
        (list) => setPhotos(list.sort(newestFirst)),
        () => setError(true)
      ),
    []
  );

  if (error) return <p role="alert">Couldn’t load photos. Please reload the page.</p>;
  if (!photos) return <p role="status">Loading photos…</p>;
  if (!photos.length) return <PanelNote>No photos are shown yet.</PanelNote>;

  return (
    <>
      <PanelNote>
        Hide a photo and guests stop seeing it straight away. The couple can bring it back.
      </PanelNote>
      <ul className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4">
        {photos.map((photo, index) => (
          <li key={photo.id} className="overflow-hidden rounded-card bg-shell text-center">
            {photo.thumbUrl ? (
              // eslint-disable-next-line @next/next/no-img-element -- token URLs from Storage
              <img
                src={photo.thumbUrl}
                alt={`Photo ${index + 1}${photo.credit ? ` by ${photo.credit}` : ""}`}
                loading="lazy"
                className="aspect-square w-full object-contain"
              />
            ) : null}
            <HidePhotoButton photoId={photo.id} label={`Hide photo ${index + 1}`} />
          </li>
        ))}
      </ul>
    </>
  );
}

export function newestFirst(a: GalleryPhoto, b: GalleryPhoto) {
  return (b.uploadedAt?.getTime() ?? 0) - (a.uploadedAt?.getTime() ?? 0);
}

export function HidePhotoButton({ photoId, label }: { photoId: string; label: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  async function hide() {
    if (!window.confirm("Hide this photo from guests? The couple can bring it back.")) return;
    setBusy(true);
    setError(false);
    try {
      await moderateGalleryPhoto(photoId, "hide");
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        aria-label={busy ? "Hiding photo…" : label}
        disabled={busy}
        onClick={() => void hide()}
        className="min-h-11 px-3 font-sans text-sm font-medium text-deeptide underline disabled:opacity-40"
      >
        {busy ? "Hiding…" : "Hide"}
      </button>
      {error ? <p role="alert" className="text-xs text-coral-ink">Couldn’t hide this photo. Try again.</p> : null}
    </>
  );
}
