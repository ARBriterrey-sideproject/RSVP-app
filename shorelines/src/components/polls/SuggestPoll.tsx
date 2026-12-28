"use client";

/**
 * "Suggest a poll" on /polls. A guest can't publish a poll, only send one in:
 * it waits in `pollSuggestions` until staff add it from the dashboard (where
 * it becomes an ordinary scheduled poll) or decline it. The guest sees the
 * status of their own suggestions below the button.
 */

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { FirebaseError } from "firebase/app";
import { onSnapshot } from "firebase/firestore";
import { getFirebase } from "@/lib/firebase/client";
import {
  MAX_POLL_OPTIONS,
  MAX_POLL_OPTION_LEN,
  MAX_POLL_QUESTION_LEN,
  MIN_POLL_OPTIONS,
  mySuggestionsQuery,
  pollSuggestionFromDoc,
  suggestPoll,
  type PollSuggestion,
} from "@/lib/firebase/pollSuggestions";
import type { EventId } from "@/content/schema";

export interface SuggestEventInfo {
  id: EventId;
  name: string;
  endsAt: string;
}

const INPUT =
  "w-full rounded-2xl border border-driftwood/[0.14] bg-sand px-4 py-2.5 font-sans text-base text-driftwood outline-none focus:border-deeptide/40";

const SERVER_ERRORS: Record<string, "profanity" | "slowDown" | "limit" | "eventOver"> = {
  profanity: "profanity",
  slow_down: "slowDown",
  limit: "limit",
  event_over: "eventOver",
  event_hidden: "eventOver",
};

