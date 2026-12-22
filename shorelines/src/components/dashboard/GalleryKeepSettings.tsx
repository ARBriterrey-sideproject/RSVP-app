"use client";

/**
 * How long the gallery stays up. Three months after the wedding is included;
 * longer is a paid extension, so only an admin can move the date (the server
 * refuses everyone else). Couple rank sees it.
 *
 * After the date guests can't open the gallery, search or download. Nothing
 * is deleted by the date alone — that is functions/scripts/purge-gallery.mjs,
 * run by hand once the albums have been handed over.
 */

import { useState } from "react";
import type { WeddingConfig } from "@/content/schema";
import { galleryKeepUntil } from "@/content/wedding";
import { updateWeddingLive } from "@/lib/firebase/liveConfig";
import { useStaffAuth } from "./StaffAuthProvider";

function formatDay(day: string): string {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date(`${day}T12:00:00+05:30`));
}

export function GalleryKeepSettings({ config }: { config: WeddingConfig }) {
  const { state } = useStaffAuth();
  const isAdmin = state.status === "ready" && state.role === "admin";
  const [saved, setSaved] = useState(galleryKeepUntil(config) ?? "");
  const [draft, setDraft] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await updateWeddingLive({ galleryKeepUntil: draft });
      setSaved(draft);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That didn't save.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-card bg-card px-4 py-4">
      <p className="font-sans text-[14px] font-medium text-driftwood">
        {saved ? `Photos stay up until ${formatDay(saved)}` : "No end date set"}
      </p>
      <p className="mt-0.5 font-sans text-[12px] leading-snug text-driftwood-soft">
        Three months after the wedding is included. After that day guests can no
        longer open the gallery or download, so collect your albums before then.
        Keeping it longer is a paid extension.
      </p>
      {isAdmin ? (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <label className="font-sans text-[12px] text-driftwood">
            Last day{" "}
            <input
              type="date"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              className="ml-1 rounded-[8px] border border-hairline bg-white px-2 py-1.5 font-sans text-[13px] text-driftwood"
            />
          </label>
          <button
            type="button"
            disabled={busy || !draft || draft === saved}
            onClick={() => void save()}
            className="rounded-pill bg-deeptide px-4 py-2 font-sans text-[13px] font-medium text-foam disabled:opacity-50"
          >
            {busy ? "Saving…" : "Save date"}
          </button>
        </div>
      ) : null}
      {error ? <p className="mt-2 font-sans text-[12px] text-coral-ink">{error}</p> : null}
    </div>
  );
}
