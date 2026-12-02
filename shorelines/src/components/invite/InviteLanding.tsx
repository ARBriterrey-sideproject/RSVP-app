import Image from "next/image";
import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import {
  COUPLE,
  DESTINATION,
  LOGISTICS,
  dayKey,
  eventsForTier,
  formatDayHeading,
  formatEventTime,
  mapsUrl,
  weddingDateRangeLabel,
  type Tier,
  type WeddingConfig,
  type WeddingEvent,
  type DressColour,
} from "@/content/wedding";
import { DEFAULT_LOCALE, LOCALE_TAGS, isLocale } from "@/i18n/locales";
import {
  colourName,
  eventCopy,
  logisticsCopy,
  override,
} from "@/i18n/weddingCopy";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { InviteCta } from "@/components/invite/InviteCta";
import { EventInfoPopover } from "@/components/event/EventInfoPopover";
import { Palm, SingleWave } from "@/components/motifs";
import { ScallopEdge } from "@/components/rsvp/ui";

/**
 * Screen 1b — the invite landing.
 *
 * Unlike the RSVP this is a document, not an app shell: it scrolls the whole
 * page rather than a pane inside a fixed frame. Everything below the hero
 * surfaces on scroll via the `scroll-*` utilities in globals.css.
 *
 * Most guests glance at this page rather than read it, so the days come
 * straight after the hero — grouped by date, each with its time and dress
 * code at a size that reads at arm's length — and the prose follows them.
 * The venue is named once, in Travel & stay: every event is at the same
 * property, and repeating it on six cards only pushed the times out of view.
 *
 * There is no `"use client"` here on purpose. Every animation on this screen —
 * the staggered rises, the scroll reveals, the dress swatches — is CSS, so the
 * page itself ships as static HTML. There are exactly three client islands,
 * and all three are deliberate: `LanguageSwitcher` in the hero, because a
 * guest who reads only Odia has to be able to switch before reading anything
 * and no CSS-only control can do that; `InviteCta` at the foot, because
 * whether this guest has already replied is a question only a signed-in
 * session can answer, and the couple were shown "RSVP for your family" on a
 * link they had already replied to; and `EventInfoPopover` on each day card,
 * which needs a real open state anchored to its trigger. Keep the count at
 * three, and keep each one a leaf that owns a single control — putting state
 * on the page itself, rather than in a leaf, would undo the arrangement for
 * all of them.
 *
 * It is tier-aware where the mockup isn't. The mockup always lists every day
 * because it has one imagined guest; a reception-only guest shown all five
 * would be reading an invitation to four events they aren't invited to.
 */
/**
 * `config` is passed in rather than imported so that the times rendered here
 * are the *live* ones — the literal with the couple's dashboard edits merged
 * over it. Importing `EVENTS` directly would pin this screen to whatever was
 * compiled in, and a schedule change would need a redeploy to show up.
 */
