"use client";

/**
 * Reviewing the official photographers' shots before any reach the gallery —
 * spec §4.6.7, docs/face-search/Camera_Relay.md. For a laptop or tablet.
 *
 * One row per burst. Each frame is marked to keep or not; the marks start on
 * the culling's suggested best frame. Deciding a row approves the marked
 * frames and rejects the rest, so every decided burst leaves the queue and
 * the next one slides up. Approved originals are then sent by the relay and
 * land in the gallery already approved when their camera time places them in
 * an event; the rest wait in the Gallery panel for an event pick.
 *
 * The culling ranks sharpness and exposure only. It cannot see closed eyes or
 * whether the eyes, not the background, are in focus, and the 1600 px preview
 * isn't enough to judge fine eye focus either. That is the reviewer's job.
 *
 * Keys: ↑/↓ (or ←/→) move between bursts, A approves the marked frames,
 * R rejects the burst, Esc closes the zoom.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { COUPLE } from "@/content/wedding";
import {
  decideOfficialShots,
  fetchReviewCounts,
  RELAY_DEFAULTS,
  subscribeRelaySettings,
  subscribeWaitingShots,
  updateRelaySettings,
  type OfficialShot,
  type RelaySettings,
  type ReviewCounts,
} from "@/lib/firebase/officialShots";
import { useStaffAuth } from "./StaffAuthProvider";

/** Bursts per page. "Approve all suggested on this page" acts on these. */
const PAGE_GROUPS = 20;
const COUNTS_REFRESH_MS = 30_000;
const IST_OFFSET_MS = 330 * 60 * 1000;

interface Burst {
  id: string;
  shots: OfficialShot[];
  photographer: string;
  startsAt: Date | null;
  flagged: boolean;
  suggestedKeep: Set<string>;
}

/** India-time calendar day and HH:MM, for the filters. */
function istParts(date: Date): { day: string; hm: string } {
  const iso = new Date(date.getTime() + IST_OFFSET_MS).toISOString();
  return { day: iso.slice(0, 10), hm: iso.slice(11, 16) };
}

function toBursts(shots: OfficialShot[], truncated: boolean): Burst[] {
  const byGroup = new Map<string, OfficialShot[]>();
  for (const shot of shots) {
    const list = byGroup.get(shot.groupId) ?? [];
    list.push(shot);
    byGroup.set(shot.groupId, list);
  }
  const bursts = [...byGroup.entries()].map(([id, list]) => {
    const ordered = [...list].sort(
      (a, b) => (a.takenAt?.getTime() ?? 0) - (b.takenAt?.getTime() ?? 0) || a.sha1.localeCompare(b.sha1)
    );
    return {
      id,
      shots: ordered,
      photographer: ordered[0].photographer,
      startsAt: ordered[0].takenAt,
      flagged: ordered.some((s) => s.suggested === "reject"),
      suggestedKeep: new Set(ordered.filter((s) => s.suggested === "best").map((s) => s.sha1)),
    };
  });
  bursts.sort((a, b) => (a.startsAt?.getTime() ?? 0) - (b.startsAt?.getTime() ?? 0));
  // The read stops at a fixed number of shots, so the newest burst in it may
  // be missing frames: hold it back until the queue shrinks.
  if (truncated && bursts.length > 1) bursts.pop();
  return bursts;
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((x) => b.has(x));
}

