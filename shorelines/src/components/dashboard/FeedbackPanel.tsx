"use client";

import { useEffect, useState } from "react";
import { FEEDBACK_RATINGS } from "@/lib/feedback";
import { listFeedback, type FeedbackEntry } from "@/lib/firebase/feedback";
import { PanelNote } from "./panelKit";

/**
 * What guests thought of the app. Read-only, and without names: a guest is told
 * who reads this, not that their answer is matched to their reply.
 */

const DATE = new Intl.DateTimeFormat("en-IN", {
  day: "numeric",
  month: "short",
  timeZone: "Asia/Kolkata",
});

export function FeedbackPanel() {
  const [entries, setEntries] = useState<FeedbackEntry[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    listFeedback().then(setEntries, () => setFailed(true));
  }, []);

  if (failed) {
    return (
      <p className="mt-3 font-sans text-[13px] text-coral-ink">
        Couldn&apos;t load feedback. Check your connection and open this panel again.
      </p>
    );
  }
  if (!entries) {
    return (
      <p className="mt-3 font-sans text-[13px] text-driftwood-faint">Loading feedback…</p>
    );
  }
  if (entries.length === 0) {
    return (
      <p className="mt-4 rounded-card border border-dashed border-hairline-dashed px-3.5 py-4 font-sans text-[13px] text-driftwood-faint">
        No feedback yet. Guests are asked on Today, now that the wedding is over.
      </p>
    );
  }

  const outOf = FEEDBACK_RATINGS.length;
  const average = entries.reduce((sum, entry) => sum + entry.rating, 0) / entries.length;

  return (
    <div className="mt-3">
      <PanelNote>
        Seen by the couple and ARBriterrey. Names aren&apos;t shown, and a guest who sends
        again replaces their earlier answer.
      </PanelNote>
      <p className="mt-4 font-serif text-[22px] leading-snug text-tideline">
        {average.toFixed(1)} out of {outOf}, from {entries.length}{" "}
        {entries.length === 1 ? "guest" : "guests"}
      </p>
      <ul className="mt-3 flex flex-col gap-2">
        {entries.map((entry) => (
          <li key={entry.id} className="rounded-card bg-white p-3.5 ring-1 ring-hairline/50">
            <p className="flex justify-between gap-3 font-sans text-[12px] text-driftwood-soft">
              <span className="font-medium text-deeptide">
                {entry.rating} out of {outOf}
              </span>
              {entry.updatedAt && <span>{DATE.format(entry.updatedAt)}</span>}
            </p>
            {entry.comment && (
              <p className="mt-1.5 whitespace-pre-wrap break-words font-sans text-[13px] text-driftwood">
                {entry.comment}
              </p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
