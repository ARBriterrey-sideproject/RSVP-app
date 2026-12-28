"use client";

import { useEffect, useMemo, useState } from "react";
import { onSnapshot } from "firebase/firestore";
import { getFirebase } from "@/lib/firebase/client";
import {
  MAX_POLL_OPTIONS,
  MIN_POLL_OPTIONS,
  decidePollSuggestion,
  pollSuggestionFromDoc,
  suggestionsQuery,
  type PollSuggestion,
} from "@/lib/firebase/pollSuggestions";
import type { EventId, WeddingConfig } from "@/content/schema";
import { Field } from "./panelKit";

/**
 * Polls guests have suggested from /polls. "Add as poll" writes an ordinary
 * scheduled poll (default close rules, editable after) that opens when its
 * event starts; "Decline" just files it away. Either can tidy the wording
 * first. See "Guest poll suggestions" in functions/src/index.ts.
 */

function SuggestionRow({
  suggestion,
  config,
}: {
  suggestion: PollSuggestion;
  config: WeddingConfig;
}) {
  const [question, setQuestion] = useState(suggestion.question);
  const [options, setOptions] = useState(suggestion.options);
  const [eventId, setEventId] = useState<EventId>(suggestion.eventId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trimmed = options.map((o) => o.trim()).filter(Boolean);
  const canAdd = question.trim().length > 0 && trimmed.length >= MIN_POLL_OPTIONS;

  async function decide(decision: "approve" | "decline") {
    setBusy(true);
    setError(null);
    try {
      await decidePollSuggestion(
        suggestion.id,
        decision,
        decision === "approve" ? { question: question.trim(), options: trimmed, eventId } : undefined
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That didn't save.");
      setBusy(false);
    }
  }

  return (
    <div data-testid="poll-suggestion" className="rounded-card bg-white p-3.5 ring-1 ring-hairline/50">
      <p className="font-sans text-[11.5px] text-driftwood-faint">
        From {suggestion.authorName ?? "a guest"}
        {suggestion.createdAt
          ? ` · ${suggestion.createdAt.toDate().toLocaleString("en-IN", {
              timeZone: "Asia/Kolkata",
              day: "numeric",
              month: "short",
              hour: "numeric",
              minute: "2-digit",
            })}`
          : ""}
      </p>
      <div className="mt-2.5 flex flex-col gap-2.5">
        <label className="block rounded-card bg-card px-3.5 py-2.5">
          <span className="block font-sans text-[10px] uppercase tracking-[0.16em] text-driftwood-faint">
            Event
          </span>
          <select
            value={eventId}
            onChange={(event) => setEventId(event.target.value as EventId)}
            className="mt-1 w-full bg-transparent font-sans text-[15px] leading-snug text-driftwood outline-none"
          >
            {config.events.map((event) => (
              <option key={event.id} value={event.id}>
                {event.name}
              </option>
            ))}
          </select>
        </label>
        <Field label="Question" value={question} onChange={setQuestion} />
        {options.map((option, i) => (
          <div key={i} className="flex items-center gap-2">
            <div className="flex-1">
              <Field
                label={`Choice ${i + 1}`}
                value={option}
                onChange={(value) =>
                  setOptions((prev) => prev.map((o, idx) => (idx === i ? value : o)))
                }
              />
            </div>
            {options.length > MIN_POLL_OPTIONS ? (
              <button
                type="button"
                onClick={() => setOptions((prev) => prev.filter((_, idx) => idx !== i))}
                className="shrink-0 font-sans text-[11px] text-driftwood-faint underline underline-offset-4"
              >
                Remove
              </button>
            ) : null}
          </div>
        ))}
        {options.length < MAX_POLL_OPTIONS ? (
          <button
            type="button"
            onClick={() => setOptions((prev) => [...prev, ""])}
            className="self-start font-sans text-[12px] font-medium text-deeptide underline underline-offset-4"
          >
            Add choice
          </button>
        ) : null}
      </div>

      {error ? <p className="mt-2 font-sans text-[12px] text-coral-ink">{error}</p> : null}

      <div className="mt-3 flex items-center gap-4 border-t border-hairline/60 pt-2.5">
        <button
          type="button"
          disabled={busy || !canAdd}
          onClick={() => void decide("approve")}
          className="rounded-pill bg-coral px-4 py-2 font-sans text-[13px] font-medium text-foam transition-colors hover:bg-coral-deep disabled:opacity-40"
        >
          Add as poll
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void decide("decline")}
          className="font-sans text-[12px] text-driftwood-soft underline underline-offset-4 disabled:opacity-40"
        >
          Decline
        </button>
      </div>
    </div>
  );
}

export function PollSuggestionsQueue({ config }: { config: WeddingConfig }) {
  const [suggestions, setSuggestions] = useState<PollSuggestion[] | null>(null);

  useEffect(() => {
    const { db } = getFirebase();
    return onSnapshot(
      suggestionsQuery(db),
      (snap) => setSuggestions(snap.docs.map((d) => pollSuggestionFromDoc(d))),
      () => setSuggestions([])
    );
  }, []);

  const pending = useMemo(
    () => (suggestions ?? []).filter((s) => s.status === "pending"),
    [suggestions]
  );
  const decided = (suggestions?.length ?? 0) - pending.length;

  if (suggestions === null) return null;

  return (
    <div className="mt-4 flex flex-col gap-2.5">
      <p className="font-sans text-[10px] uppercase tracking-[0.16em] text-driftwood-faint">
        Suggested by guests{pending.length > 0 ? ` · ${pending.length} waiting` : ""}
      </p>
      {pending.length === 0 ? (
        <p className="rounded-card border border-dashed border-hairline-dashed px-3.5 py-3 font-sans text-[12.5px] text-driftwood-faint">
          No suggestions waiting. Guests can suggest a poll from the Polls page.
          {decided > 0 ? ` ${decided} already dealt with.` : ""}
        </p>
      ) : (
        pending.map((s) => <SuggestionRow key={s.id} suggestion={s} config={config} />)
      )}
    </div>
  );
}
