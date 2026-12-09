/**
 * The dress code as colour, shared by every screen that names one.
 *
 * Lifted out of the landing's `DayCard` so the schedule, Today and the
 * pre-wedding Upcoming screen show the same swatch and the same named palette
 * instead of the dress code as bare words. No `"use client"` and no hooks: it
 * is plain markup and CSS, so it renders unchanged inside the server-rendered
 * landing (which must stay at two client islands) and inside the client
 * screens. Callers resolve the strings — `colourName(t, c.name)`, the two
 * disclosure labels — and pass them in, because a server caller and a client
 * caller get their translator from different places.
 *
 * The disclosure is a native `<details>`, so it opens with no JS.
 */

import type { DressColour, WeddingEvent } from "@/content/wedding";

interface DressColoursProps {
  /** The event's `dressPalette`; empty/absent falls back to a plain dress-code row. */
  palette: DressColour[] | undefined;
  accent: WeddingEvent["accent"];
  /** The translated dress-code line, e.g. "Pastel formals". */
  dressCode: string;
  /** Translated colour name for one palette entry. */
  colourLabel: (name: string) => string;
  seeLabel: string;
  hideLabel: string;
  /** Start expanded — for Today, where the guest is dressing right now. */
  defaultOpen?: boolean;
  /** Light text and hairlines, for use on the deep-teal wedding card. */
  onDark?: boolean;
  className?: string;
}

export function DressColours({
  palette,
  accent,
  dressCode,
  colourLabel,
  seeLabel,
  hideLabel,
  defaultOpen = false,
  onDark = false,
  className = "",
}: DressColoursProps) {
  const colours = palette ?? [];
  const textMain = onDark ? "text-foam" : "text-driftwood";
  const textSoft = onDark ? "text-foam/85" : "text-driftwood-soft";
  const textAction = onDark ? "text-foam" : "text-deeptide";

  const row = (
    <>
      <DressSwatch palette={colours} accent={accent} />
      <p
        className={`min-w-0 flex-1 font-sans text-sm leading-snug ${textSoft}`}
      >
        {dressCode}
      </p>
    </>
  );

  if (colours.length === 0) {
    return <div className={`flex items-center gap-3 ${className}`}>{row}</div>;
  }

  return (
    <details className={`group ${className}`} open={defaultOpen}>
      <summary className="flex cursor-pointer list-none items-center gap-3 [&::-webkit-details-marker]:hidden">
        {row}
        <span
          className={`flex flex-none items-center gap-1 font-sans text-xs font-medium ${textAction}`}
        >
          <span className="group-open:hidden">{seeLabel}</span>
          <span className="hidden group-open:inline">{hideLabel}</span>
          <svg
            aria-hidden
            viewBox="0 0 12 12"
            className="size-3 transition-transform group-open:rotate-180"
          >
            <path
              d="M2.5 4.5 6 8l3.5-3.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      </summary>
      <ul
        className={`animate-fade-in mt-3 grid grid-cols-2 gap-x-3 gap-y-2 border-t pt-3 ${
          onDark ? "border-white/25" : "border-hairline/50"
        }`}
      >
        {colours.map((c) => (
          <li key={c.hex} className="flex items-center gap-2">
            <span
              aria-hidden
              className="size-5 flex-none rounded-full shadow-[inset_0_0_0_1px_rgba(51,48,43,0.12)]"
              style={{ background: c.hex }}
            />
            <span className={`font-sans text-sm leading-snug ${textMain}`}>
              {colourLabel(c.name)}
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}

/**
 * A pill whose colours slowly drift into one another, like light moving over
 * fabric. Pure CSS: a static gradient of the whole palette underneath and
 * three soft blobs on top on the `animate-swatch` keyframes. With reduced
 * motion the blobs hold still and the gradient alone carries it.
 *
 * Decorative (`aria-hidden`): the dress-code text beside it says the same
 * thing in words. An event with no `dressPalette` falls back to its accent.
 */
export function DressSwatch({
  palette,
  accent,
}: {
  palette: DressColour[];
  accent: WeddingEvent["accent"];
}) {
  const colours =
    palette.length > 0 ? palette.map((c) => c.hex) : [`var(--color-${accent})`];
  const base =
    colours.length > 1
      ? `linear-gradient(110deg, ${colours.join(", ")})`
      : colours[0];
  // Three blobs, spread across the palette so a five-colour code doesn't
  // just animate its first three.
  const blobs = [0, 1, 2].map(
    (i) => colours[Math.round((i * (colours.length - 1)) / 2)]
  );

  return (
    <span
      aria-hidden
      className="relative h-7 w-[72px] flex-none overflow-hidden rounded-full shadow-[inset_0_0_0_1px_rgba(51,48,43,0.08)]"
      style={{ background: base }}
    >
      {blobs.map((colour, i) => (
        <span
          key={i}
          className="animate-swatch absolute -top-1 size-9 rounded-full blur-[5px]"
          style={{
            left: `${i * 32 - 8}%`,
            background: `radial-gradient(circle, ${colour} 0%, transparent 70%)`,
            animationDelay: `${i * -3.2}s`,
            animationDuration: `${9 + i * 2}s`,
          }}
        />
      ))}
    </span>
  );
}
