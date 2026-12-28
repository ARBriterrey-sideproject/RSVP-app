"use client";

/**
 * Reviewing the official photographers' shots before any reach the gallery —
 * spec §4.6.7, docs/face-search/Camera_Relay.md. For the venue laptop or a
 * tablet. Open to the `photographer` role (whoever sits at the laptop) and
 * everyone above it; the settings at the bottom are the couple's.
 *
 * Modelled on Google Photos bursts: one row per burst, its keepers ticked
 * (the culling's best frame, plus any sharp, visibly different alternates).
 * Approving sends only the ticked frames to the gallery; the unticked ones
 * are not rejected — they stay "Not picked", reviewable and approvable later.
 * Nothing is thrown away unless it is explicitly binned, and the Bin can be
 * restored from. Every decision has an Undo (the toast, or U), and a decided
 * burst can be reopened from the Approved view.
 *
 * Frames the venue laptop scored as likely rejects never leave it: they show
 * here as a placeholder in their burst ("Culled — on the laptop"). Rescue asks
 * the laptop for that frame's preview; once it arrives it is reviewed like
 * any other.
 *
 * The culling ranks sharpness and exposure only. It cannot see closed eyes or
 * whether the eyes, not the background, are in focus, and the 1600 px preview
 * isn't enough to judge fine eye focus either. That is the reviewer's job.
 *
 * Keys: ↑/↓ (or ←/→) move between bursts, A approves the ticked frames,
 * B bins (the burst, or the ticked frames outside the queue), U undoes the
 * last decision, Esc closes the zoom.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { COUPLE } from "@/content/wedding";
import {
  decideOfficialShots,
  fetchReviewCounts,
  inverseOf,
  isKeeper,
  RELAY_DEFAULTS,
  subscribeBursts,
  subscribePhotographers,
  subscribeRelaySettings,
  subscribeView,
  updateOfficialPhotographer,
  updateRelaySettings,
  type DecideLists,
  type DecideResult,
  type OfficialPhotographer,
  type OfficialShot,
  type RelaySettings,
  type ReviewCounts,
  type ReviewView,
  type ShotStatus,
} from "@/lib/firebase/officialShots";
import { useStaffAuth } from "./StaffAuthProvider";

/** Bursts per page. "Approve suggested on this page" acts on these. */
const PAGE_GROUPS = 20;
const COUNTS_REFRESH_MS = 30_000;
const IST_OFFSET_MS = 330 * 60 * 1000;
/** How many decisions U can walk back. */
const UNDO_DEPTH = 20;

const VIEWS: { id: ReviewView; label: string; count: keyof ReviewCounts }[] = [
  { id: "review", label: "To review", count: "waiting" },
  { id: "notPicked", label: "Not picked", count: "notPicked" },
  { id: "culled", label: "Culled on the laptop", count: "culled" },
  { id: "approved", label: "Approved", count: "approved" },
  { id: "bin", label: "Bin", count: "binned" },
];

/** The frames each view acts on; a burst's other frames are shown for context. */
const ACTIONABLE: Record<ReviewView, readonly ShotStatus[]> = {
  review: ["proxy"],
  notPicked: ["kept_in_burst"],
  culled: ["culled"],
  approved: ["approved", "uploaded"],
  bin: ["binned"],
};

const STATUS_BADGE: Record<ShotStatus, string> = {
  proxy: "To review",
  culled: "Culled",
  kept_in_burst: "Not picked",
  approved: "Approved",
  uploaded: "In gallery",
  binned: "Binned",
};

interface Burst {
  id: string;
  photographer: string;
  startsAt: Date | null;
  /** Every frame of the burst we know of, in shooting order. */
  frames: OfficialShot[];
  /** The frames this view acts on. */
  actionable: OfficialShot[];
  flagged: boolean;
  /** What the ticks start as. */
  suggested: Set<string>;
}

interface UndoEntry {
  label: string;
  inverse: DecideLists;
}

/** India-time calendar day and HH:MM, for the filters. */
function istParts(date: Date): { day: string; hm: string } {
  const iso = new Date(date.getTime() + IST_OFFSET_MS).toISOString();
  return { day: iso.slice(0, 10), hm: iso.slice(11, 16) };
}

function byShootingOrder(a: OfficialShot, b: OfficialShot): number {
  return (a.takenAt?.getTime() ?? 0) - (b.takenAt?.getTime() ?? 0) || a.sha1.localeCompare(b.sha1);
}

