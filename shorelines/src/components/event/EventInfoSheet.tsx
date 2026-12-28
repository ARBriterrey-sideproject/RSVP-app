"use client";

import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useTranslations } from "next-intl";

import { EventInfoPanel } from "@/components/event/EventInfoPanel";
import { eventInfoCopy } from "@/i18n/weddingCopy";
import type { WeddingEvent } from "@/content/wedding";

/**
 * The full briefing, expanding in place under an event card on /schedule.
 *
 * In place rather than a modal: the schedule is a vertical timeline a guest
 * scrolls, and a dialog would tear them out of it to read three paragraphs.
 * Expanding keeps the day around the answer.
 *
 * `tone` exists because the wedding's card is the one that isn't sand — it sits
 * on a teal→gold gradient in `text-foam`, where `text-coral-ink` is unreadable.
 * `onDark` recolours the trigger AND lays the panel on its own light surface,
 * rather than threading a tone through every heading and paragraph inside
 * `EventInfoPanel`: the panel keeps one set of colours it is legible in, and
 * the card supplies a background it can be legible on.
 */
export function EventInfoSheet({
  event,
  label,
  tone = "light",
}: {
  event: WeddingEvent;
  label: string;
  tone?: "light" | "onDark";
}) {
  const t = useTranslations("wedding");
  const tInfo = useTranslations("eventInfo");
  const [open, setOpen] = useState(false);

  const info = eventInfoCopy(t, event);
  if (!info) return null;

  const onDark = tone === "onDark";

  return (
    <div className="relative mt-2">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className={`font-sans text-[11.5px] font-medium underline underline-offset-2 ${
          onDark ? "text-foam/90" : "text-coral-ink"
        }`}
      >
        {open ? tInfo("close") : label}
      </button>
      <AnimatePresence initial={false}>
        {open ? (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.24, ease: [0.4, 0, 0.2, 1] }}
            className="overflow-hidden"
          >
            <div
              className={
                onDark
                  ? "mt-3 rounded-card bg-card/95 p-3.5"
                  : "mt-3 border-t border-hairline pt-3.5"
              }
            >
              <EventInfoPanel info={info} eventName={event.name} />
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
