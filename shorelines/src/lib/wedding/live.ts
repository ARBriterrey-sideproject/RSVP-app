import "server-only";

import { applyOverlay } from "@/content/overlay";
import { parseFacebookVideo } from "./facebook";
import { isPreviewMode, withPreviewFeatures } from "./preview";
import { getWeddingConfig } from "@/content/wedding";
import type { WeddingConfig, WeddingOverlay } from "@/content/schema";

/**
 * READING THE RUNTIME OVERLAY, SERVER-SIDE.
 *
 * From the `getWeddingLive` HTTP function (functions/src/index.ts), with a
 * plain `fetch`. Two reasons it is a fetch and not an SDK call:
 *
 *   1. `fetch` is the thing Next caches. `next: { revalidate, tags }` gives one
 *      read per minute across every guest hitting the landing, for free — an
 *      SDK call is opaque to the cache and would be a read per render.
 *   2. No new dependency and no service-account credential on Vercel.
 *
 * WHY NOT THE FIRESTORE REST API, as this file used to do: App Check is
 * enforced on Firestore in production, and it refuses a request with no App
 * Check token with a 403 *before the rules are consulted* — so the public
 * `get` the rules grant on `config/live` was unreachable from a server, which
 * has no browser to mint a token. Because nothing in here throws, that failure
 * was silent: every dashboard edit saved, and every guest kept being shown the
 * compiled times. It worked against the emulator, which has no App Check. The
 * function reads with the Admin SDK, which App Check does not gate, and serves
 * exactly what the rules already make public.
 *
 * The emulator path goes through the same function on the Functions emulator,
 * so development exercises the production read rather than a lookalike.
 */

// The function's own region. Must match REGION in functions/src/index.ts.
const FUNCTIONS_REGION = "asia-south1";

// Functions emulator port: see connectEmulatorsOnce in
// src/lib/firebase/client.ts and firebase.json — the three have to agree.
const FUNCTIONS_EMULATOR_HOST = "http://127.0.0.1:5001";

export interface ReadOptions {
  /**
   * Skip the shared cache. For the dashboard only: the person reading it is the
   * person who just wrote it, and being shown their own edit as not-yet-applied
   * for up to a minute reads as a failed save and invites a second one.
   *
   * Never set this on a guest route. It turns one Firestore read a minute into
   * one per visitor.
   */
  fresh?: boolean;
}

function overlayUrl(): string | null {
  const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
  if (!projectId) return null;

  return process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATOR === "true"
    ? `${FUNCTIONS_EMULATOR_HOST}/${projectId}/${FUNCTIONS_REGION}/getWeddingLive`
    : `https://${FUNCTIONS_REGION}-${projectId}.cloudfunctions.net/getWeddingLive`;
}

/**
 * The overlay as last written, or `null` if there isn't one.
 *
 * `null` is the ordinary case, not an error: before the couple touches the
 * dashboard the document does not exist, and the literal is the whole truth.
 *
 * Nothing in here throws. A wedding site that 500s because a config read timed
 * out is a worse outcome than a wedding site showing last week's times, and the
 * times in the literal are never nonsense — they are what the couple last
 * shipped. Failures are logged once and swallowed.
 */
export async function getWeddingOverlay(
  options: ReadOptions = {}
): Promise<WeddingOverlay | null> {
  const overlay = await readStoredOverlay(options);
  // Guest routes on a preview deployment see every feature on. The dashboard
  // (`fresh`) always sees what is stored, so it can never save the flags back.
  return !options.fresh && isPreviewMode() ? withPreviewFeatures(overlay) : overlay;
}

async function readStoredOverlay(options: ReadOptions): Promise<WeddingOverlay | null> {
  const url = overlayUrl();
  if (!url) return null;

  try {
    const response = await fetch(url, {
      /*
       * 60s rather than a tag revalidated on write. The write path is a
       * callable — the browser talks to Cloud Functions, not to this server —
       * so busting the tag would mean exposing a revalidation route and
       * guarding it, a new auth surface for a minute of staleness. The tag is
       * declared anyway so that route can be added later without touching this.
       */
      ...(options.fresh
        ? { cache: "no-store" as const }
        : { next: { revalidate: 60, tags: ["wedding-live"] } }),
    });

    // "No overlay yet" arrives as 200 with a null body (decodeOverlay returns
    // null for it). A 404 is still read the same way, for a function deployed
    // before that change. Anything else non-OK is a real fault, and Next keeps
    // serving the last good response while it lasts, which is what we want.
    if (response.status === 404) return null;
    if (!response.ok) {
      console.error(`[wedding] config/live read failed: ${response.status}`);
      return null;
    }

    return decodeOverlay(await response.json());
  } catch (error) {
    console.error("[wedding] config/live unreachable", error);
    return null;
  }
}

/**
 * The config to render, literal merged with whatever the couple has since
 * changed. This is what pages should call — never `getWeddingConfig()` directly
 * on a path a guest sees.
 */
export async function getLiveWeddingConfig(
  options: ReadOptions = {}
): Promise<WeddingConfig> {
  return applyOverlay(getWeddingConfig(), await getWeddingOverlay(options));
}

/**
 * Both halves, from a single read — for the dashboard, which needs the merged
 * config to show what guests currently see *and* the raw overlay to show which
 * of those values were changed by hand and to list the emergency contacts,
 * which exist nowhere else.
 *
 * Guest routes want `getLiveWeddingConfig` instead. The overlay is an
 * implementation detail everywhere except the screen that edits it.
 */