/** Bursts in the order the view's query listed them (oldest, or newest decision, first). */
function burstsOf(
  view: ReviewView,
  listing: OfficialShot[],
  full: Map<string, OfficialShot[]>
): Burst[] {
  const order: string[] = [];
  const listed = new Map<string, OfficialShot[]>();
  for (const shot of listing) {
    if (!listed.has(shot.groupId)) {
      listed.set(shot.groupId, []);
      order.push(shot.groupId);
    }
    listed.get(shot.groupId)!.push(shot);
  }
  return order.map((id) => {
    // The burst subscription is fresher than the listing for frames in both.
    const known = new Map((listed.get(id) ?? []).map((s) => [s.sha1, s]));
    for (const shot of full.get(id) ?? []) known.set(shot.sha1, shot);
    const frames = [...known.values()].sort(byShootingOrder);
    const actionable = frames.filter((s) => ACTIONABLE[view].includes(s.status));
    let suggested = new Set<string>();
    if (view === "review") {
      suggested = new Set(actionable.filter((s) => isKeeper(s)).map((s) => s.sha1));
      if (suggested.size === 0) {
        // The burst's keeper was decided earlier (a rescue or reopen brought
        // these back): start on the best-scoring frame that isn't flagged.
        const top = [...actionable]
          .filter((s) => s.suggested !== "reject")
          .sort((a, b) => b.cullScore - a.cullScore)[0];
        if (top) suggested.add(top.sha1);
      }
    }
    return {
      id,
      photographer: frames[0]?.photographer ?? "",
      startsAt: frames[0]?.takenAt ?? null,
      frames,
      actionable,
      flagged: actionable.some((s) => s.suggested === "reject"),
      suggested,
    };
  });
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((x) => b.has(x));
}

function summary(result: DecideResult): string {
  const parts = [
    result.approved && `${result.approved} approved`,
    result.kept && `${result.kept} set aside as not picked`,
    result.binned && `${result.binned} binned`,
    result.restored && `${result.restored} restored`,
    result.reopened && `${result.reopened} back in review`,
    result.rescued && `${result.rescued} preview${result.rescued === 1 ? "" : "s"} requested from the laptop`,
  ].filter(Boolean);
  const text = parts.length ? parts.join(", ") : "Nothing changed";
  return `${text}${result.skipped ? ` (${result.skipped} already moved elsewhere, or still processing)` : ""}.`;
}

export function PhotographerReview() {
  const { state } = useStaffAuth();
  if (state.status === "ready" && state.role === "photographer" && !state.hasCamera) {
    return (
      <main className="mx-auto max-w-lg px-6 py-16 text-driftwood">
        <h1 className="font-display text-3xl text-deeptide">Ask the organisers to add your camera.</h1>
        <a className="mt-4 inline-flex min-h-11 items-center underline" href="/dashboard/camera">Connect your camera</a>
      </main>
    );
  }
  return <ReviewScreen />;
}

