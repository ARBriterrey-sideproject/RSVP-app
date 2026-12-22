/**
 * THREE LEVELS OF EMPHASIS for the guest screens (Today, Upcoming, Schedule).
 *
 * 1. Hero — "Up next" only, at most one per screen. Solid deep-teal fill, light
 *    text, the time set large. Nothing else on a screen competes with it.
 * 2. Card — dress code, weather, a schedule event. A light card on sand with a
 *    clear shadow (the cream card alone barely separates from the sand), and a
 *    coloured edge strip in the ceremony's own accent where it belongs to one.
 * 3. Plain — meals and secondary info. No box: rows with thin dividers.
 *
 * Spacing carries the grouping: `GROUP_GAP` between groups is wider than
 * `WITHIN_GAP` inside one, and each group opens with a small `SectionHeading`
 * (deeptide on sand, 5.4:1 — the faint driftwood eyebrow is only 2.6:1).
 * Wave dividers go between days only, never between cards.
 *
 * Identity tokens only (globals.css): deeptide, foam, card, hairline,
 * driftwood and the five ceremony accents. No new hues.
 */

import type { ElementType, ReactNode } from "react";
import { ACCENT_FILL } from "@/content/wedding";
import type { EventAccent } from "@/content/schema";

/** A soft two-layer shadow in driftwood (#33302b), not black. */
export const CARD_SHADOW =
  "shadow-[0_1px_2px_rgba(51,48,43,0.07),0_10px_24px_-12px_rgba(51,48,43,0.28)]";

/** Space between groups, and inside one. */
export const GROUP_GAP = "pt-9";
export const WITHIN_GAP = "gap-3";

export function HeroCard({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-level="hero"
      className={`relative overflow-hidden rounded-card bg-deeptide px-5 py-5 text-foam ${CARD_SHADOW} ${className}`}
    >
      {children}
    </div>
  );
}

export function Card({
  children,
  accent,
  className = "",
  as: Tag = "div",
  ...rest
}: {
  children: ReactNode;
  /** The ceremony's accent: draws the edge strip. */
  accent?: EventAccent;
  className?: string;
  as?: ElementType;
  [key: string]: unknown;
}) {
  return (
    <Tag
      data-level="card"
      className={`relative overflow-hidden rounded-card bg-card px-4 py-4 ${
        accent ? "pl-5" : ""
      } ${CARD_SHADOW} ${className}`}
      {...rest}
    >
      {accent ? <AccentStrip accent={accent} /> : null}
      {children}
    </Tag>
  );
}

/** The ceremony's coloured edge, down the card's left side. */
export function AccentStrip({ accent }: { accent: EventAccent }) {
  return (
    <span
      aria-hidden
      className={`absolute inset-y-0 left-0 w-[5px] ${ACCENT_FILL[accent]}`}
    />
  );
}

export function SectionHeading({
  children,
  className = "",
  as: Tag = "h2",
}: {
  children: ReactNode;
  className?: string;
  as?: ElementType;
}) {
  return (
    <Tag
      className={`mb-3 font-sans text-[10.5px] font-semibold uppercase leading-snug tracking-[0.24em] text-deeptide ${className}`}
    >
      {children}
    </Tag>
  );
}

/** Level 3: no box, just rows parted by thin rules. */
export function PlainList({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-level="plain"
      className={`flex flex-col divide-y divide-hairline/60 ${className}`}
    >
      {children}
    </div>
  );
}
