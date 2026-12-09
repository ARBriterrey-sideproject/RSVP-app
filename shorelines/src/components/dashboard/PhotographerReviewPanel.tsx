"use client";

/**
 * The dashboard's entry to /dashboard/review: the counters, and the way in.
 * The review itself is a full page — bursts of frames need the width.
 */

import { useEffect, useState } from "react";
import { fetchReviewCounts, type ReviewCounts } from "@/lib/firebase/officialShots";
import { PanelNote } from "./panelKit";
import { ReviewCounters } from "./PhotographerReview";

export function PhotographerReviewPanel() {
  const [counts, setCounts] = useState<ReviewCounts | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchReviewCounts().then(setCounts, (cause: Error) =>
      setError(cause.message || "Couldn't load the counts.")
    );
  }, []);

  return (
    <div className="flex flex-col gap-3">
      <PanelNote>
        The photographers&apos; cameras send every shot to the laptop at the venue.
        It sends a preview here of each shot worth looking at, and keeps the ones
        it culls (soft, badly exposed) to itself — you can rescue any of them.
        Nothing reaches the gallery until it is approved, and nothing is thrown
        away unless someone bins it; the Bin can be restored, and every decision
        can be undone.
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
        className="self-start rounded-pill bg-deeptide px-4 py-2 font-sans text-[13px] font-medium text-foam"
      >
        Open the review screen ↗
      </a>
    </div>
  );
}
