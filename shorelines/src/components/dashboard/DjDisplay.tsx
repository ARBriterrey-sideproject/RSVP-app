"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { onSnapshot } from "firebase/firestore";
import {
  AnimatePresence,
  animate,
  motion,
  useMotionValue,
  useReducedMotion,
  useTransform,
  type PanInfo,
  type Transition,
} from "motion/react";
import type { EventId, WeddingConfig, WeddingOverlay } from "@/content/schema";
import { getFirebase } from "@/lib/firebase/client";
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
import { byVotes, defaultEventId } from "./SongRequestsPanel";
import { useStaffAuth } from "./StaffAuthProvider";

/**
 * THE DJ DISPLAY — /dashboard/dj.
 *
 * A full-screen version of the Song requests panel for the laptop or tablet in
 * the DJ booth: dark (it's read in a dim room, next to a lit mixer), big type
 * (read from an arm's length away, mid-mix), and one obvious button — "Play
 * next" — for the thing the DJ does all night.
 *
 * Same data and same writes as the panel: two live listeners (the event's
 * songQueue, and songRequests for guests' notes) and the `setSongStatus`
 * callable. Starting a song marks whatever was playing as played, server-side,
 * so "Play next" is one call, not two.
 *
 * Open to `viewSongRequests` (the DJ and up). The buttons need `runSongQueue`,
 * which the DJ also holds. The cutoff and the per-event on/off switch stay on
 * the dashboard — admin-only, and not something to fat-finger mid-set.
 */

/** Matches SONG_REQUEST_CUTOFF_MS in TodayScreen and the callables. */
const SONG_REQUEST_CUTOFF_MS = 30 * 60 * 1000;

const REORDER: Transition = { duration: 0.55, ease: [0.22, 1, 0.36, 1] };
const NO_MOTION: Transition = { duration: 0 };

/**
 * Keeps the screen on while the display is open. Best-effort: browsers drop
 * the lock when the tab is hidden, so it is re-requested on return.
 */
