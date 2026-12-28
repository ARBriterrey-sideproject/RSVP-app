"use client";

/**
 * The projector slideshow. Plays only photos the couple have starred in the
 * Gallery panel (decision D1) — a projector in front of family is the wrong
 * place to learn what an open upload link attracts.
 *
 * It listens live: a photo starred mid-evening is shown next, ahead of the
 * rotation, then joins it. Unstarring or hiding a photo takes it out at once.
 * Uses the 2048 px display copies, which are sharp on a 1080p projector and
 * small enough to load quickly over venue Wi-Fi; the next photo is preloaded
 * so the change is instant.
 *
 * Keys: → / ← move, space pauses, F toggles full screen.
 */

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { COUPLE } from "@/content/wedding";
import { ROLE_COPY } from "@/lib/auth/roles";
import { subscribeGallery, type GalleryPhoto } from "@/lib/firebase/gallery";
import { useStaffAuth } from "./StaffAuthProvider";

const SLIDE_MS = 8_000;

function order(photos: GalleryPhoto[]): GalleryPhoto[] {
  const time = (p: GalleryPhoto) =>
    (p.capturedAt ?? p.uploadedAt)?.getTime() ?? 0;
  return [...photos].sort((a, b) => time(a) - time(b));
}

/**
 * DashboardGate has already settled that this is a staff account; this decides
 * whether its role may run the slideshow. Every rank does today, photographer
 * included; the check is here so a role ranked below photographer (a DJ, say)
 * gets a plain screen rather than the rules' raw "Missing or insufficient
 * permissions." under live controls. The rules remain the boundary.
 */
export function GallerySlideshow() {
  const { state, allows } = useStaffAuth();
  if (state.status === "ready" && !allows("runSlideshow")) {
    return <NotForRole roleLabel={ROLE_COPY[state.role].label} />;
  }
  return <Slideshow />;
}

function NotForRole({ roleLabel }: { roleLabel: string }) {
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-[420px] flex-col justify-center px-6 py-12">
      <h1 className="font-display text-[38px] leading-[1.1] text-deeptide">
        Not part of your role
      </h1>
      <p className="mt-4 font-sans text-[15px] leading-relaxed text-driftwood-soft">
        The slideshow plays the photos the couple have starred for the
        projector. It isn&apos;t open to the {roleLabel.toLowerCase()} account.
      </p>
      <Link
        href="/dashboard"
        className="mt-6 rounded-pill bg-deeptide px-5 py-3 text-center font-sans text-[15px] font-medium text-foam"
      >
        Back to the dashboard
      </Link>
    </main>
  );
}

function Slideshow() {
  const [photos, setPhotos] = useState<GalleryPhoto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [idle, setIdle] = useState(false);

  const seen = useRef<Set<string> | null>(null);
  /** Photos starred since the slideshow started: shown before the rotation resumes. */
  const [upNext, setUpNext] = useState<string[]>([]);

  useEffect(
    () =>
      subscribeGallery(
        { kind: "slideshow" },
        (next) => {
          const ids = next.map((p) => p.id);
          if (seen.current === null) {
            // First snapshot is the existing set, not "new".
            seen.current = new Set(ids);
          } else {
            const fresh = ids.filter((id) => !seen.current!.has(id));
            for (const id of fresh) seen.current.add(id);
            if (fresh.length) setUpNext((queue) => [...queue, ...fresh]);
          }
          setPhotos(order(next));
        },
        (cause) => {
          // The rules' own wording ("Missing or insufficient permissions.")
          // means nothing on a projector; keep it for the console.
          console.error("Slideshow subscription failed:", cause);
          setError("Couldn't load the slideshow. Check the connection, then reload this page.");
        }
      ),
    []
  );

  const list = useMemo(() => photos ?? [], [photos]);
  const index = Math.max(0, list.findIndex((p) => p.id === currentId));
  const current = list.length ? list[index] : null;

  const advance = useCallback(
    (step: 1 | -1) => {
      if (!list.length) return;
      if (step === 1) {
        const queued = upNext.findIndex((id) => list.some((p) => p.id === id));
        if (queued !== -1) {
          setCurrentId(upNext[queued]);
          setUpNext(upNext.slice(queued + 1));
          return;
        }
        if (upNext.length) setUpNext([]);
      }
      setCurrentId(list[(index + step + list.length) % list.length].id);
    },
    [list, index, upNext]
  );

  useEffect(() => {
    if (paused || list.length < 2) return;
    const timer = window.setTimeout(() => advance(1), SLIDE_MS);
    return () => window.clearTimeout(timer);
  }, [advance, paused, list.length, currentId]);

  // Preload what comes next.
  const next =
    list.find((p) => p.id === upNext[0]) ??
    list[(index + 1) % Math.max(1, list.length)];
  useEffect(() => {
    if (!next?.displayUrl) return;
    const img = new Image();
    img.src = next.displayUrl;
  }, [next?.displayUrl]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "ArrowRight") advance(1);
      if (event.key === "ArrowLeft") advance(-1);
      if (event.key === " ") {
        event.preventDefault();
        setPaused((p) => !p);
      }
      if (event.key === "f" || event.key === "F") {
        if (document.fullscreenElement) void document.exitFullscreen();
        else void document.documentElement.requestFullscreen();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [advance]);

  // Hide the cursor and controls when nobody is touching the laptop.
  useEffect(() => {
    let timer = window.setTimeout(() => setIdle(true), 3_000);
    const wake = () => {
      setIdle(false);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setIdle(true), 3_000);
    };
    window.addEventListener("mousemove", wake);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("mousemove", wake);
    };
  }, []);

  return (
    <main
      className={`fixed inset-0 flex items-center justify-center bg-tideline ${
        idle ? "cursor-none" : ""
      }`}
    >
      {current?.displayUrl ? (
        // eslint-disable-next-line @next/next/no-img-element -- token URLs from Storage
        <img
          key={current.id}
          src={current.displayUrl}
          alt=""
          className="animate-fade-in max-h-full max-w-full object-contain"
        />
      ) : (
        <div className="max-w-md px-8 text-center">
          <p className="font-display text-5xl text-foam">
            {COUPLE.partnerA} &amp; {COUPLE.partnerB}
          </p>
          <p className="mt-4 font-sans text-[15px] leading-relaxed text-foam/70">
            {error ??
              (photos === null
                ? "Loading…"
                : "Star photos in the dashboard's Gallery panel and they appear here.")}
          </p>
        </div>
      )}

      {list.length ? (
      <div
        className={`absolute inset-x-0 bottom-0 flex items-center justify-between px-6 py-4 font-sans text-[13px] text-foam/70 transition-opacity ${
          idle ? "opacity-0" : "opacity-100"
        }`}
      >
        <span>
          {list.length ? `${index + 1} / ${list.length}` : ""}
          {paused ? " · paused" : ""}
        </span>
        <span className="flex gap-4">
          <button type="button" onClick={() => advance(-1)}>
            ← Previous
          </button>
          <button type="button" onClick={() => setPaused((p) => !p)}>
            {paused ? "Play" : "Pause"}
          </button>
          <button type="button" onClick={() => advance(1)}>
            Next →
          </button>
          <button
            type="button"
            onClick={() =>
              document.fullscreenElement
                ? void document.exitFullscreen()
                : void document.documentElement.requestFullscreen()
            }
          >
            Full screen
          </button>
        </span>
      </div>
      ) : null}
    </main>
  );
}