function ReviewScreen() {
  const { state, allows } = useStaffAuth();
  const canReview = state.status === "ready" && allows("reviewOfficialShots");
  const canSettings = state.status === "ready" && allows("manageRelaySettings");

  const [view, setView] = useState<ReviewView>("review");
  const [listing, setListing] = useState<OfficialShot[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [full, setFull] = useState<Map<string, OfficialShot[]>>(new Map());
  const [loadError, setLoadError] = useState<string | null>(null);
  const [counts, setCounts] = useState<ReviewCounts | null>(null);

  const [photographer, setPhotographer] = useState("all");
  const [day, setDay] = useState("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [flaggedOnly, setFlaggedOnly] = useState(false);
  const [autoOnly, setAutoOnly] = useState(false);

  /** Reviewer's ticks per burst; absent means "as suggested". */
  const [ticks, setTicks] = useState<Map<string, Set<string>>>(new Map());
  const [focus, setFocus] = useState(0);
  const [zoom, setZoom] = useState<OfficialShot | null>(null);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [undo, setUndo] = useState<UndoEntry[]>([]);
  const rows = useRef(new Map<string, HTMLLIElement>());

  function switchView(next: ReviewView) {
    setView(next);
    setListing(null);
    setTicks(new Map());
    setFocus(0);
    setAutoOnly(false);
    setFlaggedOnly(false);
  }

  useEffect(() => {
    if (!canReview) return;
    return subscribeView(
      view,
      (next, more) => {
        setListing(next);
        setTruncated(more);
      },
      (error) => setLoadError(error.message || "Couldn't load the shots.")
    );
  }, [canReview, view]);

  const refreshCounts = useCallback(() => {
    fetchReviewCounts().then(setCounts, () => {});
  }, []);

  useEffect(() => {
    if (!canReview) return;
    refreshCounts();
    const timer = window.setInterval(refreshCounts, COUNTS_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [canReview, refreshCounts]);

  const allBursts = useMemo(() => burstsOf(view, listing ?? [], full), [view, listing, full]);

  const photographers = useMemo(
    () => [...new Set((listing ?? []).map((s) => s.photographer))].sort(),
    [listing]
  );
  const days = useMemo(
    () =>
      [...new Set((listing ?? []).flatMap((s) => (s.takenAt ? [istParts(s.takenAt).day] : [])))].sort(),
    [listing]
  );

  const filtered = useMemo(
    () =>
      allBursts.filter((burst) => {
        if (burst.actionable.length === 0) return false;
        if (photographer !== "all" && burst.photographer !== photographer) return false;
        if (flaggedOnly && !burst.flagged) return false;
        if (autoOnly && !burst.actionable.some((s) => s.decidedBy === "auto")) return false;
        if (day !== "all" || from || to) {
          if (!burst.startsAt) return false;
          const parts = istParts(burst.startsAt);
          if (day !== "all" && parts.day !== day) return false;
          if (from && parts.hm < from) return false;
          if (to && parts.hm > to) return false;
        }
        return true;
      }),
    [allBursts, photographer, flaggedOnly, autoOnly, day, from, to]
  );

  const page = filtered.slice(0, PAGE_GROUPS);
  const pageKey = page.map((b) => b.id).join(",");
  const focusIndex = Math.min(focus, Math.max(0, page.length - 1));
  const focused = page[focusIndex] ?? null;

  // Every frame of the bursts on screen, whatever their state: culled
  // placeholders and frames already decided sit beside the ones to decide.
  useEffect(() => {
    if (!canReview) return;
    const ids = pageKey ? pageKey.split(",") : [];
    return subscribeBursts(
      ids,
      (shots) => {
        const next = new Map<string, OfficialShot[]>();
        for (const shot of shots) {
          const list = next.get(shot.groupId) ?? [];
          list.push(shot);
          next.set(shot.groupId, list);
        }
        setFull(next);
      },
      (error) => setLoadError(error.message || "Couldn't load the bursts.")
    );
  }, [canReview, pageKey]);

  const ticksOf = useCallback(
    (burst: Burst) => {
      const set = ticks.get(burst.id) ?? burst.suggested;
      // Only frames this view can act on count as ticked.
      return new Set(burst.actionable.filter((s) => set.has(s.sha1)).map((s) => s.sha1));
    },
    [ticks]
  );

  function toggle(burst: Burst, sha1: string) {
    setTicks((prev) => {
      const next = new Map(prev);
      const set = new Set(next.get(burst.id) ?? burst.suggested);
      if (set.has(sha1)) set.delete(sha1);
      else set.add(sha1);
      next.set(burst.id, set);
      return next;
    });
  }

  const run = useCallback(
    async (targets: Burst[], lists: DecideLists, label: string, undoable = true) => {
      const live = targets.filter((burst) => !busy.has(burst.id));
      if (targets.length && !live.length) return;
      if (!Object.values(lists).some((ids) => ids && ids.length)) return;
      setBusy((prev) => new Set([...prev, ...live.map((b) => b.id)]));
      setMessage(null);
      try {
        const result = await decideOfficialShots(lists);
        setMessage({ text: summary(result), error: false });
        const inverse = inverseOf(result.changed);
        if (undoable && Object.keys(inverse).length) {
          setUndo((prev) => [...prev.slice(-(UNDO_DEPTH - 1)), { label, inverse }]);
        }
        setTicks((prev) => {
          const next = new Map(prev);
          for (const burst of live) next.delete(burst.id);
          return next;
        });
      } catch (error) {
        setMessage({
          text: error instanceof Error ? error.message : "Couldn't save that decision.",
          error: true,
        });
      } finally {
        setBusy((prev) => {
          const next = new Set(prev);
          for (const burst of live) next.delete(burst.id);
          return next;
        });
        refreshCounts();
      }
    },
    [busy, refreshCounts]
  );

  const undoLast = useCallback(async () => {
    const last = undo[undo.length - 1];
    if (!last) return;
    setUndo((prev) => prev.slice(0, -1));
    setMessage(null);
    try {
      const result = await decideOfficialShots(last.inverse);
      setMessage({ text: `Undone: ${last.label}. ${summary(result)}`, error: false });
    } catch (error) {
      setUndo((prev) => [...prev, last]);
      setMessage({
        text: error instanceof Error ? error.message : "Couldn't undo that.",
        error: true,
      });
    } finally {
      refreshCounts();
    }
  }, [undo, refreshCounts]);

  /** The burst's primary action in this view: what A does. */
  const approveBurst = useCallback(
    (burst: Burst) => {
      const ticked = ticksOf(burst);
      if (!ticked.size) return;
      if (view === "review") {
        const keep = burst.actionable.filter((s) => !ticked.has(s.sha1)).map((s) => s.sha1);
        void run([burst], { approve: [...ticked], keep }, `approve ${ticked.size} in a burst`);
      } else if (view === "notPicked") {
        void run([burst], { approve: [...ticked] }, `approve ${ticked.size}`);
      }
    },
    [ticksOf, view, run]
  );

  /** What B does: the whole burst in the queue, the ticked frames elsewhere. */
  const binBurst = useCallback(
    (burst: Burst) => {
      if (view === "review" || view === "culled") {
        const ids = burst.actionable.map((s) => s.sha1);
        void run([burst], { bin: ids }, `bin ${ids.length}`);
      } else if (view === "notPicked") {
        const ticked = [...ticksOf(burst)];
        if (ticked.length) void run([burst], { bin: ticked }, `bin ${ticked.length}`);
      }
    },
    [view, ticksOf, run]
  );

  function approvePage() {
    const frames = page.reduce((n, burst) => n + ticksOf(burst).size, 0);
    if (
      !window.confirm(
        `Approve ${frames} ticked frame${frames === 1 ? "" : "s"} across ${page.length} bursts? The rest of each burst is set aside as not picked, not thrown away.`
      )
    ) {
      return;
    }
    const approve: string[] = [];
    const keep: string[] = [];
    for (const burst of page) {
      const ticked = ticksOf(burst);
      if (!ticked.size) continue;
      for (const s of burst.actionable) (ticked.has(s.sha1) ? approve : keep).push(s.sha1);
    }
    void run(page, { approve, keep }, `approve a page (${approve.length})`);
  }

  // Keyboard review on a laptop.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (target && ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName)) return;
      if (event.altKey) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        void undoLast();
        return;
      }
      if (event.metaKey || event.ctrlKey) return;
      if (event.key === "Escape") {
        setZoom(null);
        return;
      }
      if (zoom) return;
      const key = event.key.toLowerCase();
      if (event.key === "ArrowDown" || event.key === "ArrowRight") {
        event.preventDefault();
        setFocus(Math.min(focusIndex + 1, page.length - 1));
      } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
        event.preventDefault();
        setFocus(Math.max(focusIndex - 1, 0));
      } else if (key === "a" && focused) {
        approveBurst(focused);
      } else if (key === "b" && focused) {
        binBurst(focused);
      } else if (key === "u") {
        void undoLast();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoom, focusIndex, page.length, focused, approveBurst, binBurst, undoLast]);

  useEffect(() => {
    if (focused) rows.current.get(focused.id)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [focused]);

  const timeFormat = useMemo(
    () =>
      new Intl.DateTimeFormat("en-IN", {
        timeZone: "Asia/Kolkata",
        day: "numeric",
        month: "short",
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
      }),
    []
  );

  if (state.status !== "ready") return null;
  if (!canReview) {
    return (
      <main className="mx-auto max-w-[560px] px-6 py-16 font-sans text-[15px] text-driftwood-soft">
        Reviewing the photographers&apos; shots needs a reviewer&apos;s account.{" "}
        <a href="/dashboard" className="font-medium text-deeptide underline underline-offset-4">
          Back to the dashboard
        </a>
      </main>
    );
  }

  const lastUndo = undo[undo.length - 1] ?? null;

  return (
    <main className="mx-auto w-full max-w-dashboard-wide px-6 py-8">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="font-sans text-[11px] uppercase tracking-[0.22em] text-driftwood-faint">
            {COUPLE.partnerA} &amp; {COUPLE.partnerB}
          </p>
          <h1 className="mt-1.5 font-display text-[36px] leading-[1.05] text-deeptide">
            Photographer review
          </h1>
        </div>
        <a href="/dashboard" className="font-sans text-[13px] font-medium text-deeptide underline underline-offset-4">
          ← Dashboard
        </a>
      </header>

      <ReviewCounters counts={counts} />

      <p className="mt-4 max-w-3xl font-sans text-xs leading-relaxed text-driftwood-soft">
        Each row is one burst. Ticked frames are the suggested keepers — the gold-outlined best,
        plus any sharp frame that caught a different moment. Approving sends only the ticked frames
        to the gallery; the rest are set aside under “Not picked”, not thrown away. Only “Bin”
        throws away, and the Bin can be restored. Every decision can be undone (U), and a decided
        burst can be reopened from “Approved”. Frames the venue laptop culled stay on the laptop:
        tap Rescue to fetch one. The suggestion only weighs sharpness and exposure — check eyes and
        expressions yourself. Keys: ↑ ↓ move, A approve, B bin, U undo.
      </p>

      <nav className="mt-5 flex flex-wrap gap-2" aria-label="Views">
        {VIEWS.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={view === item.id}
            onClick={() => switchView(item.id)}
            className={`rounded-pill px-4 py-2 font-sans text-[13px] font-medium transition-colors ${
              view === item.id ? "bg-deeptide text-foam" : "bg-card text-driftwood hover:bg-sunbleach"
            }`}
          >
            {item.label}
            {counts ? <span className="ml-1.5 opacity-70">{counts[item.count]}</span> : null}
          </button>
        ))}
      </nav>

      <div className="mt-4 flex flex-wrap items-end gap-3 font-sans text-[13px]">
        <FilterSelect
          label="Photographer"
          value={photographer}
          onChange={setPhotographer}
          options={[{ value: "all", label: "Everyone" }, ...photographers.map((p) => ({ value: p, label: p }))]}
        />
        <FilterSelect
          label="Day"
          value={day}
          onChange={setDay}
          options={[{ value: "all", label: "Any day" }, ...days.map((d) => ({ value: d, label: d }))]}
        />
        <TimeInput label="From" value={from} onChange={setFrom} />
        <TimeInput label="To" value={to} onChange={setTo} />
        {view === "review" ? (
          <Check label="Flagged only" checked={flaggedOnly} onChange={setFlaggedOnly} />
        ) : null}
        {view === "approved" || view === "notPicked" ? (
          <Check label="Auto-approve's only" checked={autoOnly} onChange={setAutoOnly} />
        ) : null}
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        {view === "review" ? (
          <button
            type="button"
            disabled={page.length === 0 || busy.size > 0}
            onClick={approvePage}
            className="rounded-pill bg-coral px-5 py-2.5 font-sans text-[14px] font-medium text-foam transition-colors hover:bg-coral-deep disabled:opacity-40"
          >
            Approve suggested on this page
          </button>
        ) : null}
        <span className="font-sans text-[12.5px] text-driftwood-soft">
          {filtered.length} burst{filtered.length === 1 ? "" : "s"} match
          {filtered.length > PAGE_GROUPS ? `, showing ${PAGE_GROUPS}` : ""}
          {truncated ? ". More are waiting beyond these; they appear as you work through" : ""}.
        </span>
      </div>

      {message || lastUndo ? (
        <div
          role="status"
          className="sticky top-2 z-40 mt-3 flex flex-wrap items-center gap-3 rounded-card bg-tideline px-4 py-2.5 font-sans text-[13px] text-foam shadow-lg"
        >
          <span className={message?.error ? "text-coral" : ""}>
            {message?.text ?? `Last: ${lastUndo?.label}.`}
          </span>
          {lastUndo ? (
            <button
              type="button"
              onClick={() => void undoLast()}
              className="rounded-pill bg-foam px-3 py-1 text-[12.5px] font-medium text-deeptide"
            >
              Undo {lastUndo.label}
            </button>
          ) : null}
        </div>
      ) : null}

      {loadError ? (
        <p className="mt-6 font-sans text-[13px] text-coral-ink">{loadError}</p>
      ) : listing === null ? (
        <p className="mt-6 font-sans text-[13px] text-driftwood-faint">Loading shots…</p>
      ) : page.length === 0 ? (
        <p className="mt-6 font-sans text-[13px] text-driftwood-faint">
          {EMPTY[view]}
          {filtered.length !== allBursts.length ? " with these filters" : ""}.
        </p>
      ) : (
        <ul className="mt-5 flex flex-col gap-3">
          {page.map((burst, index) => (
            <BurstRow
              key={burst.id}
              burst={burst}
              view={view}
              ticked={ticksOf(burst)}
              focused={index === focusIndex}
              working={busy.has(burst.id)}
              timeLabel={burst.startsAt ? timeFormat.format(burst.startsAt) : "No camera time"}
              rowRef={(node) => {
                if (node) rows.current.set(burst.id, node);
                else rows.current.delete(burst.id);
              }}
              onFocus={() => setFocus(index)}
              onToggle={(sha1) => toggle(burst, sha1)}
              onZoom={setZoom}
              onApprove={() => approveBurst(burst)}
              onBin={() => binBurst(burst)}
              onRun={(lists, label) => void run([burst], lists, label)}
            />
          ))}
        </ul>
      )}

      <section className="mt-10 border-t border-hairline/60 pt-6">
        <h2 className="font-display text-[24px] text-deeptide">Settings</h2>
        {canSettings ? null : (
          <p className="mt-1 font-sans text-[12.5px] text-driftwood-soft">
            Only the couple can change these.
          </p>
        )}
        <AutoApproveSetting editable={canSettings} />
        <PhotographerNames editable={canSettings} />
      </section>

      {zoom ? (
        <div
          role="dialog"
          aria-label={`Preview of ${zoom.filename}`}
          onClick={() => setZoom(null)}
          className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-tideline/90 p-4"
        >
          {zoom.proxyUrl ? (
            // eslint-disable-next-line @next/next/no-img-element -- token URL, not a Next-optimisable asset
            <img src={zoom.proxyUrl} alt={zoom.filename} className="max-h-[88vh] max-w-full object-contain" />
          ) : null}
          <p className="mt-2 font-sans text-[12.5px] text-foam">
            {zoom.filename} · {zoom.photographer} · 1600 px preview · Esc or tap to close
          </p>
        </div>
      ) : null}
    </main>
  );
}

