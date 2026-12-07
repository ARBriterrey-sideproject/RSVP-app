"use client";

/**
 * The "add a song" half of the song queue (SongQueue.tsx).
 *
 * A guest searches the iTunes catalogue (the keyless Search API, via
 * `searchTracks`, called from the phone itself) and taps a match, or falls
 * back to sending what they typed. A match only adds metadata (title, artist,
 * album, artwork) so the queue can tell two requests are the same recording;
 * nothing is ever played. Everything that matters — sign-in, the cutoff, the
 * 10-song cap, which queue entry a song merges into — is decided inside the
 * `submitSongRequest` callable.
 */

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { searchTracks, type TrackHit } from "@/lib/music/itunes";
import {
  songRequestErrorKey,
  submitSongRequest,
} from "@/lib/firebase/songRequests";
import type { EventId } from "@/content/schema";

const MAX_RESULTS = 8;
const DEBOUNCE_MS = 350;

type SearchStatus = "idle" | "searching" | "done" | "failed";
type Choice = { kind: "track"; hit: TrackHit } | { kind: "typed" } | null;
type Outcome = "sent" | "merged" | "already" | null;

const INPUT_CLASS =
  "w-full rounded-card bg-card px-3.5 py-2.5 font-sans text-[14px] text-driftwood outline-none placeholder:text-driftwood-faint focus-visible:ring-2 focus-visible:ring-deeptide/40";

