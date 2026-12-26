"use client";

/**
 * THE SINGLE WEDDING GALLERY, STAFF SIDE — docs/Single_Gallery_Plan.md §7.
 *
 * Replaces the per-event Photo albums panel. One switch opens the gallery to
 * guests. A clear camera time can show a photo automatically. Staff can
 * place waiting photos under an event. Sections are derived exactly
 * as guests see them, except that staff also see events the couple have
 * hidden — the dashboard reads the config with `includeHidden`.
 *
 * For an Uncategorized photo the card says which event was on when it was
 * *uploaded*. That is a hint for sorting by hand, never used for placement:
 * WhatsApp copies and screenshots are often uploaded hours or days later.
 *
 * `canManage` is the couple and up (`manageGallery`). A coordinator holding a
 * staffPhotoAccess grant can browse all photos, open originals, download
 * the list and hide shown photos.
 */

import { useEffect, useMemo, useState } from "react";
import type { WeddingConfig, WeddingOverlay } from "@/content/schema";
import { getWeddingConfig } from "@/content/wedding";
import {
  getGalleryOriginalUrl,
  moderateGalleryPhoto,
  subscribeGallery,
  type GalleryAction,
  type GalleryPhoto,
} from "@/lib/firebase/gallery";
import { updateWeddingLive } from "@/lib/firebase/liveConfig";
import { rescanGalleryFaces } from "@/lib/firebase/faceSearch";
import { eventAt, groupIntoSections, placeOf, UNCATEGORIZED } from "@/lib/gallery/sections";
import { joinInstant, splitInstant } from "@/lib/wedding/instant";
import { Field, PanelNote, SaveBar } from "./panelKit";
import { GalleryDownloadSettings } from "./GalleryDownloadSettings";
import { GalleryLimitsSettings } from "./GalleryLimitsSettings";
import { HidePhotoButton, newestFirst } from "./HidePhotosPanel";
import { GalleryKeepSettings } from "./GalleryKeepSettings";

type StateFilter = "all" | "review" | "visible" | "hidden" | "slideshow" | "attention";

/** Processed, never acted on by staff: the approval queue. */
function awaitingReview(photo: GalleryPhoto): boolean {
  return photo.status === "ready" && !photo.visible && !photo.reviewed;
}

/** Bulk approval runs this many calls at a time. */
const APPROVE_CONCURRENCY = 4;

const PAGE = 120;
/** The wedding is in India; export file names use its clock. */
const IST_OFFSET_MS = 330 * 60 * 1000;

