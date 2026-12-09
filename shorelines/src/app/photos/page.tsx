import { PhotosScreen } from "@/components/photos/PhotosScreen";
import { EventModeLocked } from "@/components/nav/EventModeLocked";
import {
  arePhotoUploadsOpen,
  isFaceSearchOpen,
  isGalleryOpen,
  isWeddingLive,
  resolveTier,
} from "@/content/wedding";
import { resolveAsOf } from "@/lib/wedding/asOf";
import { getLiveWeddingConfig } from "@/lib/wedding/live";

/**
 * The single wedding gallery (docs/Single_Gallery_Plan.md). Open while guests
 * can upload — from the first event until `photos.uploadsCloseAt` — and for
 * as long after that as the couple leave the gallery switched on. Locked
 * before the weekend, like Chat.
 */
export default async function PhotosPage({ searchParams }: PageProps<"/photos">) {
  const params = await searchParams;
  const tier = resolveTier(params.tier);
  const config = await getLiveWeddingConfig();
  const now = resolveAsOf(params.asOf);

  const live = isWeddingLive(config, now);
  const uploadsOpen = arePhotoUploadsOpen(config, now);
  const galleryOpen = isGalleryOpen(config, now);

  if (!uploadsOpen && !galleryOpen) {
    return <EventModeLocked tier={tier} activeTab="photos" />;
  }

  return (
    <PhotosScreen
      tier={tier}
      config={config}
      uploadsOpen={uploadsOpen}
      galleryOpen={galleryOpen}
      faceSearchOpen={isFaceSearchOpen(config, now)}
      // During the weekend itself guests are mostly here to share; after it,
      // to look.
      initialView={live ? "share" : "gallery"}
      live={live}
      // The printed table-card QR (docs/face-search/Gallery_Extras.md).
      fromQr={params.src === "qr"}
    />
  );
}