export function Artwork({ url, size }: { url: string; size: number }) {
  const box = { width: size, height: size };
  if (!url) {
    return (
      <span
        aria-hidden="true"
        style={box}
        className="flex-none rounded-[10px] bg-driftwood/10"
      />
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element -- remote mzstatic hot-link; no next/image domain config, and 48px thumbnails gain nothing from optimisation
    <img
      src={url}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      style={box}
      className="flex-none rounded-[10px] bg-driftwood/10 object-cover"
    />
  );
}

export function SongSearchForm({ eventId }: { eventId: EventId }) {
  const t = useTranslations("today");

  const [query, setQuery] = useState("");
  const [results, setResults] = useState<TrackHit[]>([]);
  const [status, setStatus] = useState<SearchStatus>("idle");
  const [choice, setChoice] = useState<Choice>(null);
  const [artist, setArtist] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome>(null);

  const trimmed = query.trim();
  const searchable = choice === null && outcome === null;

  // Debounced search. Every state write happens inside the timer / promise
  // callbacks, never synchronously in the effect body; `onQueryChange` sets
  // the immediate "searching" state so the list doesn't look stale.
  useEffect(() => {
    if (!searchable || trimmed.length < 2) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setStatus("searching");
      searchTracks(trimmed, controller.signal)
        .then((hits) => {
          if (controller.signal.aborted) return;
          setResults(hits.slice(0, MAX_RESULTS));
          setStatus("done");
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setResults([]);
          setStatus("failed");
        });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [searchable, trimmed]);

  function onQueryChange(value: string) {
    setQuery(value);
    setError(null);
    if (value.trim().length < 2) {
      setResults([]);
      setStatus("idle");
    } else {
      setStatus("searching");
    }
  }

  function reset() {
    setQuery("");
    setResults([]);
    setStatus("idle");
    setChoice(null);
    setArtist("");
    setNote("");
    setError(null);
    setOutcome(null);
  }

  const submitRef = useRef(false);
  async function handleSubmit() {
    if (busy || submitRef.current) return;
    const hit = choice?.kind === "track" ? choice.hit : null;
    const title = hit ? hit.title : trimmed;
    if (!title) return;
    submitRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await submitSongRequest(eventId, {
        title,
        artist: hit ? hit.artist : artist.trim() || undefined,
        note: note.trim() || undefined,
        trackId: hit?.trackId,
        album: hit?.album || undefined,
        artworkUrl: hit?.artworkUrl || undefined,
      });
      setOutcome(
        result.alreadyRequested ? "already" : result.merged ? "merged" : "sent",
      );
    } catch (cause) {
      const key = songRequestErrorKey(cause);
      // "Already played" and "queue switched off" share failed-precondition
      // with "closed"; the server's own sentence is the more accurate one.
      setError(
        key === "closed" && cause instanceof Error && cause.message
          ? cause.message
          : t(`songRequests.error.${key}`),
      );
    } finally {
      submitRef.current = false;
      setBusy(false);
    }
  }

  const showingArt =
    (choice?.kind === "track" && Boolean(choice.hit.artworkUrl)) ||
    (choice === null && results.some((r) => r.artworkUrl));

  return (
    <div className="flex flex-col gap-2.5">
      {outcome ? (
        <>
          <p
            role="status"
            className={`font-sans text-[13px] ${
              outcome !== "already" ? "text-palm" : "text-driftwood-soft"
            }`}
          >
            {outcome === "sent"
              ? t("songRequests.sent")
              : outcome === "merged"
                ? t("songRequests.merged")
                : t("songRequests.alreadyRequested")}
          </p>
          <button
            type="button"
            onClick={reset}
            className="self-start rounded-pill border border-deeptide/40 px-4 py-2 font-sans text-[12.5px] font-medium text-deeptide"
          >
            {t("songRequests.another")}
          </button>
        </>
      ) : (
        <>
          {choice === null ? (
            <>
              <input
                type="search"
                value={query}
                onChange={(e) => onQueryChange(e.target.value)}
                aria-label={t("songRequests.searchLabel")}
                placeholder={t("songRequests.searchLabel")}
                autoComplete="off"
                className={INPUT_CLASS}
              />

              {trimmed.length >= 2 ? (
                <>
                  {status === "searching" && results.length === 0 ? (
                    <p
                      role="status"
                      className="font-sans text-[12.5px] text-driftwood-faint"
                    >
                      {t("songRequests.searching")}
                    </p>
                  ) : null}
                  {status === "failed" ? (
                    <p
                      role="status"
                      className="font-sans text-[12.5px] text-driftwood-soft"
                    >
                      {t("songRequests.searchFailed")}
                    </p>
                  ) : null}
                  {status === "done" && results.length === 0 ? (
                    <p
                      role="status"
                      className="font-sans text-[12.5px] text-driftwood-soft"
                    >
                      {t("songRequests.noResults")}
                    </p>
                  ) : null}

                  {results.length > 0 ? (
                    <ul className="flex flex-col">
                      {results.map((hit) => (
                        <li
                          key={hit.trackId}
                          className="border-b border-driftwood/[0.07] last:border-b-0"
                        >
                          <button
                            type="button"
                            onClick={() => setChoice({ kind: "track", hit })}
                            className="flex w-full items-center gap-3 py-2 text-left"
                          >
                            <Artwork url={hit.artworkUrl} size={48} />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate font-sans text-[14px] leading-[1.3] text-driftwood">
                                {hit.title}
                              </span>
                              <span className="mt-0.5 block truncate font-sans text-[12px] text-driftwood-soft">
                                {hit.album
                                  ? `${hit.artist} · ${hit.album}`
                                  : hit.artist}
                              </span>
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}

                  <button
                    type="button"
                    onClick={() => setChoice({ kind: "typed" })}
                    className="self-start text-left font-sans text-[12.5px] font-medium text-coral-ink"
                  >
                    {t("songRequests.asTyped", { query: trimmed })}
                  </button>
                </>
              ) : null}
            </>
          ) : choice.kind === "track" ? (
            <div className="flex items-center gap-3.5 rounded-card bg-card p-3">
              <Artwork url={choice.hit.artworkUrl} size={72} />
              <div className="min-w-0 flex-1">
                <p className="font-sans text-[14.5px] font-medium leading-[1.3] text-driftwood">
                  {choice.hit.title}
                </p>
                <p className="mt-0.5 font-sans text-[12.5px] text-driftwood-soft">
                  {choice.hit.album
                    ? `${choice.hit.artist} · ${choice.hit.album}`
                    : choice.hit.artist}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setChoice(null)}
                className="flex-none font-sans text-[11.5px] font-medium text-coral-ink"
              >
                {t("songRequests.change")}
              </button>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-3 rounded-card bg-card px-3.5 py-3">
                <p className="min-w-0 flex-1 break-words font-sans text-[14px] text-driftwood">
                  {trimmed}
                </p>
                <button
                  type="button"
                  onClick={() => setChoice(null)}
                  className="flex-none font-sans text-[11.5px] font-medium text-coral-ink"
                >
                  {t("songRequests.change")}
                </button>
              </div>
              <input
                value={artist}
                onChange={(e) => setArtist(e.target.value)}
                aria-label={t("songRequests.artistLabel")}
                placeholder={t("songRequests.artistLabel")}
                className={INPUT_CLASS}
              />
            </>
          )}

          {choice !== null ? (
            <>
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                aria-label={t("songRequests.noteLabel")}
                placeholder={t("songRequests.noteLabel")}
                className={INPUT_CLASS}
              />
              {error ? (
                <p
                  role="alert"
                  className="font-sans text-[12.5px] text-coral-ink"
                >
                  {error}
                </p>
              ) : null}
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleSubmit()}
                className="self-start rounded-pill bg-coral px-5 py-2.5 font-sans text-[13.5px] font-medium text-foam disabled:opacity-40"
              >
                {busy ? t("songRequests.submitting") : t("songRequests.submit")}
              </button>
            </>
          ) : null}

          {showingArt ? (
            <p className="font-sans text-[10.5px] text-driftwood-faint">
              {t("songRequests.artworkCredit")}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