export function GalleryPanel({
  config,
  overlay,
  canManage,
}: {
  config: WeddingConfig;
  overlay: WeddingOverlay | null;
  canManage: boolean;
}) {
  const [photos, setPhotos] = useState<GalleryPhoto[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [section, setSection] = useState<string>("all");
  const [stateFilter, setStateFilter] = useState<StateFilter>(canManage ? "review" : "visible");
  const [bulk, setBulk] = useState<{ done: number; total: number; failed: number } | null>(
    null
  );
  const [shown, setShown] = useState(PAGE);

  useEffect(
    () =>
      subscribeGallery({ kind: "all" }, setPhotos, (error) =>
        setLoadError(error.message || "Couldn't load photos.")
      ),
    []
  );

  const events = config.events;
  const eventName = useMemo(
    () => new Map<string, string>(events.map((event) => [event.id, event.name])),
    [events]
  );

  // Every photo's section, decided once per snapshot.
  const sectionOf = useMemo(() => {
    const map = new Map<string, string>();
    for (const photo of photos ?? []) {
      map.set(photo.id, placeOf(photo, events) ?? UNCATEGORIZED);
    }
    return map;
  }, [photos, events]);

  const counts = useMemo(() => {
    const all = photos ?? [];
    const bySection = new Map<string, number>();
    for (const id of sectionOf.values()) bySection.set(id, (bySection.get(id) ?? 0) + 1);
    return {
      total: all.length,
      review: all.filter(awaitingReview).length,
      visible: all.filter((p) => p.visible).length,
      hidden: all.filter((p) => !p.visible && p.reviewed && p.status === "ready").length,
      slideshow: all.filter((p) => p.slideshow).length,
      attention: all.filter(needsAttention).length,
      timed: all.filter((p) => p.capturedAt).length,
      bySection,
    };
  }, [photos, sectionOf]);

  const filtered = useMemo(() => {
    const list = (photos ?? []).filter((photo) => {
      if (section !== "all" && sectionOf.get(photo.id) !== section) return false;
      switch (stateFilter) {
        case "review":
          return awaitingReview(photo);
        case "visible":
          return photo.visible;
        case "hidden":
          return !photo.visible && photo.reviewed && photo.status === "ready";
        case "slideshow":
          return photo.slideshow;
        case "attention":
          return needsAttention(photo);
        default:
          return true;
      }
    });
    if (!canManage && stateFilter === "visible") return list.sort(newestFirst);
    return groupIntoSections(list, events).flatMap((s) => s.photos);
  }, [photos, section, stateFilter, sectionOf, events, canManage]);

  // What "Approve all" would approve: waiting photos in the current view that
  // already have an event. Uncategorized ones need an event picked one by one.
  const approvable = useMemo(
    () =>
      filtered.filter(
        (photo) => awaitingReview(photo) &&
        photo.duplicateOf === null &&
        sectionOf.get(photo.id) !== UNCATEGORIZED
      ),
    [filtered, sectionOf]
  );

  async function approveAll() {
    const queue = [...approvable];
    if (
      !window.confirm(
        `Approve ${queue.length} photo${queue.length === 1 ? "" : "s"}? Guests will see them as soon as the gallery is open.`
      )
    ) {
      return;
    }
    const progress = { done: 0, total: queue.length, failed: 0 };
    setBulk({ ...progress });
    const worker = async () => {
      for (let photo = queue.shift(); photo; photo = queue.shift()) {
        try {
          await moderateGalleryPhoto(photo.id, "approve");
        } catch {
          progress.failed += 1;
        }
        progress.done += 1;
        setBulk({ ...progress });
      }
    };
    await Promise.all(Array.from({ length: APPROVE_CONCURRENCY }, worker));
    setBulk(progress.failed ? { ...progress } : null);
  }

  const timeFormat = useMemo(
    () =>
      new Intl.DateTimeFormat("en-IN", {
        timeZone: config.dates.timeZone,
        day: "numeric",
        month: "short",
        hour: "numeric",
        minute: "2-digit",
      }),
    [config.dates.timeZone]
  );

  const sectionChips = [
    { id: "all", label: "All", count: counts.total },
    ...events.map((event) => ({
      id: event.id,
      label: event.name,
      count: counts.bySection.get(event.id) ?? 0,
    })),
    {
      id: UNCATEGORIZED,
      label: "Uncategorized",
      count: counts.bySection.get(UNCATEGORIZED) ?? 0,
    },
  ];

  return (
    <div className="flex flex-col gap-4">
      <PanelNote>
        A photo can appear automatically if its camera time matches just one event
        and the event isn’t hidden. We include 30 minutes before and after.
        Guests never see Uncategorized photos.
        {!canManage ? " Hide a photo and guests stop seeing it straight away. The couple can bring it back." : null}
      </PanelNote>

      {canManage ? <GallerySettings config={config} overlay={overlay} /> : null}
      {canManage ? <GalleryDownloadSettings overlay={overlay} /> : null}
      {canManage ? <GalleryKeepSettings config={config} /> : null}
      {canManage ? <GalleryLimitsSettings /> : null}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 font-sans text-[13px]">
        <a
          href="/dashboard/slideshow"
          target="_blank"
          rel="noreferrer"
          className="font-medium text-deeptide underline underline-offset-4"
        >
          Open the slideshow ↗
        </a>
        <button
          type="button"
          disabled={!photos?.length}
          onClick={() => downloadManifest(photos ?? [], events, timeFormat)}
          className="font-medium text-deeptide underline underline-offset-4 disabled:opacity-40"
        >
          Download the list (CSV)
        </button>
      </div>

      {photos ? (
        <p className="font-sans text-[12.5px] leading-snug text-driftwood-soft">
          {counts.total} photos · {counts.review} waiting for approval · {counts.visible}{" "}
          shown · {counts.slideshow} in the slideshow · {counts.timed} with a camera
          time
          {counts.attention ? ` · ${counts.attention} need a look` : ""}
        </p>
      ) : null}

      <ChipRow
        options={sectionChips.map((chip) => ({
          id: chip.id,
          label: `${chip.label} · ${chip.count}`,
        }))}
        value={section}
        onChange={(value) => {
          setSection(value);
          setShown(PAGE);
        }}
      />
      <ChipRow
        options={[
          { id: "review", label: `Waiting for approval · ${counts.review}` },
          { id: "visible", label: `Shown · ${counts.visible}` },
          { id: "hidden", label: `Hidden · ${counts.hidden}` },
          { id: "slideshow", label: `Slideshow · ${counts.slideshow}` },
          { id: "attention", label: `Needs a look · ${counts.attention}` },
          { id: "all", label: "Any state" },
        ]}
        value={stateFilter}
        onChange={(value) => {
          setStateFilter(value as StateFilter);
          setShown(PAGE);
        }}
      />

      {canManage && approvable.length > 0 ? (
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={bulk !== null && bulk.done < bulk.total}
            onClick={() => void approveAll()}
            className="rounded-pill bg-deeptide px-4 py-2 font-sans text-[13px] font-medium text-foam disabled:opacity-50"
          >
            Approve all {approvable.length} with an event
          </button>
          <span className="font-sans text-[12px] text-driftwood-faint">
            Uncategorized photos are left for you to place one by one.
          </span>
        </div>
      ) : null}
      {bulk ? (
        <p
          className={`font-sans text-[12.5px] ${bulk.failed ? "text-coral-ink" : "text-driftwood-soft"}`}
        >
          {bulk.done < bulk.total
            ? `Approving… ${bulk.done} of ${bulk.total}`
            : `${bulk.failed} of ${bulk.total} couldn't be approved. Try those one by one.`}
        </p>
      ) : null}

      {loadError ? (
        <p className="font-sans text-[13px] text-coral-ink">{loadError}</p>
      ) : photos === null ? (
        <p className="font-sans text-[13px] text-driftwood-faint">Loading photos…</p>
      ) : filtered.length === 0 ? (
        <p className="font-sans text-[13px] text-driftwood-faint">Nothing here yet.</p>
      ) : (
        <>
          <ul className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4">
            {filtered.slice(0, shown).map((photo) => {
              const placed = sectionOf.get(photo.id) ?? UNCATEGORIZED;
              const byCamera = eventAt(photo.capturedAt, events);
              const uploadedDuring =
                placed === UNCATEGORIZED ? eventAt(photo.uploadedAt, events) : null;
              return (
                <PhotoCard
                  key={photo.id}
                  photo={photo}
                  canManage={canManage}
                  events={events}
                  byCamera={byCamera}
                  caption={
                    (photo.capturedAt
                      ? `Taken ${timeFormat.format(photo.capturedAt)}`
                      : "No camera time") +
                    (placed !== UNCATEGORIZED
                      ? ` · ${eventName.get(placed)}${photo.eventOverride ? " (picked)" : ""}`
                      : "") +
                    (photo.credit ? ` · by ${photo.credit}` : "")
                  }
                  hint={
                    uploadedDuring
                      ? `Uploaded during ${eventName.get(uploadedDuring)}`
                      : null
                  }
                />
              );
            })}
          </ul>
          {filtered.length > shown ? (
            <button
              type="button"
              onClick={() => setShown((n) => n + PAGE)}
              className="self-center font-sans text-[13px] font-medium text-deeptide underline underline-offset-4"
            >
              Show more ({filtered.length - shown} left)
            </button>
          ) : null}
        </>
      )}
    </div>
  );
}

function needsAttention(photo: GalleryPhoto): boolean {
  return (
    photo.status === "failed" ||
    photo.status === "rejected" ||
    photo.status === "processing" ||
    photo.duplicateOf !== null
  );
}

function ChipRow({
  options,
  value,
  onChange,
}: {
  options: { id: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          onClick={() => onChange(option.id)}
          className={`rounded-pill px-3 py-1.5 font-sans text-[12px] font-medium transition-colors ${
            value === option.id
              ? "bg-deeptide text-foam"
              : "border border-deeptide/25 text-deeptide"
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function statusNote(photo: GalleryPhoto): string | null {
  if (photo.status === "processing") return "Processing";
  if (photo.status === "failed") return "No preview (original kept)";
  if (photo.status === "rejected") {
    return photo.rejectedReason === "limit"
      ? "Refused: upload limit"
      : photo.rejectedReason === "too-large"
        ? "Refused: too large"
        : "Refused: uploads closed";
  }
  if (photo.duplicateOf) return "Duplicate";
  if (!photo.visible) {
    if (photo.hiddenByGuest) return "Hidden at a guest's request";
    return photo.reviewed ? "Hidden" : "Waiting for approval";
  }
  return null;
}

/**
 * Face search's view of a shown photo, for the card's small print. Only adult
 * faces are compared with opted-in guests; faces that look under 18 are left
 * out first, and the count of those is shown so staff can see it working.
 */
function faceNote(photo: GalleryPhoto): string | null {
  const children = photo.faceMinorsSkipped
    ? ` · ${photo.faceMinorsSkipped} ${photo.faceMinorsSkipped === 1 ? "child" : "children"} left out`
    : "";
  switch (photo.faceStatus) {
    case "pending":
    case "scanning":
      return "Faces: checking…";
    case "scanned":
      return `Faces: ${photo.faceCount ?? 0} adult${photo.faceCount === 1 ? "" : "s"} checked${children}`;
    case "no_faces":
      return `Faces: no adult faces${children}`;
    case "failed":
      return "Faces: check failed";
    default:
      return null;
  }
}

function PhotoCard({
  photo,
  canManage,
  events,
  byCamera,
  caption,
  hint,
}: {
  photo: GalleryPhoto;
  canManage: boolean;
  events: WeddingConfig["events"];
  /** The event the camera time alone places it in, if any. */
  byCamera: string | null;
  caption: string;
  hint: string | null;
}) {
  const [busy, setBusy] = useState<GalleryAction | "original" | "rescan" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // "" means "go by the camera time".
  const [pick, setPick] = useState<string>(photo.eventOverride ?? "");
  const note = statusNote(photo);
  const hasEvent = pick !== "" || byCamera !== null;
  const cameraName = byCamera ? events.find((e) => e.id === byCamera)?.name : null;

  async function run(action: GalleryAction, eventId?: string) {
    if (action === "delete" && !window.confirm("Delete this photo for good? This can't be undone.")) {
      return;
    }
    setBusy(action);
    setError(null);
    try {
      await moderateGalleryPhoto(photo.id, action, eventId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That didn't work.");
    } finally {
      setBusy(null);
    }
  }

  async function rescan() {
    setBusy("rescan");
    setError(null);
    try {
      await rescanGalleryFaces(photo.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That didn't work.");
    } finally {
      setBusy(null);
    }
  }

  const faces = faceNote(photo);

  async function openOriginal() {
    // Opened synchronously so a popup blocker sees a user gesture, then pointed
    // at the URL once the callable returns.
    const tab = window.open("", "_blank");
    setBusy("original");
    setError(null);
    try {
      const url = await getGalleryOriginalUrl(photo.id);
      if (tab) tab.location.href = url;
      else window.location.href = url;
    } catch (cause) {
      tab?.close();
      setError(cause instanceof Error ? cause.message : "Couldn't open the original.");
    } finally {
      setBusy(null);
    }
  }

  const actionClass =
    "font-sans text-[11.5px] font-medium text-deeptide underline underline-offset-2 disabled:opacity-40";

  return (
    <li className="flex flex-col overflow-hidden rounded-[10px] bg-white ring-1 ring-hairline/50">
      <div className="relative aspect-square bg-shell">
        {photo.thumbUrl ? (
          <a href={photo.displayUrl ?? photo.thumbUrl} target="_blank" rel="noreferrer">
            {/* eslint-disable-next-line @next/next/no-img-element -- token URLs from Storage */}
            <img
              src={photo.thumbUrl}
              alt=""
              loading="lazy"
              className={`h-full w-full object-cover ${photo.visible ? "" : "opacity-50"}`}
            />
          </a>
        ) : null}
        {photo.slideshow ? (
          <span className="absolute left-1.5 top-1.5 rounded-pill bg-warmgold px-1.5 py-0.5 font-sans text-[10px] font-medium text-foam">
            ★ Slideshow
          </span>
        ) : null}
        {note ? (
          <span className="absolute inset-x-0 bottom-0 bg-driftwood/75 px-2 py-1 font-sans text-[10.5px] text-foam">
            {note}
          </span>
        ) : null}
      </div>
      <div className="flex flex-1 flex-col gap-1 px-2.5 py-2">
        <p className="font-sans text-[11.5px] leading-snug text-driftwood">{caption}</p>
        {hint ? (
          <p className="font-sans text-[11px] leading-snug text-driftwood-faint">{hint}</p>
        ) : null}
        {faces ? (
          <p className="font-sans text-[11px] leading-snug text-driftwood-faint">
            {faces}
            {canManage && photo.visible && photo.faceStatus === "failed" ? (
              <>
                {" "}
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void rescan()}
                  className="font-medium text-deeptide underline underline-offset-2 disabled:opacity-40"
                >
                  Retry
                </button>
              </>
            ) : null}
          </p>
        ) : null}
        {error ? (
          <p className="font-sans text-[11px] leading-snug text-coral-ink">{error}</p>
        ) : null}
        <div className="mt-auto flex flex-wrap gap-x-2.5 gap-y-1 pt-1">
          {canManage && photo.status === "ready" ? (
            <select
              aria-label="Event"
              value={pick}
              disabled={busy !== null}
              onChange={(event) => {
                const next = event.target.value;
                setPick(next);
                // Re-placing a shown photo saves straight away; a waiting
                // one keeps the choice until Approve.
                if (photo.visible && next) void run("approve", next);
              }}
              className="mt-1 w-full rounded-[6px] border border-hairline bg-white px-1.5 py-1 font-sans text-[11.5px] text-driftwood"
            >
              <option value="" disabled={photo.eventOverride !== null}>
                {cameraName ? `By camera time: ${cameraName}` : "Pick the event…"}
              </option>
              {events.map((event) => (
                <option key={event.id} value={event.id}>
                  {event.name}
                </option>
              ))}
            </select>
          ) : null}
          {canManage && photo.status === "ready" ? (
            <>
              {photo.visible ? (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void run("hide")}
                  className={actionClass}
                >
                  Hide
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={busy !== null || !hasEvent || photo.duplicateOf !== null}
                    title={
                      photo.duplicateOf !== null
                        ? "Marked as a duplicate: hide it instead"
                        : hasEvent
                          ? undefined
                          : "Pick the event first"
                    }
                    onClick={() => void run("approve", pick || undefined)}
                    className={actionClass}
                  >
                    Approve
                  </button>
                  {!photo.reviewed ? (
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void run("hide")}
                      className={actionClass}
                    >
                      Leave out
                    </button>
                  ) : null}
                </>
              )}
              {photo.visible ? (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void run(photo.slideshow ? "unstar" : "star")}
                  className={actionClass}
                >
                  {photo.slideshow ? "Unstar" : "Star"}
                </button>
              ) : null}
            </>
          ) : null}
          {!canManage && photo.visible && photo.status === "ready" ? (
            <HidePhotoButton photoId={photo.id} label={`Hide photo · ${caption}`} />
          ) : null}
          {photo.status !== "rejected" ? (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void openOriginal()}
              className={actionClass}
            >
              Original
            </button>
          ) : null}
          {canManage ? (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void run("delete")}
              className={`${actionClass} text-coral-ink`}
            >
              Delete
            </button>
          ) : null}
        </div>
      </div>
    </li>
  );
}

/**
 * The gallery switch, the upload close date and the photographer link — all
 * three in `config/live`, all couple rank. The switch saves on its own; the
 * other two share a save bar, like the Schedule panel's times.
 */
function GallerySettings({
  config,
  overlay,
}: {
  config: WeddingConfig;
  overlay: WeddingOverlay | null;
}) {
  const printedClose = getWeddingConfig().photos?.uploadsCloseAt ?? "";
  const liveClose = config.photos?.uploadsCloseAt ?? printedClose;
  const initial = splitInstant(liveClose) ?? { date: "", time: "", offset: "+05:30" };

  const [open, setOpen] = useState(overlay?.galleryOpen === true);
  const [faces, setFaces] = useState(overlay?.faceSearchEnabled === true);
  const [toggling, setToggling] = useState<"gallery" | "faces" | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);

  const [saved, setSaved] = useState({
    date: initial.date,
    time: initial.time,
    url: overlay?.photographerGalleryUrl ?? "",
  });
  const [draft, setDraft] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState(false);

  const dirty =
    draft.date !== saved.date || draft.time !== saved.time || draft.url !== saved.url;

  async function toggle(which: "gallery" | "faces") {
    setToggling(which);
    setToggleError(null);
    try {
      if (which === "gallery") {
        await updateWeddingLive({ galleryOpen: !open });
        setOpen(!open);
      } else {
        await updateWeddingLive({ faceSearchEnabled: !faces });
        setFaces(!faces);
      }
    } catch (cause) {
      setToggleError(cause instanceof Error ? cause.message : "That didn't save.");
    } finally {
      setToggling(null);
    }
  }

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const close = joinInstant({ date: draft.date, time: draft.time, offset: initial.offset });
      const closeChanged = draft.date !== saved.date || draft.time !== saved.time;
      const printed = splitInstant(printedClose);
      await updateWeddingLive({
        // Back to the printed date clears the override, like a schedule row.
        ...(closeChanged
          ? {
              photoUploadsCloseAt:
                printed && printed.date === draft.date && printed.time === draft.time
                  ? null
                  : close,
            }
          : {}),
        ...(draft.url !== saved.url ? { photographerGalleryUrl: draft.url.trim() || null } : {}),
      });
      setSaved(draft);
      setJustSaved(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That didn't save.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-card bg-card px-4 py-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="font-sans text-[14px] font-medium text-driftwood">
            {open ? "Guests can see the gallery" : "The gallery is closed to guests"}
          </p>
          <p className="mt-0.5 font-sans text-[12px] leading-snug text-driftwood-soft">
            Guests can share photos even when the gallery is closed.
          </p>
          {toggleError ? (
            <p className="mt-1 font-sans text-[12px] text-coral-ink">{toggleError}</p>
          ) : null}
        </div>
        <button
          type="button"
          disabled={toggling !== null}
          onClick={() => void toggle("gallery")}
          className={`shrink-0 rounded-pill px-4 py-2 font-sans text-[13px] font-medium transition-colors disabled:opacity-50 ${
            open ? "border border-deeptide/30 text-deeptide" : "bg-deeptide text-foam"
          }`}
        >
          {toggling === "gallery" ? "Saving…" : open ? "Close it" : "Open it"}
        </button>
      </div>

      <div className="mt-4 flex items-start justify-between gap-4 border-t border-hairline/60 pt-4">
        <div>
          <p className="font-sans text-[14px] font-medium text-driftwood">
            {faces ? "Find my photos with a selfie is on" : "Find my photos with a selfie is off"}
          </p>
          <p className="mt-0.5 font-sans text-[12px] leading-snug text-driftwood-soft">
            Guests verify their number, agree to the consent note, then search with a selfie.
            Search only finds photos shown in the open gallery. Turning this on
            also checks photos already in the gallery.
          </p>
        </div>
        <button
          type="button"
          disabled={toggling !== null}
          onClick={() => void toggle("faces")}
          className={`shrink-0 rounded-pill px-4 py-2 font-sans text-[13px] font-medium transition-colors disabled:opacity-50 ${
            faces ? "border border-deeptide/30 text-deeptide" : "bg-deeptide text-foam"
          }`}
        >
          {toggling === "faces" ? "Saving…" : faces ? "Turn off" : "Turn on"}
        </button>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-2">
        <Field
          label="Sharing closes (date)"
          type="date"
          value={draft.date}
          onChange={(date) => {
            setDraft({ ...draft, date });
            setJustSaved(false);
          }}
        />
        <Field
          label="Time (India)"
          type="time"
          value={draft.time}
          onChange={(time) => {
            setDraft({ ...draft, time });
            setJustSaved(false);
          }}
        />
      </div>
      <div className="mt-2">
        <Field
          label="Photographer's gallery link (optional)"
          type="url"
          placeholder="https://"
          value={draft.url}
          onChange={(url) => {
            setDraft({ ...draft, url });
            setJustSaved(false);
          }}
        />
      </div>

      <SaveBar
        dirty={dirty}
        busy={busy}
        error={error}
        saved={justSaved}
        label="Save"
        onSave={() => void save()}
        onDiscard={() => setDraft(saved)}
      />
    </div>
  );
}

/**
 * The list the export script works from (functions/scripts/export-gallery.mjs).
 * Built here because this is where the live sections already exist: the script
 * only downloads, it never decides which event a photo belongs to.
 */
function downloadManifest(
  photos: GalleryPhoto[],
  events: WeddingConfig["events"],
  timeFormat: Intl.DateTimeFormat
) {
  const name = new Map<string, string>(events.map((event) => [event.id, event.name]));
  const header = [
    "photoId",
    "folder",
    "fileName",
    "capturedAt",
    "capturedAtOffset",
    "camera",
    "uploadedAt",
    "uploadedDuring",
    "status",
    "visible",
    "slideshow",
    "duplicateOf",
    "originalPath",
    "credit",
  ];
  const rows = photos
    .filter((photo) => photo.status !== "rejected" && photo.originalPath)
    .map((photo) => {
      const section = placeOf(photo, events) ?? UNCATEGORIZED;
      const folder = section === UNCATEGORIZED ? "Uncategorized" : (name.get(section) ?? section);
      // Name files by India wall-clock time, not UTC: the couple sort these
      // folders by name, and an 11:05 am photo must not read as 05:35.
      const instant = photo.capturedAt ?? photo.uploadedAt;
      const stamp = instant
        ? new Date(instant.getTime() + IST_OFFSET_MS).toISOString().slice(0, 19).replace(/[:T]/g, "-")
        : undefined;
      const fileName = `${stamp ?? "unknown"}_${photo.id.slice(-6)}.${extensionFor(photo.contentType)}`;
      const during = eventAt(photo.uploadedAt, events);
      return [
        photo.id,
        folder,
        fileName,
        photo.capturedAt?.toISOString() ?? "",
        photo.capturedAtOffset ?? "",
        [photo.camera?.make, photo.camera?.model].filter(Boolean).join(" "),
        photo.uploadedAt?.toISOString() ?? "",
        during ? (name.get(during) ?? during) : "",
        photo.status,
        String(photo.visible),
        String(photo.slideshow),
        photo.duplicateOf ?? "",
        photo.originalPath ?? "",
        // A guest chooses this text, and spreadsheets run cells that start with
        // =, +, - or @ as formulas.
        (photo.credit ?? "").replace(/^[=+\-@]/, "'$&"),
      ];
    });
  const csv = [header, ...rows]
    .map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(","))
    .join("\n");
  const blob = new Blob([csv], { type: "text/csv" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `gallery-${timeFormat.format(new Date()).replace(/[^\w]+/g, "-")}.csv`;
  link.click();
  URL.revokeObjectURL(link.href);
}

function extensionFor(contentType: string | null): string {
  switch (contentType) {
    case "image/png":
      return "png";
    case "image/heic":
      return "heic";
    case "image/heif":
      return "heif";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    default:
      return "jpg";
  }
}
