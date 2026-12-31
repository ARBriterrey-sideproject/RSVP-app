"use client";

/**
 * "How was this app?", on Today once the wedding is over. Five shells to rate
 * it, then room for a few words. The comment box waits for a rating, so a guest
 * scrolling past sees one row of shells and not a form.
 *
 * This is about the app, and ARBriterrey reads it too. A note meant only for
 * the couple belongs in "Leave a message" (/memories), which stays theirs.
 */

import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useTranslations } from "next-intl";
import { GROUP_GAP, SectionHeading } from "@/components/levels";
import { COUPLE } from "@/content/wedding";
import { FEEDBACK_COMMENT_MAX, FEEDBACK_RATINGS } from "@/lib/feedback";
import { getFirebase } from "@/lib/firebase/client";
import { getMyFeedback, submitFeedback } from "@/lib/firebase/feedback";
import { watchGuestSession } from "@/lib/firebase/guestSession";

type Status = "editing" | "sending" | "sent" | "failed";

/** A scallop: five lobes on a fan, with the ribs running down to the hinge. */
function Shell({ filled }: { filled: boolean }) {
  return (
    <svg
      viewBox="0 0 40 39"
      aria-hidden="true"
      className={`h-10 w-10 transition-colors duration-200 motion-reduce:transition-none ${
        filled ? "text-coral" : "text-card"
      }`}
    >
      <path
        d="M3.5 20A6 6 0 0 1 7 10.5 6 6 0 0 1 15 4.8a6 6 0 0 1 10 0 6 6 0 0 1 8 5.7 6 6 0 0 1 3.5 9.5C35 27 29 31 25 33l2 4H13l2-4C11 31 5 27 3.5 20Z"
        fill="currentColor"
        stroke="var(--color-coral-ink)"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path
        d="M18 31.5 8.5 13.5M19.3 31 15.6 8M20.7 31l3.7-23M22 31.5l9.5-18"
        fill="none"
        stroke={filled ? "var(--color-foam)" : "var(--color-coral-ink)"}
        strokeOpacity={filled ? 0.85 : 0.4}
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function FeedbackSection() {
  const t = useTranslations("today.feedback");
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState("");
  const [status, setStatus] = useState<Status>("editing");
  // Set once they tap a shell, so a slow read never lands on top of a new answer.
  const touched = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const couple = `${COUPLE.partnerB} & ${COUPLE.partnerA}`;

  // A guest who already sent theirs comes back to it, not to an empty row.
  useEffect(() => {
    let live = true;
    const { auth } = getFirebase();
    const stop = watchGuestSession(auth, (user) => {
      if (!user) return;
      getMyFeedback(user.uid)
        .then((mine) => {
          if (!live || !mine || touched.current) return;
          setRating(mine.rating);
          setComment(mine.comment);
          setStatus("sent");
        })
        // Offline, or no entry to read: the empty form is the right answer.
        .catch(() => {});
    });
    return () => {
      live = false;
      stop();
    };
  }, []);

  async function send(event: React.FormEvent) {
    event.preventDefault();
    if (rating === 0 || status === "sending") return;
    setStatus("sending");
    try {
      await submitFeedback({ rating, comment: comment.trim() });
      setStatus("sent");
    } catch {
      setStatus("failed");
    }
  }

  // "Change it" disappears as it is pressed, so hand focus to the shell they chose.
  function reopen() {
    flushSync(() => setStatus("editing"));
    form.current?.querySelector<HTMLInputElement>("input:checked")?.focus();
  }

  const sent = status === "sent";
  const sending = status === "sending";

  return (
    <section className={`px-6 ${GROUP_GAP}`}>
      <SectionHeading>{t("title")}</SectionHeading>
      <form ref={form} onSubmit={send} className="mt-3">
        <fieldset disabled={sent || sending} className="min-w-0">
          <legend className="sr-only">{t("title")}</legend>
          <div className="-ml-1 flex items-center gap-1.5">
            {FEEDBACK_RATINGS.map((value) => (
              <label
                key={value}
                className={`relative rounded-xl p-1 has-focus-visible:outline-2 has-focus-visible:outline-deeptide ${
                  sent || sending ? "" : "cursor-pointer active:scale-95"
                }`}
              >
                <input
                  type="radio"
                  name="feedback-rating"
                  value={value}
                  checked={rating === value}
                  onChange={() => {
                    touched.current = true;
                    setRating(value);
                    setStatus("editing");
                  }}
                  className="sr-only"
                />
                <Shell filled={value <= rating} />
                <span className="sr-only">
                  {t("shell", { rating: value, label: t(`ratings.r${value}`) })}
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <p
          aria-hidden="true"
          className={`mt-1.5 ${
            rating > 0
              ? "font-serif text-[19px] leading-snug text-tideline"
              : "font-sans text-[13px] text-driftwood-soft"
          }`}
        >
          {rating > 0 ? t(`ratings.r${rating}`) : t("intro")}
        </p>

        {rating > 0 && !sent && (
          <div className="mt-3">
            <label
              htmlFor="feedback-comment"
              className="block font-sans text-[13px] text-driftwood-soft"
            >
              {t("comment")}
            </label>
            <textarea
              id="feedback-comment"
              value={comment}
              onChange={(event) => setComment(event.target.value)}
              maxLength={FEEDBACK_COMMENT_MAX}
              rows={3}
              disabled={sending}
              className="mt-1.5 w-full resize-none rounded-2xl border border-driftwood/[0.14] bg-foam px-4 py-3 font-sans text-base leading-snug text-driftwood outline-none focus:border-deeptide/60"
            />
            <button
              type="submit"
              disabled={sending}
              className="mt-3 rounded-full bg-deeptide px-6 py-3 font-sans text-sm font-medium text-sand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-deeptide disabled:opacity-50"
            >
              {sending ? t("sending") : t("send")}
            </button>
            <p className="mt-3 font-sans text-[12px] text-driftwood-soft">
              {t("privacy", { couple })}
            </p>
          </div>
        )}

        <div role="status">
          {status === "failed" && (
            <p className="mt-2 font-sans text-[13px] text-coral-ink">{t("failed")}</p>
          )}
          {sent && (
            <p className="mt-1 font-sans text-[13px] text-driftwood-soft">
              {t("sent")}{" "}
              <button
                type="button"
                onClick={reopen}
                className="py-2 font-medium text-deeptide underline underline-offset-4"
              >
                {t("change")}
              </button>
            </p>
          )}
        </div>
      </form>
    </section>
  );
}
