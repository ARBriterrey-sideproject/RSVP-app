"use client";

/**
 * GUEST SONG QUEUE — the body of /songs: the "add a song" form first, since
 * that's what guests come for, then the whole upvotable queue with an up-arrow
 * beside each song, coloured when you've voted.
 *
 * Two live listeners (`onSnapshot`), so the list reorders itself as other
 * guests vote without a refresh:
 *   - songQueue for this event, already sorted most-votes-first by the query;
 *   - songVotes filtered to *your* uid, which is just the set of song ids
 *     you've upvoted — that's what decides each arrow's colour.
 *
 * Adding a song is SongSearchForm: search iTunes, tap the real track (or send
 * it as typed). Matched songs show their album artwork in the list.
 *
 * No sign-in and no RSVP needed: any session may request and vote, and
 * `watchGuestSession` starts an anonymous one for a guest who has none.
 *
 * Tapping an arrow flips it immediately (an "optimistic" update) and then asks
 * the server; if the server refuses, the arrow flips back and an error shows.
 * Past the cutoff (`acceptsRequests` false) the queue stays up, read-only.
 * The one-vote-per-song rule and the 30-minute cutoff are enforced in the
 * `setSongVote` / `submitSongRequest` callables — nothing here is the guard.
 */

import { Card, GROUP_GAP, SectionHeading } from "@/components/levels";
import { useEffect, useMemo, useState } from "react";
import { onSnapshot } from "firebase/firestore";
import { ChevronUp } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { getFirebase } from "@/lib/firebase/client";
import { watchGuestSession } from "@/lib/firebase/guestSession";
import {
  myVotesQuery,
  queuedSongFromDoc,
  setSongVote,
  songQueueQuery,
  type QueuedSong,
} from "@/lib/firebase/songRequests";
import { Artwork, SongSearchForm } from "@/components/today/SongSearchForm";
import type { WeddingEvent } from "@/content/wedding";
import type { Lookup } from "@/i18n/weddingCopy";

export function SongQueue({
  event,
  eventLabel,
  overrideActive,
  acceptsRequests,
  t,
}: {
  event: WeddingEvent;
  eventLabel: string;
  overrideActive: boolean;
  /** False past the cutoff: no form, and the arrows are disabled. */
  acceptsRequests: boolean;
  t: Lookup;
}) {
  /** Any session, anonymous included — guests don't sign in. */
  const [uid, setUid] = useState<string | null>(null);
  const [songs, setSongs] = useState<QueuedSong[] | "error" | null>(null);
  const [myVotes, setMyVotes] = useState<Set<string>>(new Set());
  /** Arrows tapped but not yet confirmed: songId -> the state we're asking for. */
  const [pending, setPending] = useState<Map<string, boolean>>(new Map());
  const [voteError, setVoteError] = useState<string | null>(null);

  useEffect(() => {
    const { auth } = getFirebase();
    return watchGuestSession(auth, (user) => setUid(user?.uid ?? null));
  }, []);

  // The rules want a session, anonymous or not: listening before there is one
  // would be refused and show a queue error to a guest who did nothing wrong.
  useEffect(() => {
    if (!uid) return;
    const { db } = getFirebase();
    return onSnapshot(
      songQueueQuery(db, event.id),
      (snap) => setSongs(snap.docs.map(queuedSongFromDoc)),
      () => setSongs("error")
    );
  }, [uid, event.id]);

  useEffect(() => {
    if (!uid) return;
    const { db } = getFirebase();
    return onSnapshot(
      myVotesQuery(db, uid, event.id),
      (snap) => setMyVotes(new Set(snap.docs.map((d) => d.get("songId") as string))),
      // Refused once the guest signs out: forget their votes, don't throw.
      () => setMyVotes(new Set())
    );
  }, [uid, event.id]);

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
  const orderedSongs = (Array.isArray(songs) ? songs : [])
    .map((song) => ({ song, count: shownCount(song) }))
    .sort(
      (a, b) =>
        b.count - a.count ||
        (a.song.createdAt?.toMillis() ?? 0) - (b.song.createdAt?.toMillis() ?? 0)
    );

  // Guests who've asked their OS for less motion get instant reorders.
  const reduceMotion = useReducedMotion();

  return (
    <div className="flex flex-col">
      <p className="font-sans text-[14px] leading-[1.55] text-driftwood-soft">
        {t(acceptsRequests ? "songRequests.body" : "songRequests.closed", {
          event: eventLabel,
        })}
      </p>
      {overrideActive ? (
        <p className="mt-1.5 font-sans text-[12.5px] text-coral-ink">
          {t("songRequests.overrideNote")}
        </p>
      ) : null}

      {acceptsRequests ? (
        <section className="pt-6">
          <SectionHeading>{t("songRequests.addHeading")}</SectionHeading>
          <Card>
            {uid ? (
              <SongSearchForm eventId={event.id} />
            ) : (
              <p className="font-sans text-[13px] text-driftwood-soft">
                {t("songRequests.loading")}
              </p>
            )}
          </Card>
        </section>
      ) : null}

      <section className={GROUP_GAP}>
        <SectionHeading>{t("songRequests.queueHeading")}</SectionHeading>
        <Card>
          {songs === "error" ? (
            <p role="alert" className="font-sans text-[13px] text-coral-ink">
              {t("songRequests.queueError")}
            </p>
          ) : songs === null ? (
            <p className="font-sans text-[13px] text-driftwood-soft">
              {t("songRequests.loading")}
            </p>
          ) : songs.length === 0 ? (
            <p className="font-sans text-[13px] text-driftwood-soft">
              {t("songRequests.queueEmpty")}
            </p>
          ) : (
            <ol className="flex flex-col">
              {/*
                `layout` is a FLIP animation: when a row's position in the list
                changes, motion measures where it was and where it is now, then
                slides it between the two instead of letting it jump. A fixed
                0.55s ease-out glide (fast start, gentle stop) is easy to follow
                with the eye even when several rows shift at once. New songs
                fade in; a played or removed song fades out while the rows
                below slide up into its place (`popLayout`). `initial={false}`
                stops the whole list fading in when the page first loads.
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
                    className="flex items-center gap-3 border-b border-driftwood/[0.06] bg-card py-2.5 last:border-b-0"
                  >
                    {song.artworkUrl ? <Artwork url={song.artworkUrl} size={40} /> : null}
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
                      disabled={!uid || !acceptsRequests}
                      onClick={() => void toggleVote(song)}
                      aria-pressed={voted}
                      aria-label={
                        voted
                          ? t("songRequests.removeVote", { song: song.title })
                          : t("songRequests.upvote", { song: song.title })
                      }
                      className={`flex w-11 flex-none flex-col items-center rounded-card py-1 transition-colors disabled:opacity-50 ${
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
        </Card>
      </section>
    </div>
  );
}