function useWakeLock() {
  useEffect(() => {
    if (typeof navigator === "undefined" || !("wakeLock" in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let cancelled = false;

    const request = async () => {
      try {
        const next = await navigator.wakeLock.request("screen");
        if (cancelled) void next.release();
        else lock = next;
      } catch {
        // Denied (battery saver, unsupported) — the display still works.
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void request();
    };

    void request();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      void lock?.release();
    };
  }, []);
}

function useNow(intervalMs: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

export function DjDisplay({
  config,
  overlay,
}: {
  config: WeddingConfig;
  overlay: WeddingOverlay | null;
}) {
  const { state, allows, signOut } = useStaffAuth();
  const canRun = allows("runSongQueue");
  const reduceMotion = useReducedMotion();
  const rowTransition = reduceMotion ? NO_MOTION : REORDER;
  const now = useNow(15_000);
  useWakeLock();

  const [eventId, setEventId] = useState<EventId | null>(() =>
    defaultEventId(config, Date.now())
  );
  const [songs, setSongs] = useState<QueuedSong[] | null>(null);
  const [requests, setRequests] = useState<SongRequest[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);
  /** The last song swiped away, offered back for ~5 s in case it was a mis-swipe. */
  const [undo, setUndo] = useState<QueuedSong | null>(null);
  const undoTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (undoTimer.current) window.clearTimeout(undoTimer.current);
    },
    []
  );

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

  const { playing, upNext, done } = useMemo(() => {
    const list = songs ?? [];
    return {
      playing: list.find((s) => s.status === "playing") ?? null,
      upNext: list.filter((s) => s.status === "queued").sort(byVotes),
      done: list
        .filter((s) => s.status === "played" || s.status === "removed")
        .reverse(),
    };
  }, [songs]);

  const event = config.events.find((e) => e.id === eventId) ?? null;
  const queueOff = eventId !== null && (overlay?.songQueueOffEventIds ?? []).includes(eventId);
  const override = overlay?.songRequestsOverride === true;
  const closesAt = event ? Date.parse(event.startsAt) - SONG_REQUEST_CUTOFF_MS : 0;
  const timeFmt = new Intl.DateTimeFormat("en-IN", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: config.dates.timeZone,
  });
  const requestsLine = !event
    ? ""
    : queueOff
      ? "Song queue switched off for this event"
      : override
        ? "Guests can still request and vote — cutoff lifted"
        : now < closesAt
          ? `Guests can request and vote until ${timeFmt.format(closesAt)}`
          : "Requests and votes are closed — the order below is final";

  async function changeStatus(song: QueuedSong, status: SongStatus): Promise<boolean> {
    if (busyId || !canRun) return false;
    setBusyId(song.id);
    setActionError(null);
    try {
      await setSongStatus(song.id, status);
      return true;
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "That didn't save.");
      return false;
    } finally {
      setBusyId(null);
    }
  }

  /** Remove (by swipe or button), then offer it back for a few seconds. */
  async function removeWithUndo(song: QueuedSong) {
    if (!(await changeStatus(song, "removed"))) return;
    if (undoTimer.current) window.clearTimeout(undoTimer.current);
    setUndo(song);
    undoTimer.current = window.setTimeout(() => setUndo(null), 5000);
  }

  function undoRemove() {
    if (!undo) return;
    if (undoTimer.current) window.clearTimeout(undoTimer.current);
    const song = undo;
    setUndo(null);
    void changeStatus(song, "queued");
  }

  if (state.status !== "ready") return null;

  if (!allows("viewSongRequests")) {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-tideline px-6 text-foam">
        <p className="font-sans text-[15px]">This account can&apos;t open the DJ display.</p>
      </main>
    );
  }

  const next = upNext[0] ?? null;
  const busy = busyId !== null;

  return (
    <main className="min-h-dvh bg-tideline text-foam">
      <div className="mx-auto flex w-full max-w-[1200px] flex-col gap-6 px-4 py-5 sm:px-8 sm:py-7">
        {/* ── Header: event switcher, clock, exits ─────────────────────── */}
        <header className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <div className="flex min-w-0 items-baseline gap-4">
            <h1 className="font-sans text-[13px] font-semibold uppercase tracking-[0.3em] text-shallows">
              DJ display
            </h1>
            <p className="font-sans text-[22px] font-medium tabular-nums text-foam/90">
              {timeFmt.format(now)}
            </p>
          </div>
          <div className="flex items-center gap-4 font-sans text-[13px]">
            <Link href="/dashboard" className="text-foam/60 underline-offset-4 hover:text-foam hover:underline">
              Dashboard
            </Link>
            <button
              type="button"
              onClick={() => void document.documentElement.requestFullscreen?.().catch(() => {})}
              className="text-foam/60 underline-offset-4 hover:text-foam hover:underline"
            >
              Full screen
            </button>
            <button
              type="button"
              onClick={() => void signOut()}
              className="text-foam/60 underline-offset-4 hover:text-foam hover:underline"
            >
              Sign out
            </button>
          </div>
        </header>

        <nav className="flex flex-wrap gap-2" role="tablist" aria-label="Event">
          {config.events.map((e) => {
            const selected = e.id === eventId;
            const off = (overlay?.songQueueOffEventIds ?? []).includes(e.id);
            return (
              <button
                key={e.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => {
                  if (selected) return;
                  setSongs(null);
                  setShowDone(false);
                  setEventId(e.id);
                }}
                className={`rounded-pill px-4 py-2 font-sans text-[14px] font-medium transition-colors ${
                  selected
                    ? "bg-foam text-tideline"
                    : "text-foam/70 ring-1 ring-foam/20 hover:text-foam hover:ring-foam/40"
                }`}
              >
                {e.name}
                {off ? " · off" : ""}
              </button>
            );
          })}
        </nav>

        {requestsLine ? (
          <p className="-mt-2 font-sans text-[13px] text-foam/60">{requestsLine}</p>
        ) : null}

        {loadError ? <ErrorLine>{loadError}</ErrorLine> : null}
        {actionError ? <ErrorLine>{actionError}</ErrorLine> : null}

        {songs === null ? (
          <p className="py-16 text-center font-sans text-[16px] text-foam/60">Loading the queue…</p>
        ) : (
          <div className="grid gap-6 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
            {/* ── Left: now playing + the one big button ─────────────────── */}
            <section className="flex flex-col gap-4">
              <div
                className="rounded-[20px] bg-deeptide-deep/60 p-6 ring-1 ring-foam/10 sm:p-8"
                aria-live="polite"
              >
                <Eyebrow>Now playing</Eyebrow>
                {playing ? (
                  <>
                    <p className="mt-3 font-sans text-[34px] font-semibold leading-[1.1] sm:text-[44px]">
                      {playing.title}
                    </p>
                    {playing.artist ? (
                      <p className="mt-2 font-sans text-[20px] text-foam/70">{playing.artist}</p>
                    ) : null}
                    <p className="mt-3 font-sans text-[14px] text-foam/50">
                      {votesLabel(playing.votes)} · {askedLabel(playing.requestCount)}
                    </p>
                    {canRun ? (
                      <div className="mt-5 flex flex-wrap gap-2.5">
                        {/*
                          For when the DJ moves on to something nobody asked
                          for: this marks the request played and empties Now
                          playing, so guests' phones show no song at all
                          rather than one that finished ten minutes ago.
                        */}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void changeStatus(playing, "played")}
                          className="rounded-pill bg-foam px-4.5 py-2.5 font-sans text-[14px] font-medium text-tideline transition-colors hover:bg-foam/90 disabled:opacity-40"
                        >
                          Stop · playing something else
                        </button>
                        <GhostButton disabled={busy} onClick={() => void changeStatus(playing, "queued")}>
                          Back to queue
                        </GhostButton>
                      </div>
                    ) : null}
                  </>
                ) : (
                  <>
                    <p className="mt-3 font-sans text-[24px] text-foam/50">Nothing playing</p>
                    <p className="mt-1.5 font-sans text-[13px] text-foam/40">
                      Guests don&apos;t see a Now playing card until you play a request.
                    </p>
                  </>
                )}
              </div>

              {canRun ? (
                <button
                  type="button"
                  disabled={!next || busy}
                  onClick={() => next && void changeStatus(next, "playing")}
                  className="rounded-[20px] bg-coral px-6 py-6 text-left text-tideline transition-colors hover:bg-coral-deep disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <span className="block font-sans text-[12px] font-semibold uppercase tracking-[0.28em] opacity-80">
                    {playing ? "Play next" : "Start with"}
                  </span>
                  <span className="mt-1.5 block font-sans text-[26px] font-semibold leading-tight sm:text-[30px]">
                    {next ? next.title : "Queue is empty"}
                  </span>
                  {next?.artist ? (
                    <span className="mt-0.5 block font-sans text-[16px] opacity-80">{next.artist}</span>
                  ) : null}
                </button>
              ) : null}

              {done.length ? (
                <div className="rounded-[20px] p-1">
                  <button
                    type="button"
                    onClick={() => setShowDone((v) => !v)}
                    aria-expanded={showDone}
                    className="font-sans text-[12px] font-semibold uppercase tracking-[0.28em] text-foam/50 hover:text-foam"
                  >
                    Played &amp; removed · {done.length} {showDone ? "▴" : "▾"}
                  </button>
                  {showDone ? (
                    <ul className="mt-3 flex flex-col divide-y divide-foam/10">
                      {done.map((song) => (
                        <li key={song.id} className="flex items-center gap-3 py-2.5">
                          <div className="min-w-0 flex-1">
                            <p className="truncate font-sans text-[15px] text-foam/80">
                              {song.title}
                              {song.status === "removed" ? (
                                <span className="text-foam/40"> · removed</span>
                              ) : null}
                            </p>
                            {song.artist ? (
                              <p className="truncate font-sans text-[13px] text-foam/50">{song.artist}</p>
                            ) : null}
                          </div>
                          {canRun ? (
                            <GhostButton
                              small
                              disabled={busy}
                              onClick={() =>
                                void changeStatus(song, "queued")
                              }
                            >
                              Back to queue
                            </GhostButton>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
            </section>

            {/* ── Right: the live queue, most votes first ────────────────── */}
            <section>
              <div className="flex items-baseline justify-between">
                <Eyebrow>Up next · {upNext.length}</Eyebrow>
                <span className="font-sans text-[12px] text-foam/40">Most votes play first</span>
              </div>
              {upNext.length === 0 ? (
                <p className="mt-4 rounded-[16px] border border-dashed border-foam/20 px-5 py-8 text-center font-sans text-[16px] text-foam/50">
                  No songs queued for {event?.name ?? "this event"}.
                </p>
              ) : (
                <ol className="mt-3 flex flex-col gap-2.5">
                  <AnimatePresence initial={false} mode="popLayout">
                    {upNext.map((song, i) => {
                      const notes = notesBySong.get(song.id) ?? [];
                      return (
                        <motion.li
                          key={song.id}
                          layout="position"
                          initial={{ opacity: 0, y: -6 }}
                          animate={{ opacity: 1, y: 0 }}
                          exit={{ opacity: 0 }}
                          transition={rowTransition}
                        >
                          <SwipeRow
                            enabled={canRun && !busy}
                            reduceMotion={Boolean(reduceMotion)}
                            onPlay={() => void changeStatus(song, "playing")}
                            onRemove={() => void removeWithUndo(song)}
                            className={`flex items-center gap-4 rounded-[16px] px-4 py-3.5 ring-1 sm:px-5 ${
                              i === 0
                                ? "bg-foam/[0.09] ring-coral/50"
                                : "bg-foam/[0.04] ring-foam/10"
                            }`}
                          >
                          <span className="w-7 flex-none text-center font-sans text-[18px] font-semibold tabular-nums text-foam/40">
                            {i + 1}
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="font-sans text-[19px] font-medium leading-snug sm:text-[21px]">
                              {song.title}
                            </p>
                            {song.artist ? (
                              <p className="font-sans text-[15px] text-foam/60">{song.artist}</p>
                            ) : null}
                            {notes.map((note, n) => (
                              <p key={n} className="mt-1 font-sans text-[13.5px] italic text-shallows">
                                “{note}”
                              </p>
                            ))}
                          </div>
                          <div className="flex-none text-right">
                            <p className="font-sans text-[26px] font-semibold leading-none tabular-nums text-warmgold">
                              {song.votes}
                            </p>
                            <p className="mt-1 font-sans text-[11px] uppercase tracking-[0.16em] text-foam/40">
                              {song.votes === 1 ? "vote" : "votes"}
                            </p>
                          </div>
                          {canRun ? (
                            <div className="flex flex-none flex-col gap-1.5 sm:flex-row">
                              <GhostButton small disabled={busy} onClick={() => void changeStatus(song, "playing")}>
                                Play
                              </GhostButton>
                              <GhostButton small disabled={busy} onClick={() => void removeWithUndo(song)}>
                                Remove
                              </GhostButton>
                            </div>
                          ) : null}
                          </SwipeRow>
                        </motion.li>
                      );
                    })}
                  </AnimatePresence>
                </ol>
              )}
              {canRun && upNext.length ? (
                <p className="mt-3 font-sans text-[12px] text-foam/35">
                  Swipe a song right to play it, left to remove it.
                </p>
              ) : null}
            </section>
          </div>
        )}
      </div>

      {/* Undo for a remove — mis-swipes happen mid-set. */}
      <AnimatePresence>
        {undo ? (
          <motion.div
            key={undo.id}
            role="status"
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 16 }}
            transition={reduceMotion ? NO_MOTION : { duration: 0.2 }}
            className="fixed inset-x-4 bottom-5 z-20 mx-auto flex max-w-[420px] items-center justify-between gap-4 rounded-pill bg-foam py-2.5 pl-5 pr-2.5 text-tideline shadow-lg"
          >
            <span className="min-w-0 truncate font-sans text-[14px]">
              Removed · <span className="font-medium">{undo.title}</span>
            </span>
            <button
              type="button"
              onClick={undoRemove}
              className="flex-none rounded-pill bg-tideline px-4 py-1.5 font-sans text-[13.5px] font-medium text-foam"
            >
              Undo
            </button>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </main>
  );
}

/** How far (fraction of the row's width) a drag must travel to count… */
const SWIPE_FRACTION = 0.35;
/** …or how fast a flick (px/s) has to be. */
const SWIPE_VELOCITY = 650;

/**
 * A queue row that can be swiped: right to play, left to remove. Behind the
 * row, the action it would take is revealed as you drag — coral "Play" from
 * the left, muted red "Remove" from the right. Short of the threshold, it
 * springs back. The Play / Remove buttons stay for mouse and keyboard users.
 *
 * The drag lives on this inner element and the reorder (`layout`) animation
 * on the parent <li>, so a swipe and a reorder never fight over one
 * transform. `touch-action: pan-y` plus `dragDirectionLock` keep vertical
 * scrolling of the list working on a touchscreen.
 */
function SwipeRow({
  enabled,
  reduceMotion,
  onPlay,
  onRemove,
  className,
  children,
}: {
  enabled: boolean;
  reduceMotion: boolean;
  onPlay: () => void;
  onRemove: () => void;
  className: string;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const x = useMotionValue(0);
  const playOpacity = useTransform(x, [0, 60], [0, 1]);
  const removeOpacity = useTransform(x, [-60, 0], [1, 0]);

  function onDragEnd(_: unknown, info: PanInfo) {
    const width = ref.current?.offsetWidth ?? 400;
    const far = Math.abs(info.offset.x) > width * SWIPE_FRACTION;
    const fast = Math.abs(info.velocity.x) > SWIPE_VELOCITY;
    const direction = Math.sign(info.offset.x || info.velocity.x);

    if (!(far || fast) || direction === 0) {
      void animate(
        x,
        0,
        reduceMotion ? { duration: 0 } : { type: "spring", stiffness: 500, damping: 40 }
      );
      return;
    }

    const act = direction > 0 ? onPlay : onRemove;
    if (reduceMotion) {
      x.set(0);
      act();
      return;
    }
    // Slide it the rest of the way off, then act. The row's exit fade and the
    // list's reorder take it from there; if the server refuses, the row is
    // still in the list, so it slides back.
    void animate(x, direction * width, { duration: 0.18, ease: "easeOut" }).then(() => {
      act();
      void animate(x, 0, { duration: 0.25 });
    });
  }

  return (
    <div className="relative">
      <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-[16px]" aria-hidden>
        <motion.div
          style={{ opacity: playOpacity }}
          className="absolute inset-0 flex items-center bg-coral pl-6 font-sans text-[15px] font-semibold uppercase tracking-[0.2em] text-tideline"
        >
          ▶ Play
        </motion.div>
        <motion.div
          style={{ opacity: removeOpacity }}
          className="absolute inset-0 flex items-center justify-end bg-[#8a3b33] pr-6 font-sans text-[15px] font-semibold uppercase tracking-[0.2em] text-foam"
        >
          Remove ✕
        </motion.div>
      </div>
      <motion.div
        ref={ref}
        drag={enabled ? "x" : false}
        dragDirectionLock
        dragConstraints={{ left: 0, right: 0 }}
        dragElastic={0.9}
        dragMomentum={false}
        onDragEnd={onDragEnd}
        style={{ x, touchAction: "pan-y" }}
        className="relative cursor-grab rounded-[16px] bg-tideline active:cursor-grabbing"
      >
        <div className={className}>{children}</div>
      </motion.div>
    </div>
  );
}

function votesLabel(n: number) {
  return `${n} ${n === 1 ? "vote" : "votes"}`;
}

function askedLabel(n: number) {
  // Counts requests, not people: a guest can ask for the same song again.
  return n === 1 ? "asked once" : `asked ${n} times`;
}

function Eyebrow({ children }: { children: React.ReactNode }) {
  return (
    <p className="font-sans text-[12px] font-semibold uppercase tracking-[0.28em] text-foam/50">
      {children}
    </p>
  );
}

function ErrorLine({ children }: { children: React.ReactNode }) {
  return (
    <p className="rounded-[12px] bg-coral/15 px-4 py-2.5 font-sans text-[14px] text-coral">{children}</p>
  );
}

function GhostButton({
  children,
  onClick,
  disabled,
  small = false,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled: boolean;
  small?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`rounded-pill font-sans font-medium text-foam/85 ring-1 ring-foam/25 transition-colors hover:bg-foam/10 hover:text-foam disabled:opacity-40 ${
        small ? "px-3.5 py-1.5 text-[13px]" : "px-4.5 py-2.5 text-[14px]"
      }`}
    >
      {children}
    </button>
  );
}