export async function InviteLanding({
  tier,
  config,
}: {
  tier: Tier;
  config: WeddingConfig;
}) {
  const events = eventsForTier(tier, config);
  const days = groupByDay(events, config);
  const t = await getTranslations("landing");
  const tCommon = await getTranslations("common");
  const tWedding = await getTranslations("wedding");
  const tag = await localeTag();

  // Every event is at the one venue, OTDC Panthanivas, so a single card
  // covers the whole weekend. Read off `config.events` directly rather than
  // the tier-filtered `events` above, so every tier gets the link whichever
  // events their invitation shows.
  const venueEvent = config.events[0];
  const venueName = venueEvent
    ? eventCopy(tWedding, venueEvent).venueShort
    : null;

  return (
    <main className="relative w-full overflow-x-hidden bg-sand">
      <Hero />

      <section className="mx-auto w-full max-w-content px-6 pt-8">
        <h2 className="mb-5 text-center font-sans text-xs font-medium uppercase tracking-[0.28em] text-driftwood-soft">
          {t("daysHeading", { days: days.length })}
        </h2>

        <div className="flex flex-col gap-6">
          {days.map((day) => (
            <section key={day.key} className="scroll-reveal">
              <h3 className="mb-2.5 px-1 font-sans text-[13px] font-medium uppercase tracking-[0.14em] text-deeptide">
                {formatDayHeading(day.events[0].startsAt, tag)}
              </h3>
              <ul className="flex flex-col gap-2.5">
                {day.events.map((event) => (
                  <li key={event.id}>
                    <DayCard event={event} tag={tag} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </section>

      <div className="scroll-grow px-0 pt-[30px] pb-1.5">
        <DoubleWave />
      </div>

      <section className="scroll-reveal mx-auto w-full max-w-content px-[34px] pt-5 pb-2.5 text-center">
        <p className="text-pretty font-serif text-2xl font-light leading-[1.35] text-driftwood">
          {t("lede", { days: days.length })}
        </p>
        <p className="mt-3.5 text-pretty font-sans text-[15px] leading-[1.75] text-driftwood-soft">
          {t("blurb", {
            count: events.length,
            hasShuttle: String(LOGISTICS.shuttle.available),
          })}
        </p>
      </section>

      <TravelAndStay
        venueEvent={venueEvent}
        venueName={venueName}
      />
      <PhotoBand />

      <section className="scroll-lift mx-auto w-full max-w-content px-[30px] pt-[34px] pb-[46px] text-center">
        <p className="font-serif text-[21px] font-light italic leading-[1.4] text-driftwood">
          {t("willYouBeWithUs")}
        </p>

        <div className="mt-5 flex flex-col gap-2.5">
          {/* The one client island besides the language switcher, and the only
              part of this page that knows whether the visitor has already
              replied — see InviteCta. Everything above it stays server-rendered. */}
          <InviteCta tier={tier} />
        </div>

        <SingleWave className="mx-auto mt-8 w-[70%] text-warmgold opacity-60" />
        <p className="mt-3.5 font-display text-[22px] leading-none text-driftwood-soft">
          {t("signOff")}
        </p>
        <p className="mt-6 font-sans text-[11px] tracking-wide text-driftwood-faint">
          {tCommon("madeBy")}
        </p>
        <Link
          href="/dashboard"
          className="mt-2 inline-block font-sans text-[11px] tracking-wide text-driftwood-faint underline underline-offset-4"
        >
          {t("dashboardLogin")}
        </Link>
      </section>
    </main>
  );
}

/**
 * The BCP-47 tag the `Intl` formatters in wedding.ts want, from the cookie
 * locale. Those helpers default to `en-IN`; without this the dates under a
 * Hindi hero would still read "Mon, 28 December 2026".
 */
async function localeTag(): Promise<string> {
  const locale = await getLocale();
  return LOCALE_TAGS[isLocale(locale) ? locale : DEFAULT_LOCALE];
}

/**
 * The guest's events, bucketed by calendar day in the wedding's zone.
 *
 * Grouped rather than hardcoded: the schedule has already moved once — five
 * events over four days became five over three — and a heading that says
 * "three days" over a list showing two is the kind of error nobody notices
 * until a guest does. `events` arrives sorted, so insertion order is
 * chronological and each group's first event dates the heading.
 */
function groupByDay(
  events: WeddingEvent[],
  config: WeddingConfig
): { key: string; events: WeddingEvent[] }[] {
  const groups = new Map<string, WeddingEvent[]>();
  for (const event of events) {
    const key = dayKey(event.startsAt, config);
    const group = groups.get(key);
    if (group) group.push(event);
    else groups.set(key, [event]);
  }
  return [...groups].map(([key, list]) => ({ key, events: list }));
}

/**
 * The 600px opening panel: teal at the top falling to a peach horizon, two
 * palms leaning in from the edges, the names, and a scroll hint.
 *
 * There used to be a sand curtain over this, holding a monogram for ~2s, with
 * these delays tuned to land as it cleared (3s–4.4s). The couple dropped the
 * curtain so the page reads the moment it opens; the stagger is kept, just
 * started from the top.
 */
async function Hero() {
  const t = await getTranslations("landing");
  const tCommon = await getTranslations("common");
  const tWedding = await getTranslations("wedding");
  const tag = await localeTag();
  const label = tWedding.has("destination.label")
    ? tWedding("destination.label")
    : DESTINATION.label;

  return (
    <div className="relative h-[600px] overflow-hidden bg-[linear-gradient(170deg,var(--color-deeptide)_0%,var(--color-shallows-bright)_40%,var(--color-shallows)_72%,var(--color-horizon)_100%)]">
      <div className="animate-glow absolute inset-0 bg-[radial-gradient(38%_26%_at_70%_70%,rgba(255,236,200,0.85),transparent_70%)]" />

      {/* The one control that must be reachable before the guest has read
          anything, so it sits above the palms and the glow. */}
      <LanguageSwitcher
        tone="ocean"
        className="absolute right-3 top-3 z-30 justify-end"
      />

      <Palm className="animate-sway absolute -left-[26px] -top-3.5 w-[190px] opacity-50" />
      <Palm
        short
        className="animate-sway-b absolute -right-10 top-[26px] w-[210px] opacity-[0.34]"
      />

      <div className="absolute inset-x-0 top-[150px] px-[34px] text-center">
        <p
          className="animate-rise font-sans text-[9.5px] font-medium uppercase tracking-[0.42em] text-[rgba(251,246,238,0.8)]"
          style={{ animationDelay: "0.1s" }}
        >
          {t("saveTheDate")}
        </p>

        <p
          className="animate-rise mt-5 font-display text-[70px] leading-[0.9] text-[#fff9f0] [text-shadow:0_3px_26px_rgba(15,62,64,0.35)]"
          style={{ animationDelay: "0.25s" }}
        >
          {COUPLE.partnerA}
        </p>
        <p
          className="animate-rise my-2 font-serif text-xl font-light italic leading-none text-[#f6d9a8]"
          style={{ animationDelay: "0.6s" }}
        >
          {tCommon("and")}
        </p>
        <p
          className="animate-rise font-display text-[70px] leading-[0.9] text-[#fff9f0] [text-shadow:0_3px_26px_rgba(15,62,64,0.35)]"
          style={{ animationDelay: "0.5s" }}
        >
          {COUPLE.partnerB}
        </p>

        <div
          className="animate-rise mt-[26px] flex items-center justify-center gap-3"
          style={{ animationDelay: "1s" }}
        >
          <span className="h-px w-[34px] bg-[rgba(251,246,238,0.5)]" />
          <span className="font-sans text-[12.5px] uppercase leading-[1.6] tracking-[0.2em] text-[#fff9f0]">
            {weddingDateRangeLabel(tag)}
          </span>
          <span className="h-px w-[34px] bg-[rgba(251,246,238,0.5)]" />
        </div>

        <p
          className="animate-rise mt-2 font-serif text-[15px] font-light leading-[1.5] tracking-[0.06em] text-[rgba(255,249,240,0.9)]"
          style={{ animationDelay: "1.15s" }}
        >
          {label}
        </p>
      </div>

      <div
        className="animate-rise absolute inset-x-0 bottom-[38px] flex flex-col items-center gap-2"
        style={{ animationDelay: "1.5s" }}
      >
        <span className="font-sans text-[10px] uppercase tracking-[0.3em] text-[rgba(251,246,238,0.75)]">
          {t("scroll")}
        </span>
        <span className="h-[26px] w-px bg-[linear-gradient(rgba(251,246,238,0.8),transparent)]" />
      </div>

      <ScallopEdge className="text-sand" />
    </div>
  );
}

/**
 * One event, at a size meant to be read at a glance: the name, when it runs,
 * a highlighted time if the config gives the event one (none does at the
 * moment — the muhurat was withdrawn), and the dress code with its colours.
 *
 * No venue (it's the same property for all six — see the file comment) and no
 * daypart ("Evening" next to "7:00 pm – 9:00 pm" says nothing the time
 * doesn't). The day itself is the group heading above, so the card no longer
 * carries a date badge either.
 */
async function DayCard({ event, tag }: { event: WeddingEvent; tag: string }) {
  const t = await getTranslations("wedding");
  const tl = await getTranslations("landing");
  const tInfo = await getTranslations("eventInfo");
  const copy = eventCopy(t, event);
  const palette = event.dressPalette ?? [];

  const dressRow = (
    <>
      <DressSwatch palette={palette} accent={event.accent} />
      <p className="min-w-0 flex-1 font-sans text-sm leading-snug text-driftwood-soft">
        {copy.dressCode}
      </p>
    </>
  );

  return (
    <div className="rounded-card bg-card px-4 py-4">
      <div className="flex items-start justify-between gap-3">
        <p className="font-display text-[28px] leading-none text-driftwood">
          {copy.name}
        </p>
        {/*
          `learnMoreShort` rather than the schedule's `learnMore`: it shares a
          row with the event name, and "About this event" wraps on a narrow
          screen.
        */}
        <EventInfoPopover event={event} label={tInfo("learnMoreShort")} />
      </div>
      <p className="mt-2 font-sans text-[15px] font-medium leading-snug tabular-nums text-driftwood">
        {formatEventTime(event.startsAt, tag)} –{" "}
        {formatEventTime(event.endsAt, tag)}
      </p>
      {event.highlight && copy.highlightLabel && (
        <p className="mt-0.5 font-sans text-sm leading-snug tabular-nums text-deeptide">
          {copy.highlightLabel} · {formatEventTime(event.highlight.at, tag)}
        </p>
      )}
      {palette.length === 0 ? (
        <div className="mt-3 flex items-center gap-3">{dressRow}</div>
      ) : (
        // Native <details>: the colours open with no client JS, so the landing
        // adds no island of its own. The whole dress row is the tap target.
        <details className="group mt-3">
          <summary className="flex cursor-pointer list-none items-center gap-3 [&::-webkit-details-marker]:hidden">
            {dressRow}
            <span className="flex flex-none items-center gap-1 font-sans text-xs font-medium text-deeptide">
              <span className="group-open:hidden">{tl("seeColours")}</span>
              <span className="hidden group-open:inline">
                {tl("hideColours")}
              </span>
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
          <ul className="animate-fade-in mt-3 grid grid-cols-2 gap-x-3 gap-y-2 border-t border-hairline/50 pt-3">
            {palette.map((c) => (
              <li key={c.hex} className="flex items-center gap-2">
                <span
                  aria-hidden
                  className="size-5 flex-none rounded-full shadow-[inset_0_0_0_1px_rgba(51,48,43,0.12)]"
                  style={{ background: c.hex }}
                />
                <span className="font-sans text-sm leading-snug text-driftwood">
                  {colourName(t, c.name)}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/**
 * The dress code as colour: a pill whose colours slowly drift into one
 * another, like light moving over fabric.
 *
 * Pure CSS, so it costs the page no client JS: a static gradient of the whole
 * palette underneath, and three soft blobs on top — each one palette colour —
 * wandering on the `animate-swatch` keyframes at different offsets. With
 * reduced motion the blobs hold still and the gradient alone carries it.
 *
 * Decorative (`aria-hidden`): the dress code text beside it says the same
 * thing in words. An event with no `dressPalette` falls back to its accent.
 */
function DressSwatch({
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

/**
 * The mockup's second CTA read "Travel & stay details" and, being a mockup,
 * went nowhere — that screen exists in no version of the plan. This section
 * used to be the anchor target for that button; the button was dropped as
 * dead weight (a guest can already scroll to it), but the `id="travel"` stays
 * in case anything else ever wants to link here directly.
 *
 * Rail comes before air, which is the opposite of the mockup's ordering. That
 * is geography, not preference: Brahmapur is 16km away and Bhubaneswar is 170,
 * so for most guests the train genuinely is the shorter way in.
 *
 * The shuttle and the room block are both switched OFF in the config at the
 * couple's request — they don't want to offer a car or a held room to everyone
 * who opens the link, and neither was ever arranged. Their rows read
 * `LOGISTICS.*.available` rather than being deleted, so the wording survives
 * for whenever one of them is genuinely laid on. The airport and the station
 * are real and unconditional.
 *
 * `venueEvent`/`venueName` are computed once by the caller (see the comment
 * on that lookup in `InviteLanding`) and passed down rather than re-derived
 * here, so there is only ever one place that decides which event stands in
 * for the venue.
 */
async function TravelAndStay({
  venueEvent,
  venueName,
}: {
  venueEvent: WeddingEvent | undefined;
  venueName: string | null;
}) {
  const t = await getTranslations("landing");
  const tToday = await getTranslations("today");
  const tWedding = await getTranslations("wedding");
  const shuttle = logisticsCopy(tWedding, "shuttle", LOGISTICS.shuttle);
  const stay = logisticsCopy(tWedding, "stay", LOGISTICS.stay);

  return (
    <section id="travel" className="scroll-reveal scroll-mt-6 mx-auto w-full max-w-content px-6 pt-9">
      <h2 className="mb-4 text-center font-sans text-xs font-medium uppercase tracking-[0.28em] text-driftwood-soft">
        {t("travelHeading")}
      </h2>

      <div className="mb-2.5 flex flex-col gap-2.5">
        {venueEvent && venueName && (
          <LocationCard
            href={mapsUrl(venueEvent)}
            name={venueName}
            directionsLabel={tToday("getDirections")}
          />
        )}
      </div>

      <div className="flex flex-col gap-2.5">
        {/* Station and airport *names* stay Latin on purpose — a guest reads
            them off a ticket or a signboard, and transliterating "BAM" helps
            nobody. Only the distance notes around them translate. */}
        <LogisticsRow
          title={t("trainTo", { station: LOGISTICS.station.name })}
          description={override(
            tWedding,
            "logistics.station.note",
            LOGISTICS.station.note
          )}
        />
        <LogisticsRow
          title={t("flyInto", {
            code: LOGISTICS.airport.code,
            city: LOGISTICS.airport.name,
          })}
          description={override(
            tWedding,
            "logistics.airport.note",
            LOGISTICS.airport.note
          )}
        />
        {LOGISTICS.shuttle.available && (
          <LogisticsRow title={shuttle.title} description={shuttle.description} />
        )}
        {LOGISTICS.stay.available && (
          <LogisticsRow title={stay.title} description={stay.description} />
        )}
      </div>

      <p className="mt-3.5 text-center font-sans text-[13px] leading-[1.6] text-driftwood-soft">
        {t("travelNote")}
      </p>
    </section>
  );
}

function LogisticsRow({
  title,
  description,
}: {
  title: string;
  description: string;
}) {
  return (
    <div className="rounded-card bg-card px-4 py-3.5">
      <p className="font-sans text-[14.5px] font-medium leading-tight text-driftwood">
        {title}
      </p>
      <p className="mt-1 font-sans text-sm leading-[1.5] text-driftwood-soft">
        {description}
      </p>
    </div>
  );
}

/**
 * A venue card at the top of Travel & stay — the venue's name and a link that
 * opens it in Maps, standing in for the plain-text "Get directions" line that
 * used to sit under the days list.
 *
 * It used to carry Gopalpur Resort's listing photo, and later sat alongside a
 * second card for the ceremony venue. The couple then moved every event to
 * OTDC Panthanivas, so there is one card — and this is now the only place on
 * the landing the venue is named. The day cards above dropped it: the same
 * property six times over only pushed the times out of view. The bare name is
 * enough here and needs no new string in four catalogues.
 */
function LocationCard({
  href,
  name,
  directionsLabel,
}: {
  href: string;
  name: string;
  directionsLabel: string;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="group flex items-center justify-between gap-3 rounded-card bg-card px-4 py-3.5"
    >
      <p className="font-sans text-[14.5px] font-medium leading-tight text-driftwood">
        {name}
      </p>
      <span className="flex-none font-sans text-[13px] font-medium text-deeptide underline underline-offset-2 group-hover:no-underline">
        {directionsLabel}
      </span>
    </a>
  );
}

/**
 * The scalloped photo band — the couple's own photo. Same lakeside source
 * (`images/RSVP_profile.jpeg`, saved as `couple-desktop.jpg`) at both
 * breakpoints, just a different `objectPosition` crop window: the wide
 * scenery reads well even in the narrow mobile band, so a separate tighter
 * mobile crop isn't needed here.
 */
async function PhotoBand() {
  const t = await getTranslations("landing");

  return (
    <div className="scroll-lift relative mt-[30px]" style={{ height: 380 }}>
      <Image
        src="/images/couple-desktop.jpg"
        alt={t("photoPlaceholder")}
        fill
        sizes="100vw"
        className="block object-cover md:hidden"
        style={{ objectPosition: "50% 55%" }}
      />
      <Image
        src="/images/couple-desktop.jpg"
        alt={t("photoPlaceholder")}
        fill
        sizes="100vw"
        className="hidden object-cover md:block"
        style={{ objectPosition: "50% 68%" }}
      />

      <ScallopEdge edge="top" className="text-sand" />
      <ScallopEdge className="text-sand" />
    </div>
  );
}

/* --- line art ------------------------------------------------------------ */

/** The teal-over-gold divider under the intro paragraph. */
function DoubleWave() {
  return (
    <svg
      viewBox="0 0 100 14"
      aria-hidden
      preserveAspectRatio="none"
      className="h-[26px] w-full"
      fill="none"
    >
      <path
        d="M2 8 Q14 1 26 8 T50 8 T74 8 T98 8"
        stroke="var(--color-shallows)"
        strokeWidth=".9"
        strokeLinecap="round"
      />
      <path
        d="M2 12 Q14 6 26 12 T50 12 T74 12 T98 12"
        stroke="var(--color-warmgold)"
        strokeWidth=".7"
        strokeLinecap="round"
        opacity=".7"
      />
    </svg>
  );
}