export function SuggestPoll({
  uid,
  canSuggest,
  events,
  joinHref,
}: {
  uid: string | null;
  canSuggest: boolean;
  events: SuggestEventInfo[];
  joinHref: string;
}) {
  const t = useTranslations("polls.suggest");
  const [now] = useState(() => Date.now());
  const open = useMemo(() => events.filter((e) => Date.parse(e.endsAt) > now), [events, now]);

  const [editing, setEditing] = useState(false);
  const [eventId, setEventId] = useState<EventId | "">(open[0]?.id ?? "");
  const [question, setQuestion] = useState("");
  const [options, setOptions] = useState<string[]>(["", ""]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [mine, setMine] = useState<PollSuggestion[]>([]);

  useEffect(() => {
    if (!canSuggest || !uid) return;
    const { db } = getFirebase();
    return onSnapshot(
      mySuggestionsQuery(db, uid),
      (snap) => setMine(snap.docs.map((d) => pollSuggestionFromDoc(d))),
      () => setMine([])
    );
  }, [canSuggest, uid]);

  const sortedMine = useMemo(
    () =>
      [...mine].sort(
        (a, b) =>
          (b.createdAt?.toMillis() ?? Number.MAX_SAFE_INTEGER) -
          (a.createdAt?.toMillis() ?? Number.MAX_SAFE_INTEGER)
      ),
    [mine]
  );
  const eventNames = useMemo(() => new Map(events.map((e) => [e.id, e.name])), [events]);

  if (open.length === 0 && mine.length === 0) return null;

  const trimmed = options.map((o) => o.trim()).filter(Boolean);
  const canSend =
    eventId !== "" && question.trim().length > 0 && trimmed.length >= MIN_POLL_OPTIONS && !sending;

  async function handleSend() {
    if (!canSend) return;
    const folded = trimmed.map((o) => o.toLocaleLowerCase());
    if (new Set(folded).size !== folded.length) {
      setError(t("duplicate"));
      return;
    }
    setSending(true);
    setError(null);
    try {
      await suggestPoll(question.trim(), trimmed, eventId);
      setQuestion("");
      setOptions(["", ""]);
      setEditing(false);
      setSent(true);
    } catch (cause) {
      const code = cause instanceof FirebaseError ? SERVER_ERRORS[cause.message] : undefined;
      setError(t(code ?? "failed"));
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="mb-5">
      {!canSuggest ? (
        open.length > 0 ? (
          <p className="font-sans text-[12.5px] text-driftwood-soft">
            {t("signIn")}{" "}
            <Link href={joinHref} className="font-medium text-coral-ink underline underline-offset-4">
              {t("signInLink")}
            </Link>
          </p>
        ) : null
      ) : editing ? (
        <div className="rounded-card border border-driftwood/[0.08] bg-foam px-5 py-4.5">
          <p className="font-sans text-[14.5px] font-medium text-driftwood">{t("title")}</p>
          <p className="mt-1 font-sans text-[12.5px] leading-[1.5] text-driftwood-soft">
            {t("intro")}
          </p>

          <div className="mt-3.5 flex flex-col gap-3">
            <label className="block">
              <span className="mb-1 block font-sans text-[10px] uppercase tracking-[0.16em] text-driftwood-faint">
                {t("event")}
              </span>
              <select
                value={eventId}
                onChange={(e) => setEventId(e.target.value as EventId)}
                className={INPUT}
              >
                {open.map((event) => (
                  <option key={event.id} value={event.id}>
                    {event.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="block">
              <span className="mb-1 block font-sans text-[10px] uppercase tracking-[0.16em] text-driftwood-faint">
                {t("question")}
              </span>
              <input
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                maxLength={MAX_POLL_QUESTION_LEN}
                placeholder={t("questionPlaceholder")}
                className={INPUT}
              />
            </label>

            {options.map((option, i) => (
              <div key={i} className="flex items-end gap-2">
                <label className="block flex-1">
                  <span className="mb-1 block font-sans text-[10px] uppercase tracking-[0.16em] text-driftwood-faint">
                    {t("choice", { n: i + 1 })}
                  </span>
                  <input
                    value={option}
                    onChange={(e) =>
                      setOptions((prev) => prev.map((o, idx) => (idx === i ? e.target.value : o)))
                    }
                    maxLength={MAX_POLL_OPTION_LEN}
                    className={INPUT}
                  />
                </label>
                {options.length > MIN_POLL_OPTIONS ? (
                  <button
                    type="button"
                    onClick={() => setOptions((prev) => prev.filter((_, idx) => idx !== i))}
                    className="pb-3 font-sans text-[11.5px] text-driftwood-faint underline underline-offset-4"
                  >
                    {t("remove")}
                  </button>
                ) : null}
              </div>
            ))}
            {options.length < MAX_POLL_OPTIONS ? (
              <button
                type="button"
                onClick={() => setOptions((prev) => [...prev, ""])}
                className="self-start font-sans text-[12.5px] font-medium text-deeptide underline underline-offset-4"
              >
                {t("addChoice")}
              </button>
            ) : null}
          </div>

          {error ? <p className="mt-3 font-sans text-[12px] text-coral-ink">{error}</p> : null}

          <div className="mt-4 flex items-center gap-4">
            <button
              type="button"
              disabled={!canSend}
              onClick={() => void handleSend()}
              className="rounded-pill bg-coral px-5 py-2.5 font-sans text-[14px] font-medium text-foam transition-colors hover:bg-coral-deep disabled:opacity-40"
            >
              {sending ? t("sending") : t("send")}
            </button>
            <button
              type="button"
              onClick={() => {
                setEditing(false);
                setError(null);
              }}
              className="font-sans text-[12.5px] text-driftwood-faint underline underline-offset-4"
            >
              {t("cancel")}
            </button>
          </div>
        </div>
      ) : open.length > 0 ? (
        <button
          type="button"
          onClick={() => {
            setEditing(true);
            setSent(false);
            if (!open.some((e) => e.id === eventId)) setEventId(open[0].id);
          }}
          className="w-full rounded-pill border border-deeptide/30 px-4 py-2.5 font-sans text-[13.5px] font-medium text-deeptide"
        >
          {t("button")}
        </button>
      ) : null}

      {sent && !editing ? (
        <p className="mt-2 font-sans text-[12.5px] text-driftwood-soft">{t("thanks")}</p>
      ) : null}

      {canSuggest && sortedMine.length > 0 ? (
        <div className="mt-4">
          <p className="font-sans text-[9.5px] font-semibold uppercase tracking-[0.28em] text-driftwood-faint">
            {t("mine")}
          </p>
          <ul className="mt-2 flex flex-col divide-y divide-driftwood/[0.08]">
            {sortedMine.map((s) => (
              <li key={s.id} className="py-2.5">
                <p className="font-sans text-[13.5px] leading-snug text-driftwood">{s.question}</p>
                <p className="mt-0.5 font-sans text-[11.5px] text-driftwood-faint">
                  {[eventNames.get(s.eventId), t(s.status)].filter(Boolean).join(" · ")}
                </p>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