export function PhotographerReview() {
  const { state, allows } = useStaffAuth();
  const canReview = state.status === "ready" && allows("manageGallery");

  const [shots, setShots] = useState<OfficialShot[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [counts, setCounts] = useState<ReviewCounts | null>(null);

  const [photographer, setPhotographer] = useState("all");
  const [day, setDay] = useState("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [flaggedOnly, setFlaggedOnly] = useState(false);

  /** Reviewer's edits to a burst's marks; absent means "as suggested". */
  const [marks, setMarks] = useState<Map<string, Set<string>>>(new Map());
  const [focus, setFocus] = useState(0);
  const [zoom, setZoom] = useState<OfficialShot | null>(null);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const rows = useRef(new Map<string, HTMLLIElement>());

  useEffect(() => {
    if (!canReview) return;
    return subscribeWaitingShots(
      (next, more) => {
        setShots(next);
        setTruncated(more);
      },
      (error) => setLoadError(error.message || "Couldn't load the shots.")
    );
  }, [canReview]);

  const refreshCounts = useCallback(() => {
    fetchReviewCounts().then(setCounts, () => {});
  }, []);

  useEffect(() => {
    if (!canReview) return;
    refreshCounts();
    const timer = window.setInterval(refreshCounts, COUNTS_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [canReview, refreshCounts]);

  const allBursts = useMemo(() => toBursts(shots ?? [], truncated), [shots, truncated]);

  const photographers = useMemo(
    () => [...new Set((shots ?? []).map((s) => s.photographer))].sort(),
    [shots]
  );
  const days = useMemo(
    () =>
      [...new Set((shots ?? []).flatMap((s) => (s.takenAt ? [istParts(s.takenAt).day] : [])))].sort(),
    [shots]
  );

  const filtered = useMemo(
    () =>
      allBursts.filter((burst) => {
        if (photographer !== "all" && burst.photographer !== photographer) return false;
        if (flaggedOnly && !burst.flagged) return false;
        if (day !== "all" || from || to) {
          if (!burst.startsAt) return false;
          const parts = istParts(burst.startsAt);
          if (day !== "all" && parts.day !== day) return false;
          if (from && parts.hm < from) return false;
          if (to && parts.hm > to) return false;
        }
        return true;
      }),
    [allBursts, photographer, flaggedOnly, day, from, to]
  );

  const page = filtered.slice(0, PAGE_GROUPS);
  const focusIndex = Math.min(focus, Math.max(0, page.length - 1));
  const focused = page[focusIndex] ?? null;

  const keepOf = useCallback(
    (burst: Burst) => marks.get(burst.id) ?? burst.suggestedKeep,
    [marks]
  );

  function toggle(burst: Burst, sha1: string) {
    setMarks((prev) => {
      const next = new Map(prev);
      const set = new Set(next.get(burst.id) ?? burst.suggestedKeep);
      if (set.has(sha1)) set.delete(sha1);
      else set.add(sha1);
      next.set(burst.id, set);
      return next;
    });
  }

  const decide = useCallback(
    async (targets: Burst[], mode: "keep-marked" | "reject-all") => {
      const live = targets.filter((burst) => !busy.has(burst.id));
      if (!live.length) return;
      const approve: string[] = [];
      const reject: string[] = [];
      for (const burst of live) {
        const keep = mode === "keep-marked" ? keepOf(burst) : new Set<string>();
        for (const shot of burst.shots) (keep.has(shot.sha1) ? approve : reject).push(shot.sha1);
      }
      setBusy((prev) => new Set([...prev, ...live.map((b) => b.id)]));
      setMessage(null);
      try {
        const result = await decideOfficialShots(approve, reject);
        setMessage({
          text:
            `${result.approved} approved, ${result.rejected} rejected` +
            (result.skipped ? `, ${result.skipped} already decided elsewhere` : "") +
            ".",
          error: false,
        });
        setMarks((prev) => {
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
    [busy, keepOf, refreshCounts]
  );

  function approvePage() {
    const frames = page.reduce((n, burst) => n + keepOf(burst).size, 0);
    if (
      !window.confirm(
        `Approve ${frames} marked frame${frames === 1 ? "" : "s"} across ${page.length} bursts, and reject the rest of each burst?`
      )
    ) {
      return;
    }
    void decide(page, "keep-marked");
  }

  // Keyboard review on a laptop.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (target && ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Escape") {
        setZoom(null);
        return;
      }
      if (zoom) return;
      if (event.key === "ArrowDown" || event.key === "ArrowRight") {
        event.preventDefault();
        setFocus(Math.min(focusIndex + 1, page.length - 1));
      } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
        event.preventDefault();
        setFocus(Math.max(focusIndex - 1, 0));
      } else if ((event.key === "a" || event.key === "A") && focused) {
        if (keepOf(focused).size > 0) void decide([focused], "keep-marked");
      } else if ((event.key === "r" || event.key === "R") && focused) {
        void decide([focused], "reject-all");
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoom, focusIndex, page.length, focused, keepOf, decide]);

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
        Reviewing the photographers&apos; shots is for the couple&apos;s accounts.{" "}
        <a href="/dashboard" className="font-medium text-deeptide underline underline-offset-4">
          Back to the dashboard
        </a>
      </main>
    );
  }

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
        Each row is one burst. The outlined frame is the suggested best; dimmed frames look soft
        or badly exposed. Tap a frame to mark or unmark it, then approve: marked frames go to the
        gallery, the rest of the burst is rejected and never uploaded. The suggestion only weighs
        sharpness and exposure — check eyes and expressions yourself. The zoomed preview is 1600
        px, enough for most shots but not for fine eye focus. Keys: ↑ ↓ move, A approve, R reject.
      </p>

      <AutoApproveSetting />

      <div className="mt-5 flex flex-wrap items-end gap-3 font-sans text-[13px]">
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
        <label className="flex items-center gap-2 rounded-card bg-card px-3.5 py-2.5 text-driftwood">
          <input
            type="checkbox"
            checked={flaggedOnly}
            onChange={(event) => setFlaggedOnly(event.target.checked)}
            className="accent-deeptide"
          />
          Flagged only
        </label>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button
          type="button"
          disabled={page.length === 0 || busy.size > 0}
          onClick={approvePage}
          className="rounded-pill bg-coral px-5 py-2.5 font-sans text-[14px] font-medium text-foam transition-colors hover:bg-coral-deep disabled:opacity-40"
        >
          Approve all suggested on this page
        </button>
        <span className="font-sans text-[12.5px] text-driftwood-soft">
          {filtered.length} burst{filtered.length === 1 ? "" : "s"} match
          {filtered.length > PAGE_GROUPS ? `, showing the oldest ${PAGE_GROUPS}` : ""}
          {truncated ? ". More are waiting beyond these; they appear as you work through" : ""}.
        </span>
      </div>
      {message ? (
        <p className={`mt-2 font-sans text-[13px] ${message.error ? "text-coral-ink" : "text-palm"}`}>
          {message.text}
        </p>
      ) : null}

      {loadError ? (
        <p className="mt-6 font-sans text-[13px] text-coral-ink">{loadError}</p>
      ) : shots === null ? (
        <p className="mt-6 font-sans text-[13px] text-driftwood-faint">Loading shots…</p>
      ) : page.length === 0 ? (
        <p className="mt-6 font-sans text-[13px] text-driftwood-faint">
          Nothing waiting for review{filtered.length !== allBursts.length ? " with these filters" : ""}.
        </p>
      ) : (
        <ul className="mt-5 flex flex-col gap-3">
          {page.map((burst, index) => {
            const keep = keepOf(burst);
            const isFocused = index === focusIndex;
            const working = busy.has(burst.id);
            return (
              <li
                key={burst.id}
                ref={(node) => {
                  if (node) rows.current.set(burst.id, node);
                  else rows.current.delete(burst.id);
                }}
                onClick={() => setFocus(index)}
                className={`rounded-card bg-card p-3.5 transition-shadow ${
                  isFocused ? "ring-2 ring-deeptide/40" : ""
                } ${working ? "opacity-50" : ""}`}
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="font-sans text-[13px] text-driftwood">
                    <span className="font-medium">{burst.photographer}</span>
                    <span className="text-driftwood-soft">
                      {" · "}
                      {burst.startsAt ? timeFormat.format(burst.startsAt) : "No camera time"}
                      {" · "}
                      {burst.shots.length} frame{burst.shots.length === 1 ? "" : "s"}
                    </span>
                  </p>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={working || keep.size === 0}
                      onClick={(event) => {
                        event.stopPropagation();
                        void decide([burst], "keep-marked");
                      }}
                      className="rounded-pill bg-deeptide px-3.5 py-1.5 font-sans text-[12.5px] font-medium text-foam disabled:opacity-40"
                    >
                      {sameSet(keep, burst.suggestedKeep) ? "Approve suggested" : `Approve ${keep.size} marked`}
                    </button>
                    <button
                      type="button"
                      disabled={working}
                      onClick={(event) => {
                        event.stopPropagation();
                        void decide([burst], "reject-all");
                      }}
                      className="rounded-pill border border-coral-ink/40 px-3.5 py-1.5 font-sans text-[12.5px] font-medium text-coral-ink disabled:opacity-40"
                    >
                      Reject group
                    </button>
                  </div>
                </div>
                <div className="mt-2.5 flex gap-2 overflow-x-auto pb-1">
                  {burst.shots.map((shot) => (
                    <Frame
                      key={shot.sha1}
                      shot={shot}
                      marked={keep.has(shot.sha1)}
                      onToggle={() => toggle(burst, shot.sha1)}
                      onZoom={() => setZoom(shot)}
                    />
                  ))}
                </div>
              </li>
            );
          })}
        </ul>
      )}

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

function Frame({
  shot,
  marked,
  onToggle,
  onZoom,
}: {
  shot: OfficialShot;
  marked: boolean;
  onToggle: () => void;
  onZoom: () => void;
}) {
  const best = shot.suggested === "best";
  const flagged = shot.suggested === "reject";
  return (
    <div className="relative shrink-0">
      <button
        type="button"
        aria-pressed={marked}
        aria-label={`${shot.filename}${best ? ", suggested best" : ""}${flagged ? `, looks ${shot.rejectReason}` : ""}`}
        onClick={(event) => {
          event.stopPropagation();
          onToggle();
        }}
        className={`block overflow-hidden rounded-[10px] border-[3px] ${
          best ? "border-warmgold" : "border-transparent"
        } ${flagged && !marked ? "opacity-45" : ""}`}
      >
        {shot.thumbUrl ? (
          // eslint-disable-next-line @next/next/no-img-element -- token URL, not a Next-optimisable asset
          <img src={shot.thumbUrl} alt="" loading="lazy" className="h-[120px] w-auto bg-shell object-cover" />
        ) : (
          <span className="block h-[120px] w-[160px] bg-shell" />
        )}
      </button>
      <span
        className={`pointer-events-none absolute left-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-full font-sans text-[13px] ${
          marked ? "bg-deeptide text-foam" : "border border-foam/80 bg-driftwood/30 text-transparent"
        }`}
        aria-hidden="true"
      >
        ✓
      </span>
      {flagged ? (
        <span className="pointer-events-none absolute bottom-1.5 left-1.5 rounded-pill bg-driftwood/75 px-2 py-0.5 font-sans text-[10px] uppercase tracking-[0.1em] text-foam">
          {shot.rejectReason ?? "flagged"}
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

/** The three numbers the spec asks for, plus rejects. Shared with the panel. */
export function ReviewCounters({ counts }: { counts: ReviewCounts | null }) {
  const items = [
    { label: "Waiting for review", value: counts?.waiting },
    { label: "Approved", value: counts?.approved },
    { label: "Originals still on the relay", value: counts?.relayQueue },
    { label: "Rejected", value: counts?.rejected },
  ];
  return (
    <dl className="mt-5 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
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
 * Spec §4.6.7's night switch. Off by default. When on, a scheduled function
 * approves each burst's suggested best frame once it has waited the set time,
 * so guests still see photos in the morning when nobody reviewed overnight.
 */
function AutoApproveSetting() {
  const [settings, setSettings] = useState<RelaySettings | null>(null);
  const [minutes, setMinutes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(
    () =>
      subscribeRelaySettings(
        (next) => {
          setSettings(next);
          setMinutes(String(next.afterMinutes));
        },
        () => {
          setSettings(RELAY_DEFAULTS);
          setMinutes(String(RELAY_DEFAULTS.afterMinutes));
        }
      ),
    []
  );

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
  const parsed = Number(minutes);
  const minutesDirty = minutes !== String(settings.afterMinutes);

  return (
    <div className="mt-4 flex flex-wrap items-center gap-3 rounded-card border border-hairline/60 px-4 py-3 font-sans text-[13px] text-driftwood">
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={settings.autoApprove}
          disabled={busy}
          onChange={(event) => void save({ autoApprove: event.target.checked })}
          className="accent-deeptide"
        />
        Auto-approve the suggested best frame when nobody has reviewed it for
      </label>
      <input
        type="number"
        min={10}
        max={720}
        step={5}
        value={minutes}
        onChange={(event) => setMinutes(event.target.value)}
        className="w-20 rounded-[8px] bg-card px-2 py-1 text-driftwood outline-none"
        aria-label="Minutes before auto-approving"
      />
      <span>minutes</span>
      {minutesDirty ? (
        <button
          type="button"
          disabled={busy || !Number.isInteger(parsed) || parsed < 10 || parsed > 720}
          onClick={() => void save({ afterMinutes: parsed })}
          className="font-medium text-deeptide underline underline-offset-4 disabled:opacity-40"
        >
          Save
        </button>
      ) : null}
      <span className="text-driftwood-soft">
        {settings.autoApprove ? "On — checked every 10 minutes." : "Off."}
      </span>
      {error ? <span className="text-coral-ink">{error}</span> : null}
    </div>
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
