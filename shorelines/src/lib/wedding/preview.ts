import type { WeddingOverlay } from "@/content/schema";

/**
 * Preview mode: a Vercel *preview* deployment shows the app as it will look in
 * the middle of the wedding, with every guest feature switched on, so the
 * couple can walk through all of it before the 28th. A local server started
 * with `SHORELINES_PREVIEW_MODE=1` does the same.
 *
 * Production never enters it: Vercel sets `VERCEL_ENV=production` there, and
 * that wins over the local switch. Both variables are server-only (no
 * `NEXT_PUBLIC_`), so nothing about this reaches the client bundle.
 *
 * It changes what pages *show*, nothing the server *allows*. The callables
 * still read `config/live` for themselves, and preview talks to the live
 * Firebase project, so a song request past its real cutoff or a face search
 * with the gallery shut is still refused there unless `config/live` says so.
 * The dashboard reads the overlay with `fresh: true` and is never given the
 * preview flags, so a save from a preview dashboard can't write them back.
 */

/** Sangeet day, before the song cutoff: every day-of screen has something to show. */
export const PREVIEW_AS_OF = "2026-12-29T16:00:00+05:30";

export function isPreviewMode(): boolean {
  const vercel = process.env.VERCEL_ENV;
  if (vercel === "production") return false;
  if (vercel === "preview") return true;
  return process.env.SHORELINES_PREVIEW_MODE === "1";
}

/** The overlay with every guest-facing switch on. */
export function withPreviewFeatures(overlay: WeddingOverlay | null): WeddingOverlay {
  return {
    ...(overlay ?? {}),
    songRequestsOverride: true,
    songQueueOffEventIds: [],
    djGuestFeatures: true,
    chatOpen: true,
    galleryOpen: true,
    faceSearchEnabled: true,
  };
}
