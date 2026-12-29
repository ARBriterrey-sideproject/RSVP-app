/**
 * WHETHER GUESTS CAN ASK THE DJ FOR A SONG — one answer, shared by the Today
 * screen (which only links to /songs while it's yes) and /songs itself.
 *
 * Decides what to show, nothing more. The callables re-check every request and
 * vote against the event's real start time.
 */

import type { WeddingEvent } from "@/content/wedding";

/** DJ requests belong to the Sangeet alone (mirrors submitSongRequest). */
export const SONG_EVENT_ID = "sangeet";

/** Mirrors SONG_REQUEST_CUTOFF_MS in functions/src/index.ts. */
export const SONG_REQUEST_CUTOFF_MS = 30 * 60 * 1000;

/**
 * - `unavailable` — this guest has no Sangeet, or staff switched its queue off.
 * - `open` — before the cutoff.
 * - `override` — past the cutoff, held open by the dashboard's toggle.
 * - `closed` — past the cutoff.
 */
export type SongRequestState = "unavailable" | "open" | "override" | "closed";

export function songRequestState({
  event,
  now,
  override,
  queueOffEventIds,
}: {
  event: Pick<WeddingEvent, "id" | "startsAt"> | undefined;
  now: Date;
  override: boolean;
  queueOffEventIds: readonly string[];
}): SongRequestState {
  if (!event || queueOffEventIds.includes(event.id)) return "unavailable";
  if (now.getTime() < Date.parse(event.startsAt) - SONG_REQUEST_CUTOFF_MS) {
    return "open";
  }
  return override ? "override" : "closed";
}

/** Whether a request sent now would be taken. */
export function takesSongRequests(state: SongRequestState): boolean {
  return state === "open" || state === "override";
}