const EMPTY: Record<ReviewView, string> = {
  review: "Nothing waiting for review",
  notPicked: "No frames set aside",
  culled: "Nothing culled on the laptop",
  approved: "Nothing approved yet",
  bin: "The Bin is empty",
};

function BurstRow({
  burst,
  view,
  ticked,
  focused,
  working,
  timeLabel,
  rowRef,
  onFocus,
  onToggle,
  onZoom,
  onApprove,
  onBin,
  onRun,
}: {
  burst: Burst;
  view: ReviewView;
  ticked: Set<string>;
  focused: boolean;
  working: boolean;
  timeLabel: string;
  rowRef: (node: HTMLLIElement | null) => void;
  onFocus: () => void;
  onToggle: (sha1: string) => void;
  onZoom: (shot: OfficialShot) => void;
  onApprove: () => void;
  onBin: () => void;
  onRun: (lists: DecideLists, label: string) => void;
}) {
  const ids = burst.actionable.map((s) => s.sha1);
  const tickedIds = [...ticked];
  const culled = burst.frames.filter((s) => s.status === "culled" && !s.previewWanted);
  const decidedInBurst = burst.frames
    .filter((s) => ["approved", "uploaded", "kept_in_burst"].includes(s.status))
    .map((s) => s.sha1);

  const buttons: { label: string; onClick: () => void; disabled?: boolean; tone: "primary" | "quiet" | "warn" }[] =
    view === "review"
      ? [
          {
            label: sameSet(ticked, burst.suggested) ? "Approve suggested" : `Approve ${ticked.size} ticked`,
            onClick: onApprove,
            disabled: ticked.size === 0,
            tone: "primary",
          },
          { label: "Bin burst", onClick: onBin, tone: "warn" },
        ]
      : view === "notPicked"
        ? [
            { label: `Approve ${ticked.size} ticked`, onClick: onApprove, disabled: ticked.size === 0, tone: "primary" },
            { label: `Bin ${ticked.size} ticked`, onClick: onBin, disabled: ticked.size === 0, tone: "warn" },
            { label: "Back to review", onClick: () => onRun({ reopen: ids }, `reopen ${ids.length}`), tone: "quiet" },
          ]
        : view === "culled"
          ? [
              {
                label: `Rescue all ${culled.length}`,
                onClick: () => onRun({ rescue: culled.map((s) => s.sha1) }, "rescue"),
                disabled: culled.length === 0,
                tone: "quiet",
              },
              { label: "Bin all", onClick: onBin, tone: "warn" },
            ]
          : view === "approved"
            ? [
                {
                  label: `Un-approve ${ticked.size} ticked`,
                  onClick: () => onRun({ keep: tickedIds }, `un-approve ${tickedIds.length}`),
                  disabled: ticked.size === 0,
                  tone: "quiet",
                },
                {
                  label: "Reopen burst",
                  onClick: () => onRun({ reopen: decidedInBurst }, `reopen a burst (${decidedInBurst.length})`),
                  tone: "primary",
                },
              ]
            : [
                {
                  label: `Restore ${ticked.size} ticked`,
                  onClick: () => onRun({ restore: tickedIds }, `restore ${tickedIds.length}`),
                  disabled: ticked.size === 0,
                  tone: "primary",
                },
                { label: "Restore all", onClick: () => onRun({ restore: ids }, `restore ${ids.length}`), tone: "quiet" },
              ];

  const tone = {
    primary: "bg-deeptide text-foam",
    quiet: "border border-deeptide/40 text-deeptide",
    warn: "border border-coral-ink/40 text-coral-ink",
  };

  return (
    <li
      ref={rowRef}
      onClick={onFocus}
      className={`rounded-card bg-card p-3.5 transition-shadow ${focused ? "ring-2 ring-deeptide/40" : ""} ${
        working ? "opacity-50" : ""
      }`}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="font-sans text-[13px] text-driftwood">
          <span className="font-medium">{burst.photographer}</span>
          <span className="text-driftwood-soft">
            {" · "}
            {timeLabel}
            {" · "}
            {burst.frames.length} frame{burst.frames.length === 1 ? "" : "s"}
            {burst.frames.some((s) => s.status === "culled")
              ? ` (${burst.frames.filter((s) => s.status === "culled").length} on the laptop)`
              : ""}
          </span>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {buttons.map((b) => (
            <button
              key={b.label}
              type="button"
              disabled={working || b.disabled}
              onClick={(event) => {
                event.stopPropagation();
                b.onClick();
              }}
              className={`rounded-pill px-3.5 py-1.5 font-sans text-[12.5px] font-medium disabled:opacity-40 ${tone[b.tone]}`}
            >
              {b.label}
            </button>
          ))}
        </div>
      </div>
      <div className="mt-2.5 flex gap-2 overflow-x-auto pb-1">
        {burst.frames.map((shot) => {
          const actionable = ACTIONABLE[view].includes(shot.status);
          if (!shot.hasPreview) {
            return (
              <CulledTile
                key={shot.sha1}
                shot={shot}
                working={working}
                onRescue={() => onRun({ rescue: [shot.sha1] }, "rescue")}
              />
            );
          }
          return (
            <Frame
              key={shot.sha1}
              shot={shot}
              tickable={actionable && view !== "culled"}
              ticked={ticked.has(shot.sha1)}
              badge={actionable ? null : STATUS_BADGE[shot.status]}
              onToggle={() => onToggle(shot.sha1)}
              onZoom={() => onZoom(shot)}
            />
          );
        })}
      </div>
    </li>
  );
}

