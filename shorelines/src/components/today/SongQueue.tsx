"use client";

/**
 * GUEST SONG QUEUE — the whole upvotable queue for the next event, plus a
 * small "add a song" form. Collapsed it's a banner; expanded it lists every
 * queued song with an up-arrow beside it, coloured when you've voted.
 *
 * Two live listeners (`onSnapshot`), so the list reorders itself as other
 * guests vote without a refresh:
 *   - songQueue for this event, already sorted most-votes-first by the query;
 *   - songVotes filtered to *your* uid, which is just the set of song ids
 *     you've upvoted — that's what decides each arrow's colour.
 *
 * Tapping an arrow flips it immediately (an "optimistic" update) and then asks
 * the server; if the server refuses, the arrow flips back and an error shows.
 * The one-vote-per-song rule and the 30-minute cutoff are enforced in the
 * `setSongVote` / `submitSongRequest` callables — nothing here is the guard.
 */

import { useEffect, useMemo, useState } from "react";
import { onAuthStateChanged } from "firebase/auth";
import { onSnapshot } from "firebase/firestore";
import { ChevronUp, Music2 } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { getFirebase } from "@/lib/firebase/client";
import {
  myVotesQuery,
  nowPlayingQuery,
  queuedSongFromDoc,
  setSongVote,
  songQueueQuery,
  submitSongRequest,
  type QueuedSong,
} from "@/lib/firebase/songRequests";
import type { WeddingEvent } from "@/content/wedding";
import type { Lookup } from "@/i18n/weddingCopy";

const inputClass =
  "rounded-card bg-card px-3.5 py-2.5 font-sans text-[14px] text-driftwood outline-none placeholder:text-driftwood-faint";