export async function getLiveWeddingSnapshot(
  options: ReadOptions & {
    /**
     * Keep events the couple has hidden from guests. The dashboard only: staff
     * still need to see a hidden ceremony, its replies and its times while
     * they decide whether it is happening.
     */
    includeHidden?: boolean;
  } = {}
): Promise<{ config: WeddingConfig; overlay: WeddingOverlay | null }> {
  const { includeHidden, ...read } = options;
  const overlay = await getWeddingOverlay(read);
  return {
    config: applyOverlay(getWeddingConfig(), overlay, { includeHidden }),
    overlay,
  };
}

/**
 * Shapes the response as a `WeddingOverlay` without asserting it is one. Every
 * field stays optional and every value is checked for type at the point it is
 * used — `applyOverlay` drops a `startsAt` that isn't a valid instant, and a
 * contact missing a name never renders. The document is written only by a
 * validating callable, so this is defence in depth against an older write or a
 * hand-edited emulator, not the primary check.
 */
function decodeOverlay(raw: unknown): WeddingOverlay | null {
  if (!isPlainObject(raw)) return null;

  return {
    events: asRecordOfRecords(raw.events),
    schedule: asRecordOfRecords(raw.schedule),
    emergencyContacts: asContacts(raw.emergencyContacts),
    songRequestsOverride:
      typeof raw.songRequestsOverride === "boolean"
        ? raw.songRequestsOverride
        : undefined,
    songQueueOffEventIds: asKnownEventIds(raw.songQueueOffEventIds),
    djGuestFeatures:
      typeof raw.djGuestFeatures === "boolean" ? raw.djGuestFeatures : undefined,
    hiddenEventIds: asKnownEventIds(raw.hiddenEventIds),
    mealsHidden: typeof raw.mealsHidden === "boolean" ? raw.mealsHidden : undefined,
    stream: asStream(raw.stream),
    chatOpen: typeof raw.chatOpen === "boolean" ? raw.chatOpen : true,
    galleryOpen: typeof raw.galleryOpen === "boolean" ? raw.galleryOpen : undefined,
    faceSearchEnabled:
      typeof raw.faceSearchEnabled === "boolean" ? raw.faceSearchEnabled : undefined,
    downloadsEnabled:
      typeof raw.downloadsEnabled === "boolean" ? raw.downloadsEnabled : undefined,
    originalDownloads:
      typeof raw.originalDownloads === "boolean" ? raw.originalDownloads : undefined,
    galleryKeepUntil:
      typeof raw.galleryKeepUntil === "string" ? raw.galleryKeepUntil : undefined,
    photoUploadsCloseAt:
      typeof raw.photoUploadsCloseAt === "string" ? raw.photoUploadsCloseAt : undefined,
    photographerGalleryUrl:
      typeof raw.photographerGalleryUrl === "string" &&
      raw.photographerGalleryUrl.startsWith("https://")
        ? raw.photographerGalleryUrl
        : undefined,
    chatAnonymousOff:
      typeof raw.chatAnonymousOff === "boolean" ? raw.chatAnonymousOff : undefined,
    pollWalkInsAtJoinOff:
      typeof raw.pollWalkInsAtJoinOff === "boolean" ? raw.pollWalkInsAtJoinOff : undefined,
    venueRsvpCheckOff:
      typeof raw.venueRsvpCheckOff === "boolean" ? raw.venueRsvpCheckOff : undefined,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : undefined,
    updatedBy: typeof raw.updatedBy === "string" ? raw.updatedBy : undefined,
  };
}

function asStream(value: unknown): WeddingOverlay["stream"] {
  if (!isPlainObject(value)) return null;
  const { videoId, facebookUrl } = value;
  if (typeof facebookUrl === "string") {
    const video = parseFacebookVideo(facebookUrl);
    return video ? { facebookUrl: video.url, event: "wedding" } : null;
  }
  if (typeof videoId !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    return null;
  }
  return { videoId, event: "wedding" };
}

/** Only ids that name a compiled event; anything else can't hide anything. */
function asKnownEventIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const known = new Set<string>(getWeddingConfig().events.map((e) => e.id));
  return value.filter(
    (id): id is string => typeof id === "string" && known.has(id)
  );
}

function asRecordOfRecords(
  value: unknown
): Record<string, { startsAt?: string; endsAt?: string }> | undefined {
  if (!isPlainObject(value)) return undefined;

  const out: Record<string, { startsAt?: string; endsAt?: string }> = {};
  for (const [id, patch] of Object.entries(value)) {
    if (!isPlainObject(patch)) continue;
    out[id] = {
      startsAt: typeof patch.startsAt === "string" ? patch.startsAt : undefined,
      endsAt: typeof patch.endsAt === "string" ? patch.endsAt : undefined,
    };
  }
  return out;
}

function asContacts(value: unknown): WeddingOverlay["emergencyContacts"] {
  if (!Array.isArray(value)) return undefined;

  return value.flatMap((entry) => {
    if (!isPlainObject(entry)) return [];
    const { id, name, role, phone } = entry;
    if (typeof id !== "string" || typeof name !== "string") return [];
    if (typeof role !== "string" || typeof phone !== "string") return [];
    return [{ id, name, role, phone }];
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