function Frame({
  shot,
  tickable,
  ticked,
  badge,
  onToggle,
  onZoom,
}: {
  shot: OfficialShot;
  tickable: boolean;
  ticked: boolean;
  /** For a frame of the burst this view doesn't act on: its state. */
  badge: string | null;
  onToggle: () => void;
  onZoom: () => void;
}) {
  const best = shot.suggested === "best";
  const alternate = shot.suggested === "alternate";
  const flagged = shot.suggested === "reject";
  return (
    <div className="relative shrink-0">
      <button
        type="button"
        aria-pressed={tickable ? ticked : undefined}
        disabled={!tickable}
        aria-label={`${shot.filename}${best ? ", suggested best" : ""}${alternate ? ", suggested alternate" : ""}${
          flagged ? `, looks ${shot.rejectReason}` : ""
        }${badge ? `, ${badge}` : ""}`}
        onClick={(event) => {
          event.stopPropagation();
          if (tickable) onToggle();
        }}
        className={`block overflow-hidden rounded-[10px] border-[3px] ${
          best ? "border-warmgold" : alternate ? "border-warmgold/50" : "border-transparent"
        } ${(flagged && !ticked) || badge ? "opacity-45" : ""} ${tickable ? "" : "cursor-default"}`}
      >
        {shot.thumbUrl ? (
          // eslint-disable-next-line @next/next/no-img-element -- token URL, not a Next-optimisable asset
          <img src={shot.thumbUrl} alt="" loading="lazy" className="h-[120px] w-auto bg-shell object-cover" />
        ) : (
          <span className="block h-[120px] w-[160px] bg-shell" />
        )}
      </button>
      {tickable ? (
        <span
          className={`pointer-events-none absolute left-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-full font-sans text-[13px] ${
            ticked ? "bg-deeptide text-foam" : "border border-foam/80 bg-driftwood/30 text-transparent"
          }`}
          aria-hidden="true"
        >
          ✓
        </span>
      ) : null}
      {badge || shot.decidedBy === "auto" || flagged ? (
        <span className="pointer-events-none absolute bottom-1.5 left-1.5 flex gap-1">
          {badge ? <Pill>{badge}</Pill> : null}
          {shot.decidedBy === "auto" && ["approved", "uploaded", "kept_in_burst"].includes(shot.status) ? (
            <Pill>auto</Pill>
          ) : null}
          {flagged && !badge ? <Pill>{shot.rejectReason ?? "flagged"}</Pill> : null}
        </span>
      ) : null}
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onZoom();
        }}
        aria-label={`Zoom ${shot.filename}`}
        className="absolute bottom-1.5 right-1.5 flex h-7 w-7 items-center justify-center rounded-full bg-foam/90 text-deeptide"
      >
        <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" aria-hidden="true">
          <path d="M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Zm5-2 4 4M11 8v6m-3-3h6" />
        </svg>
      </button>
    </div>
  );
}

