"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { onSnapshot } from "firebase/firestore";
import type { EventId, WeddingConfig, WeddingOverlay } from "@/content/schema";
import { getFirebase } from "@/lib/firebase/client";
import { updateWeddingLive } from "@/lib/firebase/liveConfig";
import {
  queuedSongFromDoc,
  setSongStatus,
  songRequestFromDoc,
  songRequestsQuery,
  staffSongQueueQuery,
  type QueuedSong,
  type SongRequest,
  type SongStatus,
} from "@/lib/firebase/songRequests";
import { useStaffAuth } from "./StaffAuthProvider";
import { PanelNote } from "./panelKit";

/**
 * THE DJ'S SCREEN — one event's song queue, live.
 *
 * Everyone with `viewSongRequests` (DJ and up) sees the queue, vote
 * counts and guests' notes. `runSongQueue` (also DJ and up) gets the
 * buttons: Play / Played / Remove / Back to queue. Every button calls the
 * `setSongStatus` callable; the screen never writes Firestore itself, and it
 * doesn't need to refresh — the `onSnapshot` listeners re-render it when the
 * write lands, the same way guests' phones update.
 *
 * The cutoff switch (`overrideSongDeadline`, couple) is unchanged: requests and
 * votes close 30 minutes before each event unless it's lifted.
 */

const sectionLabel =
  "font-sans text-[9.5px] font-semibold uppercase tracking-[0.28em] text-driftwood-faint";

/** Up-next order, the same order guests see: most votes, then first asked. */
export function byVotes(a: QueuedSong, b: QueuedSong): number {
  if (b.votes !== a.votes) return b.votes - a.votes;
  return (a.createdAt?.toMillis() ?? 0) - (b.createdAt?.toMillis() ?? 0);
}

/**
 * The event a DJ most likely wants: the one running now, else the next one to
 * start, else the last one. Only a default — the pills let them switch.
 */
export function defaultEventId(config: WeddingConfig, now: number): EventId | null {
  const events = [...config.events].sort(
    (a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt)
  );
  const live = events.find(
    (e) => Date.parse(e.startsAt) <= now && now < Date.parse(e.endsAt)
  );
  if (live) return live.id;
  const next = events.find((e) => Date.parse(e.startsAt) > now);
  return (next ?? events[events.length - 1])?.id ?? null;
}

function ActionButton({
  label,
  onClick,
  disabled,
  primary = false,
}: {
  label: string;
  onClick: () => void;
  disabled: boolean;
  primary?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={
        primary
          ? "rounded-pill bg-coral px-3.5 py-1.5 font-sans text-[12.5px] font-medium text-foam hover:bg-coral-deep disabled:opacity-40"
          : "rounded-pill px-3 py-1.5 font-sans text-[12.5px] font-medium text-driftwood-soft ring-1 ring-hairline/60 hover:text-driftwood disabled:opacity-40"
      }
    >
      {label}
    </button>
  );
}

