"use client";

import { httpsCallable } from "firebase/functions";
import type { EmergencyContact } from "@/content/schema";
import { getFirebase } from "./client";

/**
 * The dashboard's write path into `config/live`.
 *
 * A callable, not a Firestore write, and the rules deny writes to that document
 * to everyone including admins. What the server does that a rule can't: reject
 * an event that would end before it starts. `mealsForEvents` windows a guest's
 * meals between their first event's start and their last event's end, so an
 * inverted pair doesn't error anywhere — it quietly returns no meals, and looks
 * like a guest who was simply never fed.
 */
export interface LiveConfigUpdate {
  /**
   * Keyed by event id. `null` clears the override and puts the compiled time
   * back. Both ends are required together: a start merged over a stale end is
   * exactly the inverted pair above.
   */
  events?: Record<string, { startsAt: string; endsAt: string } | null>;
  /** Keyed by schedule item id. `null` clears the override. */
  schedule?: Record<string, { startsAt: string } | null>;
  /**
   * Replaced wholesale, not merged — the dashboard edits this as a list, and
   * reordering and deletion are ordinary operations on a list that no
   * key-by-key merge survives.
   */
  emergencyContacts?: EmergencyContact[];
  /**
   * Lifts the 1-hour song-request cutoff entirely when `true`. Flat, not
   * per-event — the couple flips it for the whole night, not row by row.
   */
  songRequestsOverride?: boolean;
  /**
   * Events whose song queue is switched off. Replaced wholesale; `[]` turns
   * every event's queue on. Couple rank.
   */
  songQueueOffEventIds?: string[];
  /** Whether a DJ account also gets guest features. Couple rank. */
  djGuestFeatures?: boolean;
  /**
   * Ceremonies hidden from guests. Replaced wholesale; `[]` shows them all.
   * Couple rank, like the times.
   */
  hiddenEventIds?: string[];
  /** Take the meals off every guest screen (`true`) or show them. Couple rank. */
  mealsHidden?: boolean;
  /**
   * The ceremony's live stream: an 11-character YouTube video id, or a
   * Facebook video address. `null` clears it. Couple rank.
   */
  stream?: { videoId: string } | { facebookUrl: string } | null;
  /** Whether guests may post in chat. Couple rank. */
  chatOpen?: boolean;
  /** The single gallery's switch. Couple rank. */
  galleryOpen?: boolean;
  /** ISO 8601 with offset; `null` puts the compiled close date back. */
  photoUploadsCloseAt?: string | null;
  /** An https:// link; `null` or `""` removes it. */
  photographerGalleryUrl?: string | null;
  /** Face search's kill switch. Couple rank. */
  faceSearchEnabled?: boolean;
  /** Gallery downloads' kill switch. Couple rank. */
  downloadsEnabled?: boolean;
  /** Full-size gallery downloads. Couple rank. */
  originalDownloads?: boolean;
  /** YYYY-MM-DD the gallery stays online until; `null` restores the compiled date. Admin rank. */
  galleryKeepUntil?: string | null;
  /** `true` stops guests posting anonymously in the group chat. Coordinator rank. */
  chatAnonymousOff?: boolean;
  /** `true` counts poll walk-ins only once they open polls, not at the venue QR. Admin rank. */
  pollWalkInsAtJoinOff?: boolean;
  /** `true` stops asking venue Google sign-ins whether they RSVP'd by phone. Admin rank. */
  venueRsvpCheckOff?: boolean;
}

/**
 * Omit a section to leave it untouched. Sending `{}` is refused server-side
 * rather than treated as "clear everything".
 *
 * Rejects with a `FirebaseError` whose `message` is written to be shown: the
 * callable's validation strings name the field a person can see on screen
 * ("haldi would end before it starts"), so surfacing them beats a generic
 * failure.
 */
export async function updateWeddingLive(
  update: LiveConfigUpdate
): Promise<{ ok: boolean; updatedAt: string; facebookUrl?: string }> {
  const { functions } = getFirebase();
  const call = httpsCallable<
    LiveConfigUpdate,
    { ok: boolean; updatedAt: string; facebookUrl?: string }
  >(
    functions,
    "updateWeddingLive"
  );
  const result = await call(update);
  return result.data;
}