function Pill({ children }: { children: React.ReactNode }) {
  return (
    <span className="rounded-pill bg-driftwood/75 px-2 py-0.5 font-sans text-[10px] uppercase tracking-[0.1em] text-foam">
      {children}
    </span>
  );
}

/** A frame whose pixels never left the venue laptop. */
function CulledTile({
  shot,
  working,
  onRescue,
}: {
  shot: OfficialShot;
  working: boolean;
  onRescue: () => void;
}) {
  return (
    <div className="flex h-[126px] w-[168px] shrink-0 flex-col justify-between rounded-[10px] border border-dashed border-driftwood/40 bg-shell/60 p-2.5 font-sans">
      <div>
        <p className="text-[12px] font-medium text-driftwood">Culled — on the laptop</p>
        <p className="mt-0.5 text-[11px] text-driftwood-soft">
          {shot.rejectReason === "exposure" ? "Looks badly exposed" : "Looks soft"} · {shot.filename}
          {shot.status === "binned" ? " · binned" : ""}
        </p>
      </div>
      {shot.status !== "culled" ? null : shot.previewWanted ? (
        <p className="text-[11px] text-deeptide">Preview requested — it appears here when the laptop sends it.</p>
      ) : (
        <button
          type="button"
          disabled={working}
          onClick={(event) => {
            event.stopPropagation();
            onRescue();
          }}
          className="self-start rounded-pill border border-deeptide/40 px-3 py-1 text-[12px] font-medium text-deeptide disabled:opacity-40"
        >
          Rescue
        </button>
      )}
    </div>
  );
}

