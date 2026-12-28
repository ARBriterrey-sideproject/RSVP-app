import { useTranslations } from "next-intl";

import type { EventInfoCopy } from "@/i18n/weddingCopy";

/**
 * One event's briefing, rendered in full.
 *
 * Presentation only — no state, no open/close. Both the schedule sheet and any
 * future surface render this, so the section order and the glyphs are decided
 * once here rather than per call site.
 *
 * The section glyphs are constants rather than config: they read identically
 * for all six events ("what to wear" is always 👗), so putting them on each
 * event would be six chances to drift. The per-event glyph — 💍, 🕉️ — is the
 * one that varies, and that one is config.
 */
const GLYPH = {
  timing: "⏰",
  rituals: "🪔",
  dress: "👗",
  etiquette: "🙏",
  tip: "✋",
  expect: "🎉",
} as const;

export function EventInfoPanel({
  info,
  eventName,
}: {
  info: EventInfoCopy;
  eventName: string;
}) {
  const t = useTranslations("eventInfo");

  return (
    <div className="flex flex-col gap-4">
      <Section glyph={info.emoji} heading={t("about")} body={info.about} />
      {info.timing ? (
        <Section glyph={GLYPH.timing} heading={t("timing")} body={info.timing} />
      ) : null}
      {info.rituals && info.rituals.length > 0 ? (
        <div>
          <Heading glyph={GLYPH.rituals} text={t("rituals")} />
          <ul className="mt-1.5 flex flex-col gap-2">
            {info.rituals.map((ritual) => (
              <li
                key={ritual.name}
                className="font-sans text-[13px] leading-[1.6] text-driftwood-soft"
              >
                <span className="font-medium text-driftwood">{ritual.name}</span>
                {" — "}
                {ritual.body}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <Section glyph={GLYPH.dress} heading={t("dress")} body={info.dress} />
      {info.tip ? (
        <Section glyph={GLYPH.tip} heading={t("tip")} body={info.tip} />
      ) : null}
      {info.etiquette ? (
        <Section
          glyph={GLYPH.etiquette}
          heading={t("etiquette")}
          body={info.etiquette}
        />
      ) : null}
      <Section glyph={GLYPH.expect} heading={t("expect")} body={info.expect} />
      <span className="sr-only">{eventName}</span>
    </div>
  );
}

function Heading({ glyph, text }: { glyph: string; text: string }) {
  return (
    <p className="font-sans text-[10px] font-semibold uppercase tracking-[0.22em] text-driftwood-faint">
      <span aria-hidden className="mr-1.5 text-[12px]">
        {glyph}
      </span>
      {text}
    </p>
  );
}

function Section({
  glyph,
  heading,
  body,
}: {
  glyph: string;
  heading: string;
  body: string;
}) {
  return (
    <div>
      <Heading glyph={glyph} text={heading} />
      <p className="mt-1.5 font-sans text-[13px] leading-[1.6] text-driftwood-soft">
        {body}
      </p>
    </div>
  );
}
