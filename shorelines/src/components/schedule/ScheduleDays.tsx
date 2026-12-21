"use client";

/**
 * The schedule's day-by-day rows, shared by `/schedule` and the read-only
 * family invite at `/i/[code]` so the two can't drift into different looks.
 * A relative opening a forwarded link should see the same event cards, the
 * same meal rows and the same day rhythm as every other guest screen.
 */

import { useLocale, useTranslations } from "next-intl";
import {
  type TimelineEntry,
  type WeddingEvent,
} from "@/content/wedding";
import { colourName, eventCopy, scheduleCopy, type Lookup } from "@/i18n/weddingCopy";
import { DressColours } from "@/components/DressColours";
import { EventInfoSheet } from "@/components/event/EventInfoSheet";
import { SingleWave } from "@/components/motifs";
import { PlainList, SectionHeading, WITHIN_GAP, Card } from "@/components/levels";

function timeParts(iso: string, locale: string, timeZone: string) {
  const parts = new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone,
  }).formatToParts(new Date(iso));
  let main = "";
  let meridiem = "";
  for (const part of parts) {
    if (part.type === "dayPeriod") meridiem = part.value;
    else if (part.type !== "literal" || part.value.trim() !== "")
      main += part.value;
  }
  return { main: main.trim(), meridiem };
}

function TimeCol({ at, locale, timeZone }: { at: string; locale: string; timeZone: string }) {
  const { main, meridiem } = timeParts(at, locale, timeZone);
  return (
    <div className="w-[52px] flex-none pt-1 text-right">
      <div className="font-sans text-[12.5px] font-medium leading-tight text-driftwood">
        {main}
      </div>
      <div className="font-sans text-[9.5px] uppercase tracking-wide text-driftwood-faint">
        {meridiem}
      </div>
    </div>
  );
}

function EventCard({
  event,
  t,
  locale,
  timeZone,
  infoLabel,
}: {
  event: WeddingEvent;
  t: Lookup;
  locale: string;
  timeZone: string;
  infoLabel: string;
}) {
  const tl = useTranslations("landing");
  const copy = eventCopy(t, event);
  const highlightTime = event.highlight
    ? timeParts(event.highlight.at, locale, timeZone)
    : null;

  return (
    <Card accent={event.accent} data-testid="schedule-event">
      <p className="relative font-display text-[27px] leading-none text-driftwood">
        {copy.name}
      </p>
      <p className="relative mt-1.5 font-sans text-[12.5px] text-driftwood-soft">
        {copy.daypart} · {copy.venueShort}
      </p>
      {copy.highlightLabel && highlightTime && (
        <div className="relative mt-2.5 flex flex-wrap gap-1.5">
          <span className="rounded-pill bg-warmgold/15 px-2.5 py-1 font-sans text-[10.5px] font-medium text-clay">
            {copy.highlightLabel} · {highlightTime.main} {highlightTime.meridiem}
          </span>
        </div>
      )}
      <DressColours
        className="relative mt-3"
        palette={event.dressPalette}
        accent={event.accent}
        dressCode={copy.dressCode}
        colourLabel={(name) => colourName(t, name)}
        seeLabel={tl("seeColours")}
        hideLabel={tl("hideColours")}
      />
      <div className="relative">
        <EventInfoSheet event={event} label={infoLabel} />
      </div>
    </Card>
  );
}

function WeddingCard({
  event,
  t,
  locale,
  timeZone,
  mainEventLabel,
  infoLabel,
}: {
  event: WeddingEvent;
  t: Lookup;
  locale: string;
  timeZone: string;
  mainEventLabel: string;
  infoLabel: string;
}) {
  const tl = useTranslations("landing");
  const copy = eventCopy(t, event);
  const highlightTime = event.highlight
    ? timeParts(event.highlight.at, locale, timeZone)
    : null;

  /*
   * A card like the others (the hero level is "Up next" alone); the wedding
   * keeps its "main event" eyebrow and a larger name instead of a teal fill.
   */
  return (
    <Card accent={event.accent} className="py-5" data-testid="schedule-event">
      <p className="relative font-sans text-[10.5px] font-semibold uppercase tracking-[0.28em] text-coral-ink">
        {mainEventLabel}
      </p>
      <p className="relative mt-2 font-display text-[34px] leading-none text-driftwood">
        {copy.name}
      </p>
      <p className="relative mt-1.5 font-sans text-[12.5px] text-driftwood-soft">
        {copy.daypart} · {copy.venueShort}
      </p>
      {copy.highlightLabel && highlightTime && (
        <div className="relative mt-2.5 flex flex-wrap gap-1.5">
          <span className="rounded-pill bg-warmgold/15 px-2.5 py-1 font-sans text-[10.5px] font-medium text-clay">
            {copy.highlightLabel} · {highlightTime.main} {highlightTime.meridiem}
          </span>
        </div>
      )}
      <DressColours
        className="relative mt-3"
        palette={event.dressPalette}
        accent={event.accent}
        dressCode={copy.dressCode}
        colourLabel={(name) => colourName(t, name)}
        seeLabel={tl("seeColours")}
        hideLabel={tl("hideColours")}
      />
      <div className="relative">
        <EventInfoSheet event={event} label={infoLabel} />
      </div>
    </Card>
  );
}

