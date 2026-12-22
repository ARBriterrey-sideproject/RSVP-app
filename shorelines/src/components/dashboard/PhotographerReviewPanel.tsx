"use client";

/**
 * The dashboard's entry to /dashboard/review: the counters, and the way in.
 * The review itself is a full page — bursts of frames need the width.
 */

import { useEffect, useState } from "react";
import { fetchReviewCounts, type ReviewCounts } from "@/lib/firebase/officialShots";
import { useStaffAuth } from "./StaffAuthProvider";
import { PanelNote } from "./panelKit";
import { ReviewCounters } from "./PhotographerReview";

export function PhotographerReviewPanel() {
  const { state } = useStaffAuth();
  const photographer = state.status === "ready" && state.role === "photographer";
  const missing = photographer && !state.hasCamera;
  const [counts, setCounts] = useState<ReviewCounts | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (missing) return;
    fetchReviewCounts().then(setCounts, (cause: Error) =>
      setError(cause.message || "Couldn't load the counts."),
    );
  }, [missing]);

  return (
    <div className="flex flex-col gap-3">
      {photographer && (
        <a
          href="/dashboard/camera"
          className="inline-flex min-h-11 items-center self-start rounded-pill bg-deeptide px-4 text-sm text-foam focus-visible:outline-coral"
        >
          Connect your camera
        </a>
      )}
      {missing ? (
        <PanelNote>Ask the organisers to add your camera.</PanelNote>
      ) : (
        <>
          <PanelNote>
            The laptop sends previews for review. You can rescue shots the relay set aside,
            undo decisions and restore photos from the Bin. Only approved shots reach the gallery.
          </PanelNote>
          {error ? (
            <p className="font-sans text-[13px] text-coral-ink">{error}</p>
          ) : (
            <ReviewCounters counts={counts} />
          )}
          <a
            href="/dashboard/review"
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-h-11 items-center self-start rounded-pill bg-deeptide px-4 py-2 font-sans text-[13px] font-medium text-foam"
          >
            Open the review screen ↗
          </a>
        </>
      )}
    </div>
  );
}