function SongCard({
  song,
  rank,
  notes,
  canRun,
  busy,
  onStatus,
}: {
  song: QueuedSong;
  rank?: number;
  notes: string[];
  canRun: boolean;
  busy: boolean;
  onStatus: (status: SongStatus) => void;
}) {
  const actions: { label: string; status: SongStatus; primary?: boolean }[] =
    song.status === "queued"
      ? [
          { label: "Play", status: "playing", primary: true },
          { label: "Remove", status: "removed" },
        ]
      : song.status === "playing"
        ? [
            // Marks it played and empties Now playing — for when the DJ
            // moves on to something nobody requested.
            { label: "Stop · playing something else", status: "played", primary: true },
            { label: "Back to queue", status: "queued" },
          ]
        : [{ label: "Back to queue", status: "queued" }];

  return (
    <div className="rounded-card bg-white p-3.5 ring-1 ring-hairline/50">
      <div className="flex items-start gap-3">
        {rank !== undefined ? (
          <span className="w-5 flex-none pt-0.5 font-sans text-[12px] font-semibold tabular-nums text-driftwood-faint">
            {rank}
          </span>
        ) : null}
        <div className="min-w-0 flex-1">
          <p className="font-sans text-[14px] font-medium leading-snug text-driftwood">
            {song.title}
          </p>
          {song.artist ? (
            <p className="mt-0.5 font-sans text-[12.5px] text-driftwood-soft">{song.artist}</p>
          ) : null}
          <p className="mt-1 font-sans text-[11.5px] text-driftwood-faint">
            {song.votes} {song.votes === 1 ? "vote" : "votes"} · asked by{" "}
            {song.requestCount} {song.requestCount === 1 ? "guest" : "guests"}
            {song.status === "removed" ? " · removed" : ""}
          </p>
          {notes.map((note, i) => (
            <p
              key={i}
              className="mt-1 font-sans text-[12px] italic leading-snug text-driftwood-soft"
            >
              “{note}”
            </p>
          ))}
        </div>
      </div>
      {canRun ? (
        <div className="mt-2.5 flex flex-wrap gap-2">
          {actions.map((action) => (
            <ActionButton
              key={action.status}
              label={action.label}
              primary={action.primary}
              disabled={busy}
              onClick={() => onStatus(action.status)}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function SongRequestsPanel({
  config,
  overlay,
}: {
  config: WeddingConfig;
  overlay: WeddingOverlay | null;
}) {
  const { allows } = useStaffAuth();
  const canOverride = allows("overrideSongDeadline");
  const canRun = allows("runSongQueue");
  const canToggleQueue = allows("toggleSongQueue");

  const [eventId, setEventId] = useState<EventId | null>(() =>
    defaultEventId(config, Date.now())
  );
  const [songs, setSongs] = useState<QueuedSong[] | null>(null);
  const [requests, setRequests] = useState<SongRequest[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);

  const overlayOverride = overlay?.songRequestsOverride === true;
  const [override, setOverride] = useState(overlayOverride);
  const [syncedOverride, setSyncedOverride] = useState(overlayOverride);
  const [toggling, setToggling] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);

  // Adjust local override state during render when the overlay's value
  // changes underneath us (React's documented alternative to a sync effect).
  if (overlayOverride !== syncedOverride) {
    setSyncedOverride(overlayOverride);
    setOverride(overlayOverride);
  }

  // Per-event on/off, same sync-during-render pattern as the cutoff switch.
  const overlayOff = (overlay?.songQueueOffEventIds ?? []).join(",");
  const [offIds, setOffIds] = useState<string[]>(overlay?.songQueueOffEventIds ?? []);
  const [syncedOff, setSyncedOff] = useState(overlayOff);
  const [savingOff, setSavingOff] = useState(false);
  if (overlayOff !== syncedOff) {
    setSyncedOff(overlayOff);
    setOffIds(overlay?.songQueueOffEventIds ?? []);
  }
  const queueOn = eventId !== null && !offIds.includes(eventId);

  // Whether a DJ account also gets guest features — for a DJ who is also on
  // the guest list. Absent means on; same sync-during-render pattern.
  const overlayDjGuest = overlay?.djGuestFeatures !== false;
  const [djGuest, setDjGuest] = useState(overlayDjGuest);
  const [syncedDjGuest, setSyncedDjGuest] = useState(overlayDjGuest);
  const [savingDjGuest, setSavingDjGuest] = useState(false);
  if (overlayDjGuest !== syncedDjGuest) {
    setSyncedDjGuest(overlayDjGuest);
    setDjGuest(overlayDjGuest);
  }

  async function toggleDjGuest() {
    if (savingDjGuest) return;
    setSavingDjGuest(true);
    setToggleError(null);
    const next = !djGuest;
    try {
      await updateWeddingLive({ djGuestFeatures: next });
      setDjGuest(next);
    } catch (cause) {
      setToggleError(cause instanceof Error ? cause.message : "That didn't save.");
    } finally {
      setSavingDjGuest(false);
    }
  }

  async function toggleQueueOn() {
    if (!eventId || savingOff) return;
    setSavingOff(true);
    setToggleError(null);
    const next = queueOn ? [...offIds, eventId] : offIds.filter((id) => id !== eventId);
    try {
      await updateWeddingLive({ songQueueOffEventIds: next });
      setOffIds(next);
    } catch (cause) {
      setToggleError(cause instanceof Error ? cause.message : "That didn't save.");
    } finally {
      setSavingOff(false);
    }
  }

  useEffect(() => {
    if (!eventId) return;
    const { db } = getFirebase();
    return onSnapshot(
      staffSongQueueQuery(db, eventId),
      (snap) => {
        setSongs(snap.docs.map(queuedSongFromDoc));
        setLoadError(null);
      },
      (cause) => setLoadError(cause.message)
    );
  }, [eventId]);

  // The private request log: who asked and their notes. One listener for all
  // events — it's small, and it saves re-subscribing on every pill tap.
  useEffect(() => {
    const { db } = getFirebase();
    return onSnapshot(
      songRequestsQuery(db),
      (snap) => setRequests(snap.docs.map(songRequestFromDoc)),
      (cause) => setLoadError(cause.message)
    );
  }, []);

  const notesBySong = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const r of requests) {
      if (!r.queueId || !r.note) continue;
      map.set(r.queueId, [...(map.get(r.queueId) ?? []), r.note]);
    }
    return map;
  }, [requests]);

  /** Requests from before the voting queue existed: they have no queue entry. */
  const legacy = useMemo(
    () => requests.filter((r) => !r.queueId && r.eventId === eventId),
    [requests, eventId]
  );

  const { playing, upNext, done } = useMemo(() => {
    const list = songs ?? [];
    return {
      playing: list.filter((s) => s.status === "playing"),
      upNext: list.filter((s) => s.status === "queued").sort(byVotes),
      done: list.filter((s) => s.status === "played" || s.status === "removed"),
    };
  }, [songs]);

  async function changeStatus(song: QueuedSong, status: SongStatus) {
    if (busyId) return;
    setBusyId(song.id);
    setActionError(null);
    try {
      await setSongStatus(song.id, status);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "That didn't save.");
    } finally {
      setBusyId(null);
    }
  }

  async function toggleOverride() {
    if (toggling) return;
    setToggling(true);
    setToggleError(null);
    const next = !override;
    try {
      await updateWeddingLive({ songRequestsOverride: next });
      setOverride(next);
    } catch (cause) {
      setToggleError(cause instanceof Error ? cause.message : "That didn't save.");
    } finally {
      setToggling(false);
    }
  }

  const card = (song: QueuedSong, rank?: number) => (
    <SongCard
      key={song.id}
      song={song}
      rank={rank}
      notes={notesBySong.get(song.id) ?? []}
      canRun={canRun}
      busy={busyId !== null}
      onStatus={(status) => void changeStatus(song, status)}
    />
  );

  return (
    <div className="mt-3">
      <PanelNote>
        Guests add songs and upvote them; most votes plays first. Requests and votes
        close 30 minutes before each event unless you lift it below.
      </PanelNote>

      <Link
        href="/dashboard/dj"
        className="mt-3 flex items-center justify-between gap-3 rounded-card bg-tideline px-4 py-3.5 text-foam transition-colors hover:bg-deeptide-deep"
      >
        <span>
          <span className="block font-sans text-[14px] font-medium">Open the DJ display</span>
          <span className="mt-0.5 block font-sans text-[11.5px] text-foam/70">
            Full screen, big type, for the laptop in the booth.
          </span>
        </span>
        <span aria-hidden className="font-sans text-[18px]">→</span>
      </Link>

      {canOverride ? (
        <div className="mt-3 flex items-center justify-between gap-3 rounded-card bg-white p-3.5 ring-1 ring-hairline/50">
          <div>
            <p className="font-sans text-[13.5px] font-medium leading-snug text-driftwood">
              {override ? "Cutoff lifted" : "Cutoff enforced"}
            </p>
            <p className="mt-0.5 font-sans text-[11.5px] leading-snug text-driftwood-faint">
              {override
                ? "Guests can request and vote on Sangeet songs at any time, even during it."
                : "Sangeet requests and votes close 30 minutes before it starts."}
            </p>
          </div>
          <button
            type="button"
            disabled={toggling}
            onClick={() => void toggleOverride()}
            className="shrink-0 rounded-pill bg-coral px-4 py-2 font-sans text-[13px] font-medium text-foam transition-colors hover:bg-coral-deep disabled:opacity-40"
          >
            {toggling ? "Saving…" : override ? "Restore cutoff" : "Lift cutoff"}
          </button>
        </div>
      ) : null}
      {canToggleQueue ? (
        <div className="mt-3 flex items-center justify-between gap-3 rounded-card bg-white p-3.5 ring-1 ring-hairline/50">
          <div>
            <p className="font-sans text-[13.5px] font-medium leading-snug text-driftwood">
              {djGuest ? "DJ is also a guest" : "DJ is staff only"}
            </p>
            <p className="mt-0.5 font-sans text-[11.5px] leading-snug text-driftwood-faint">
              {djGuest
                ? "DJ accounts can RSVP, chat, vote and request songs like any guest."
                : "DJ accounts see the song queue and the DJ display, nothing else."}
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={djGuest}
            disabled={savingDjGuest}
            onClick={() => void toggleDjGuest()}
            className="shrink-0 rounded-pill px-4 py-2 font-sans text-[13px] font-medium text-driftwood-soft ring-1 ring-hairline/60 hover:text-driftwood disabled:opacity-40"
          >
            {savingDjGuest ? "Saving…" : djGuest ? "Turn off" : "Turn on"}
          </button>
        </div>
      ) : null}
      {toggleError ? (
        <p className="mt-2 font-sans text-[13px] text-coral-ink">{toggleError}</p>
      ) : null}

      <div className="mt-4 flex flex-wrap gap-2" role="tablist" aria-label="Event">
        {config.events.map((event) => (
          <button
            key={event.id}
            type="button"
            role="tab"
            aria-selected={event.id === eventId}
            onClick={() => {
              if (event.id === eventId) return;
              setSongs(null);
              setEventId(event.id);
            }}
            className={`rounded-pill px-3.5 py-1.5 font-sans text-[12.5px] font-medium ${
              event.id === eventId
                ? "bg-driftwood text-foam"
                : "text-driftwood-soft ring-1 ring-hairline/60"
            }`}
          >
            {event.name}
            {offIds.includes(event.id) ? " · off" : ""}
          </button>
        ))}
      </div>

      {eventId ? (
        <div className="mt-3 flex items-center justify-between gap-3 rounded-card bg-white p-3.5 ring-1 ring-hairline/50">
          <div>
            <p className="font-sans text-[13.5px] font-medium leading-snug text-driftwood">
              {queueOn ? "Song queue on" : "Song queue off"}
            </p>
            <p className="mt-0.5 font-sans text-[11.5px] leading-snug text-driftwood-faint">
              {queueOn
                ? "Guests attending this event can add and upvote songs."
                : "Guests don't see a song queue for this event."}
            </p>
          </div>
          {canToggleQueue ? (
            <button
              type="button"
              role="switch"
              aria-checked={queueOn}
              disabled={savingOff}
              onClick={() => void toggleQueueOn()}
              className="shrink-0 rounded-pill px-4 py-2 font-sans text-[13px] font-medium text-driftwood-soft ring-1 ring-hairline/60 hover:text-driftwood disabled:opacity-40"
            >
              {savingOff ? "Saving…" : queueOn ? "Turn off" : "Turn on"}
            </button>
          ) : null}
        </div>
      ) : null}

      {loadError ? (
        <p className="mt-3 font-sans text-[13px] text-coral-ink">{loadError}</p>
      ) : null}
      {actionError ? (
        <p className="mt-3 font-sans text-[13px] text-coral-ink">{actionError}</p>
      ) : null}

      {songs === null ? (
        <p className="mt-4 font-sans text-[13px] text-driftwood-faint">Loading the queue…</p>
      ) : (
        <div className="mt-4 flex flex-col gap-5">
          <section>
            <p className={sectionLabel}>Now playing</p>
            <div className="mt-2 flex flex-col gap-2">
              {playing.length ? (
                playing.map((song) => card(song))
              ) : (
                <p className="rounded-card border border-dashed border-hairline-dashed px-3.5 py-3 font-sans text-[13px] text-driftwood-faint">
                  Nothing playing.{canRun ? " Tap Play on a song below." : ""}
                </p>
              )}
            </div>
          </section>

          <section>
            <p className={sectionLabel}>Up next · {upNext.length}</p>
            <div className="mt-2 flex flex-col gap-2">
              {upNext.length ? (
                upNext.map((song, i) => card(song, i + 1))
              ) : (
                <p className="rounded-card border border-dashed border-hairline-dashed px-3.5 py-3 font-sans text-[13px] text-driftwood-faint">
                  No songs queued for this event.
                </p>
              )}
            </div>
          </section>

          {done.length ? (
            <section>
              <button
                type="button"
                onClick={() => setShowDone((v) => !v)}
                aria-expanded={showDone}
                className={`${sectionLabel} hover:text-driftwood`}
              >
                Played & removed · {done.length} {showDone ? "▴" : "▾"}
              </button>
              {showDone ? (
                <div className="mt-2 flex flex-col gap-2 opacity-80">
                  {done.map((song) => card(song))}
                </div>
              ) : null}
            </section>
          ) : null}

          {legacy.length ? (
            <section>
              <p className={sectionLabel}>Older requests (before voting) · {legacy.length}</p>
              <div className="mt-2 flex flex-col gap-2">
                {legacy.map((r) => (
                  <div key={r.id} className="rounded-card bg-white p-3.5 ring-1 ring-hairline/50">
                    <p className="font-sans text-[14px] font-medium text-driftwood">{r.title}</p>
                    {r.artist ? (
                      <p className="mt-0.5 font-sans text-[12.5px] text-driftwood-soft">{r.artist}</p>
                    ) : null}
                    {r.note ? (
                      <p className="mt-1 font-sans text-[12px] italic text-driftwood-soft">“{r.note}”</p>
                    ) : null}
                  </div>
                ))}
              </div>
            </section>
          ) : null}
        </div>
      )}
    </div>
  );
}