function MealRow({ entry, t }: { entry: Extract<TimelineEntry, { kind: "meal" }>; t: Lookup }) {
  const copy = scheduleCopy(t, entry.item);
  return (
    <p className="font-sans text-[13.5px] leading-[1.5] text-driftwood-soft">
      {copy.name}
      {copy.note ? ` · ${copy.note}` : ""}
    </p>
  );
}

export function DaySection({
  entries,
  locale,
  timeZone,
  t,
  mainEventLabel,
  infoLabel,
  signOff,
  registerRef,
}: {
  entries: TimelineEntry[];
  locale: string;
  timeZone: string;
  t: Lookup;
  mainEventLabel: string;
  /**
   * Resolved by the parent from the `eventInfo` namespace, threaded rather than
   * looked up here for the same reason `mainEventLabel` is: the cards take
   * their `wedding`-scoped translator as `t`, and a second translator wired
   * into the same components would be a second convention for one string.
   */
  infoLabel: string;
  signOff: string | null;
  /** Only `/schedule` tracks which day is on screen; the invite page doesn't. */
  registerRef?: (el: HTMLDivElement | null) => void;
}) {
  const heading = new Intl.DateTimeFormat(locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone,
  }).format(new Date(entries[0].at));

  return (
    <div ref={registerRef} className="scroll-mt-6">
      <SectionHeading>{heading}</SectionHeading>

      <div className={`flex flex-col ${WITHIN_GAP}`}>
        {groupMeals(entries).map((group) => {
          if (group.kind === "meals") {
            // Level 3: meals are plain rows with thin rules, no box.
            return (
              <PlainList key={`meals-${group.entries[0].item.id}`}>
                {group.entries.map((entry) => (
                  <div key={`meal-${entry.item.id}`} className="flex gap-3 py-2.5">
                    <TimeCol at={entry.at} locale={locale} timeZone={timeZone} />
                    <div className="flex-1 pt-0.5">
                      <MealRow entry={entry} t={t} />
                    </div>
                  </div>
                ))}
              </PlainList>
            );
          }

          const entry = group.entry;
          const isWedding = entry.event.id === "wedding";
          return (
            <div key={`event-${entry.event.id}`} className="flex gap-3">
              <TimeCol at={entry.at} locale={locale} timeZone={timeZone} />
              <div className="min-w-0 flex-1">
                {isWedding ? (
                  <WeddingCard
                    event={entry.event}
                    t={t}
                    locale={locale}
                    timeZone={timeZone}
                    mainEventLabel={mainEventLabel}
                    infoLabel={infoLabel}
                  />
                ) : (
                  <EventCard
                    event={entry.event}
                    t={t}
                    locale={locale}
                    timeZone={timeZone}
                    infoLabel={infoLabel}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>

      {signOff && (
        <p className="pb-8 pt-10 text-center font-display text-[24px] leading-none text-driftwood-soft">
          {signOff}
        </p>
      )}
    </div>
  );
}

type MealEntry = Extract<TimelineEntry, { kind: "meal" }>;
type EventEntry = Extract<TimelineEntry, { kind: "event" }>;

/** Runs of consecutive meals become one plain list; each event stands alone. */
export function groupMeals(
  entries: TimelineEntry[]
): Array<{ kind: "meals"; entries: MealEntry[] } | { kind: "event"; entry: EventEntry }> {
  const out: Array<{ kind: "meals"; entries: MealEntry[] } | { kind: "event"; entry: EventEntry }> = [];
  for (const entry of entries) {
    if (entry.kind === "meal") {
      const last = out[out.length - 1];
      if (last?.kind === "meals") last.entries.push(entry);
      else out.push({ kind: "meals", entries: [entry] });
    } else {
      out.push({ kind: "event", entry });
    }
  }
  return out;
}

/**
 * Days parted by the wave, exactly as `/schedule` lays them out. `registerRef`
 * is optional for the same reason it is on `DaySection`.
 */
export function DayList({
  days,
  timeZone,
  mainEventLabel,
  signOff,
  registerRef,
}: {
  days: Array<[string, TimelineEntry[]]>;
  timeZone: string;
  mainEventLabel: string;
  signOff?: string | null;
  registerRef?: (key: string, el: HTMLDivElement | null) => void;
}) {
  const locale = useLocale();
  const tWedding = useTranslations("wedding");
  const tInfo = useTranslations("eventInfo");

  return (
    <>
      {days.map(([key, entries], dayIndex) => (
        <div key={key} id={`day-${key}`}>
          {dayIndex > 0 ? (
            // The wave parts days, and only days — never cards.
            <div data-testid="day-divider" className="my-9 flex justify-center">
              <SingleWave className="h-2 w-16 text-driftwood-faint opacity-70" />
            </div>
          ) : null}
          <DaySection
            entries={entries}
            locale={locale}
            timeZone={timeZone}
            t={tWedding}
            mainEventLabel={mainEventLabel}
            infoLabel={tInfo("learnMore")}
            signOff={dayIndex === days.length - 1 ? (signOff ?? null) : null}
            registerRef={
              registerRef
                ? (el) => {
                    if (el) el.setAttribute("data-day", key);
                    registerRef(key, el);
                  }
                : undefined
            }
          />
        </div>
      ))}
    </>
  );
}