export function SongQueue({
  event,
  eventLabel,
  overrideActive,
  t,
}: {
  event: WeddingEvent;
  eventLabel: string;
  overrideActive: boolean;
  t: Lookup;
}) {
  const [open, setOpen] = useState(false);
  const [uid, setUid] = useState<string | null>(null);
  const [songs, setSongs] = useState<QueuedSong[] | null>(null);
  const [myVotes, setMyVotes] = useState<Set<string>>(new Set());
  /** Arrows tapped but not yet confirmed: songId -> the state we're asking for. */
  const [pending, setPending] = useState<Map<string, boolean>>(new Map());
  const [voteError, setVoteError] = useState<string | null>(null);

  const [title, setTitle] = useState("");
  const [artist, setArtist] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<"new" | "merged" | null>(null);

  useEffect(() => {
    const { auth } = getFirebase();
    return onAuthStateChanged(auth, (user) => setUid(user?.uid ?? null));
  }, []);

  // Only listen while expanded: a collapsed banner shouldn't hold a live
  // connection open for every guest sitting on the Today screen.
  useEffect(() => {
    if (!open) return;
    const { db } = getFirebase();
    return onSnapshot(
      songQueueQuery(db, event.id),
      (snap) => setSongs(snap.docs.map(queuedSongFromDoc)),
      () => setSongs([])
    );
  }, [open, event.id]);

  useEffect(() => {
    if (!open || !uid) return;
    const { db } = getFirebase();
    return onSnapshot(myVotesQuery(db, uid, event.id), (snap) =>
      setMyVotes(new Set(snap.docs.map((d) => d.get("songId") as string)))
    );
  }, [open, uid, event.id]);

  /** What the UI shows: confirmed votes with any in-flight taps laid on top. */
  const shownVotes = useMemo(() => {
    const next = new Set(myVotes);
    for (const [songId, voted] of pending) {
      if (voted) next.add(songId);
      else next.delete(songId);
    }
    return next;
  }, [myVotes, pending]);

  async function toggleVote(song: QueuedSong) {
    if (pending.has(song.id)) return; // one request per arrow at a time
    const want = !shownVotes.has(song.id);
    setVoteError(null);
    setPending((m) => new Map(m).set(song.id, want));
    try {
      await setSongVote(song.id, want);
    } catch (cause) {
      setVoteError(cause instanceof Error ? cause.message : t("songRequests.voteFailed"));
    } finally {
      setPending((m) => {
        const next = new Map(m);
        next.delete(song.id);
        return next;
      });
    }
  }

  async function handleSubmit() {
    if (!title.trim() || busy) return;
    setBusy(true);
    setError(null);
    setSent(null);
    try {
      const result = await submitSongRequest(
        event.id,
        title.trim(),
        artist.trim() || undefined,
        note.trim() || undefined
      );
      setTitle("");
      setArtist("");
      setNote("");
      setSent(result.merged ? "merged" : "new");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("songRequests.sendFailed"));
    } finally {
      setBusy(false);
    }
  }

  // Vote counts shift by our own pending tap so the number moves with the arrow.
  function shownCount(song: QueuedSong): number {
    const want = pending.get(song.id);
    if (want === undefined) return song.votes;
    const had = myVotes.has(song.id);
    if (want && !had) return song.votes + 1;
    if (!want && had) return Math.max(0, song.votes - 1);
    return song.votes;
  }

  /*
   * Re-sort on the client by the *shown* count, same rule as the server query
   * (most votes, then first asked). Without this, your tap changes the number
   * at once but the row only moves ~half a second later when the server's
   * snapshot lands — two separate jolts. With it, number and position move
   * together, and the snapshot then agrees, so nothing moves twice.
   */
  const orderedSongs = (songs ?? [])
    .map((song) => ({ song, count: shownCount(song) }))
    .sort(
      (a, b) =>
        b.count - a.count ||
        (a.song.createdAt?.toMillis() ?? 0) - (b.song.createdAt?.toMillis() ?? 0)
    );

  // Guests who've asked their OS for less motion get instant reorders.
  const reduceMotion = useReducedMotion();

  return (
    <div className="rounded-card border border-driftwood/[0.08] bg-foam px-5 py-4.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          setOpen((v) => !v);
          setSent(null);
          setError(null);
          setVoteError(null);
        }}
        className="flex w-full items-center justify-between gap-3 text-left"
      >
        <div>
          <p className="font-sans text-[9.5px] font-semibold uppercase tracking-[0.28em] text-driftwood-faint">
            {t("songRequests.title")}
          </p>
          <p className="mt-1.5 font-sans text-[13px] leading-[1.5] text-driftwood-soft">
            {t("songRequests.body", { event: eventLabel })}
          </p>
          {overrideActive ? (
            <p className="mt-1 font-sans text-[11.5px] text-coral-ink">
              {t("songRequests.overrideNote")}
            </p>
          ) : null}
        </div>
        <span className="flex-none font-sans text-[11.5px] font-medium text-coral-ink">
          {open ? t("songRequests.close") : t("songRequests.cta")}
        </span>
      </button>

      {open ? (
        <div className="mt-3.5 border-t border-driftwood/[0.08] pt-3.5">
          <p className="font-sans text-[9.5px] font-semibold uppercase tracking-[0.28em] text-driftwood-faint">
            {t("songRequests.queueHeading")}
          </p>

          {songs === null ? (
            <p className="mt-2.5 font-sans text-[13px] text-driftwood-faint">
              {t("songRequests.loading")}
            </p>
          ) : songs.length === 0 ? (
            <p className="mt-2.5 font-sans text-[13px] text-driftwood-faint">
              {t("songRequests.queueEmpty")}
            </p>
          ) : (
            <ol className="mt-2 flex flex-col">
              {/*
                `layout` is a FLIP animation: when a row's position in the list
                changes, motion measures where it was and where it is now, then
                slides it between the two instead of letting it jump. A fixed
                0.55s ease-out glide (fast start, gentle stop) is easy to follow
                with the eye even when several rows shift at once. New songs
                fade in; a played or removed song fades out while the rows
                below slide up into its place (`popLayout`). `initial={false}`
                stops the whole list fading in when the card first opens.
              */}
              <AnimatePresence initial={false} mode="popLayout">
              {orderedSongs.map(({ song, count }) => {
                const voted = shownVotes.has(song.id);
                return (
                  <motion.li
                    key={song.id}
                    layout={reduceMotion ? false : "position"}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{
                      layout: { duration: 0.55, ease: "easeOut" },
                      opacity: { duration: 0.2 },
                    }}
                    className="flex items-center gap-3 border-b border-driftwood/[0.06] bg-foam py-2.5 last:border-b-0"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-sans text-[14px] font-medium text-driftwood">
                        {song.title}
                      </p>
                      {song.artist ? (
                        <p className="truncate font-sans text-[12px] text-driftwood-soft">
                          {song.artist}
                        </p>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      onClick={() => void toggleVote(song)}
                      aria-pressed={voted}
                      aria-label={
                        voted
                          ? t("songRequests.removeVote", { song: song.title })
                          : t("songRequests.upvote", { song: song.title })
                      }
                      className={`flex w-11 flex-none flex-col items-center rounded-card py-1 transition-colors ${
                        voted
                          ? "bg-coral text-foam"
                          : "text-driftwood-faint ring-1 ring-hairline/60 hover:text-driftwood"
                      }`}
                    >
                      <ChevronUp aria-hidden className="size-4.5" strokeWidth={2.5} />
                      <span className="font-sans text-[12px] font-semibold tabular-nums">
                        {count}
                      </span>
                    </button>
                  </motion.li>
                );
              })}
              </AnimatePresence>
            </ol>
          )}
          {voteError ? (
            <p className="mt-2 font-sans text-[12.5px] text-coral-ink">{voteError}</p>
          ) : null}

          <div className="mt-4 flex flex-col gap-2.5 border-t border-driftwood/[0.08] pt-3.5">
            <p className="font-sans text-[9.5px] font-semibold uppercase tracking-[0.28em] text-driftwood-faint">
              {t("songRequests.addHeading")}
            </p>
            {/*
              The placeholder is the only visible copy here, so it has to be
              mirrored into aria-label: a placeholder is not an accessible name.
            */}
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              aria-label={t("songRequests.titleLabel")}
              placeholder={t("songRequests.titleLabel")}
              className={inputClass}
            />
            <input
              value={artist}
              onChange={(e) => setArtist(e.target.value)}
              aria-label={t("songRequests.artistLabel")}
              placeholder={t("songRequests.artistLabel")}
              className={inputClass}
            />
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              aria-label={t("songRequests.noteLabel")}
              placeholder={t("songRequests.noteLabel")}
              className={inputClass}
            />
            {error ? (
              <p className="font-sans text-[12.5px] text-coral-ink">{error}</p>
            ) : null}
            {sent && !error ? (
              <p className="font-sans text-[12.5px] text-palm">
                {sent === "merged" ? t("songRequests.merged") : t("songRequests.sent")}
              </p>
            ) : null}
            <button
              type="button"
              disabled={!title.trim() || busy}
              onClick={() => void handleSubmit()}
              className="self-start rounded-pill bg-coral px-5 py-2.5 font-sans text-[13.5px] font-medium text-foam disabled:opacity-40"
            >
              {busy ? t("songRequests.submitting") : t("songRequests.submit")}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * "Now playing" for the event that's running right now. Renders nothing
 * until the DJ taps Play on something, so it costs guests no attention when
 * there's nothing to show — and it's read-only, deliberately: once the queue
 * closes 30 minutes before the event, phones are for glancing, not voting.
 *
 * Hidden once a song has been "playing" for longer than any song runs
 * (NOW_PLAYING_STALE_MS): the DJ moving on to something nobody requested and
 * forgetting to tap Stop shouldn't leave the wrong title on every phone.
 */
const NOW_PLAYING_STALE_MS = 10 * 60 * 1000;

export function NowPlaying({ event, t }: { event: WeddingEvent; t: Lookup }) {
  const [song, setSong] = useState<QueuedSong | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // Re-check staleness while the screen sits open, not only on new snapshots.
  useEffect(() => {
    if (!song) return;
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [song]);

  useEffect(() => {
    const { db } = getFirebase();
    return onSnapshot(
      nowPlayingQuery(db, event.id),
      (snap) => {
        setNow(Date.now());
        setSong(snap.docs[0] ? queuedSongFromDoc(snap.docs[0]) : null);
      },
      () => setSong(null)
    );
  }, [event.id]);

  if (!song) return null;
  // No timestamp yet means the write is still landing — it just started.
  const startedAt = song.statusUpdatedAt?.toMillis();
  if (startedAt !== undefined && now - startedAt > NOW_PLAYING_STALE_MS) return null;
  return (
    <div
      className="flex items-center gap-3 rounded-card border border-driftwood/[0.08] bg-foam px-5 py-3.5"
      aria-live="polite"
    >
      <Music2 aria-hidden className="size-4.5 flex-none text-coral-ink" />
      <div className="min-w-0">
        <p className="font-sans text-[9.5px] font-semibold uppercase tracking-[0.28em] text-driftwood-faint">
          {t("songRequests.nowPlaying")}
        </p>
        <p className="mt-0.5 truncate font-sans text-[14px] font-medium text-driftwood">
          {song.title}
          {song.artist ? (
            <span className="font-normal text-driftwood-soft"> · {song.artist}</span>
          ) : null}
        </p>
      </div>
    </div>
  );
}