/** The numbers the spec asks for, plus where everything else went. Shared with the panel. */
export function ReviewCounters({ counts }: { counts: ReviewCounts | null }) {
  const items = [
    { label: "Waiting for review", value: counts?.waiting },
    { label: "Approved", value: counts?.approved },
    { label: "Originals still on the relay", value: counts?.relayQueue },
    { label: "Not picked", value: counts?.notPicked },
    { label: "Culled on the laptop", value: counts?.culled },
    { label: "In the Bin", value: counts?.binned },
  ];
  return (
    <dl className="mt-5 grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
      {items.map((item) => (
        <div key={item.label} className="rounded-card bg-sunbleach px-3.5 py-3">
          <dt className="font-sans text-[10px] uppercase tracking-[0.16em] text-driftwood-faint">
            {item.label}
          </dt>
          <dd className="mt-1 font-sans text-[22px] font-medium leading-none text-deeptide">
            {item.value ?? "–"}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * Spec §4.6.7's night switch, on by default. Inside the night window (India
 * time), once a burst has waited the set minutes, a scheduled function
 * approves its keepers and sets the rest aside — marked "auto", and undoable
 * from the Approved view like any decision.
 */
function AutoApproveSetting({ editable }: { editable: boolean }) {
  const [settings, setSettings] = useState<RelaySettings | null>(null);
  const [draft, setDraft] = useState({ minutes: "", start: "", end: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const apply = (next: RelaySettings) => {
      setSettings(next);
      setDraft({ minutes: String(next.afterMinutes), start: next.nightStart, end: next.nightEnd });
    };
    return subscribeRelaySettings(apply, () => apply(RELAY_DEFAULTS));
  }, []);

  async function save(update: Partial<RelaySettings>) {
    setBusy(true);
    setError(null);
    try {
      await updateRelaySettings(update);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't save the setting.");
    } finally {
      setBusy(false);
    }
  }

  if (!settings) return null;
  const parsed = Number(draft.minutes);
  const dirty =
    draft.minutes !== String(settings.afterMinutes) ||
    draft.start !== settings.nightStart ||
    draft.end !== settings.nightEnd;
  const valid = Number.isInteger(parsed) && parsed >= 10 && parsed <= 720 && draft.start && draft.end;

  return (
    <div className="mt-4 flex flex-wrap items-center gap-3 rounded-card border border-hairline/60 px-4 py-3 font-sans text-[13px] text-driftwood">
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={settings.autoApprove}
          disabled={busy || !editable}
          onChange={(event) => void save({ autoApprove: event.target.checked })}
          className="accent-deeptide"
        />
        At night, auto-approve each burst&apos;s suggested keepers when nobody has reviewed them for
      </label>
      <input
        type="number"
        min={10}
        max={720}
        step={5}
        value={draft.minutes}
        disabled={!editable}
        onChange={(event) => setDraft((d) => ({ ...d, minutes: event.target.value }))}
        className="w-20 rounded-[8px] bg-card px-2 py-1 text-driftwood outline-none"
        aria-label="Minutes before auto-approving"
      />
      <span>minutes, between</span>
      <input
        type="time"
        value={draft.start}
        disabled={!editable}
        onChange={(event) => setDraft((d) => ({ ...d, start: event.target.value }))}
        className="rounded-[8px] bg-card px-2 py-1 text-driftwood outline-none"
        aria-label="Night starts (IST)"
      />
      <span>and</span>
      <input
        type="time"
        value={draft.end}
        disabled={!editable}
        onChange={(event) => setDraft((d) => ({ ...d, end: event.target.value }))}
        className="rounded-[8px] bg-card px-2 py-1 text-driftwood outline-none"
        aria-label="Night ends (IST)"
      />
      <span>IST</span>
      {editable && dirty ? (
        <button
          type="button"
          disabled={busy || !valid}
          onClick={() => void save({ afterMinutes: parsed, nightStart: draft.start, nightEnd: draft.end })}
          className="font-medium text-deeptide underline underline-offset-4 disabled:opacity-40"
        >
          Save
        </button>
      ) : null}
      <span className="text-driftwood-soft">
        {settings.autoApprove
          ? "On — checked every 10 minutes. Auto decisions are marked “auto” and can be undone."
          : "Off."}
      </span>
      {error ? <span className="text-coral-ink">{error}</span> : null}
    </div>
  );
}

/**
 * The name the gallery prints under an official photo ("by …"). One row per
 * SFTP account the laptop has seen; the account name is the default.
 */
function PhotographerNames({ editable }: { editable: boolean }) {
  const [list, setList] = useState<OfficialPhotographer[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(
    () => subscribePhotographers(setList, (cause) => setError(cause.message || "Couldn't load photographers.")),
    []
  );

  return (
    <div className="mt-4 rounded-card border border-hairline/60 px-4 py-3 font-sans text-[13px] text-driftwood">
      <h3 className="font-medium">Photographers</h3>
      <p className="mt-0.5 text-[12px] text-driftwood-soft">
        The name the gallery credits under each of their photos. Until you set one, the
        laptop&apos;s account name is used.
      </p>
      {error ? <p className="mt-2 text-coral-ink">{error}</p> : null}
      {list === null ? null : list.length === 0 ? (
        <p className="mt-2 text-driftwood-faint">No photographer has sent a shot yet.</p>
      ) : (
        <ul className="mt-2 flex flex-col gap-2">
          {list.map((p) => (
            // Keyed by the saved name too, so a save (or another reviewer's) resets the draft.
            <PhotographerRow key={`${p.slug}:${p.displayName}`} photographer={p} editable={editable} />
          ))}
        </ul>
      )}
    </div>
  );
}

function PhotographerRow({
  photographer,
  editable,
}: {
  photographer: OfficialPhotographer;
  editable: boolean;
}) {
  const [name, setName] = useState(photographer.displayName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = name.trim() !== photographer.displayName;

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await updateOfficialPhotographer(photographer.slug, name.trim());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't save the name.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="flex flex-wrap items-center gap-3">
      <span className="w-32 font-mono text-[12px] text-driftwood-soft">{photographer.slug}</span>
      <input
        value={name}
        maxLength={60}
        disabled={!editable || busy}
        onChange={(event) => setName(event.target.value)}
        className="min-w-[220px] rounded-[8px] bg-card px-2.5 py-1.5 text-driftwood outline-none"
        aria-label={`Display name for ${photographer.slug}`}
      />
      <span className="text-[12px] text-driftwood-faint">{photographer.shots} shots</span>
      {editable && dirty ? (
        <button
          type="button"
          disabled={busy || name.trim().length === 0}
          onClick={() => void save()}
          className="font-medium text-deeptide underline underline-offset-4 disabled:opacity-40"
        >
          Save
        </button>
      ) : null}
      {error ? <span className="text-coral-ink">{error}</span> : null}
    </li>
  );
}

function Check({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className="flex items-center gap-2 rounded-card bg-card px-3.5 py-2.5 text-driftwood">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="accent-deeptide"
      />
      {label}
    </label>
  );
}

function FilterSelect({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <label className="block rounded-card bg-card px-3.5 py-2">
      <span className="block text-[10px] uppercase tracking-[0.16em] text-driftwood-faint">{label}</span>
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="mt-0.5 bg-transparent text-[14px] text-driftwood outline-none"
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/** India time, like everything else on this page. */
function TimeInput({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="block rounded-card bg-card px-3.5 py-2">
      <span className="block text-[10px] uppercase tracking-[0.16em] text-driftwood-faint">
        {label} (IST)
      </span>
      <input
        type="time"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="mt-0.5 bg-transparent text-[14px] text-driftwood outline-none"
      />
    </label>
  );
}
