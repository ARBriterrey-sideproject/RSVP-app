"use client";

/**
 * "Today", before the wedding weekend opens.
 *
 * The bottom tab bar shows a Today tab all year, but until `isWeddingLive`
 * flips there was nothing behind it — the tab's href was `/`, so tapping it
 * bounced the guest back to the invite they'd just come from. `/today` now
 * branches: `TodayScreen` inside the window, this the rest of the time.
 *
 * Deliberately light. It answers the three questions a guest actually has
 * months out — how long now, did I reply, and how do I get there — and
 * nothing else. The list of days it used to carry is gone: it restated
 * `/schedule` card for card, and the `View schedule` link under it admitted
 * as much. In particular there is **no weather
 * card**: Open-Meteo's free forecast horizon is about sixteen days and the
 * call this app makes is `current=`-only, so pre-wedding it could only report
 * today's Gopalpur conditions on a screen about December. Same rule as the
 * removed room-block card: don't show a fact the app can't actually source.
 */

import { useMemo, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import {
  dayKey,
  eventsForTier,
  isPhotosTabOpen,
  mapsUrl,
  rsvpHref,
  tierCode,
  type Tier,
  type WeddingConfig,
} from "@/content/wedding";
import { eventCopy, override } from "@/i18n/weddingCopy";
import { BOTTOM_TAB_BAR_HEIGHT } from "@/components/nav/BottomTabBar";
import { GuestSignOut } from "@/components/auth/GuestSignOut";
import { Card, GROUP_GAP, PlainList, SectionHeading } from "@/components/levels";
import { AppShell } from "@/components/layout/AppShell";
import { LocationCard } from "@/components/invite/LocationCard";
import { MorphSurface } from "@/components/ui/morph-surface";
import { Palm } from "@/components/motifs";
import { ScallopEdge } from "@/components/rsvp/ui";
import { useGuestRsvp } from "@/components/today/useGuestRsvp";
import { useFamilyVisit } from "@/components/today/useFamilyVisit";
import { InstallBanner } from "@/components/today/InstallBanner";

export function UpcomingScreen({
  tier,
  config,
  initialNow,
  hasStream = false,
}: {
  tier: Tier;
  config: WeddingConfig;
  /** Dev-only `?asOf=` anchor, same as TodayScreen's — lets the countdown be checked at a date. */
  initialNow?: Date;
  /** The couple have set a ceremony stream. */
  hasStream?: boolean;
}) {
  const t = useTranslations("upcoming");
  const tToday = useTranslations("today");
  const tWedding = useTranslations("wedding");
  const tLive = useTranslations("live");

  // Day granularity only — no ticking interval, unlike TodayScreen. A snapshot
  // at mount is enough for a number that changes once a night.
  const [now] = useState(() => initialNow ?? new Date());

  const { storedTier, guestName, partySize, perEventAttendance, recoveryCode, loaded } =
    useGuestRsvp();
  const effectiveTier = storedTier ?? tier;
  // A device that opened a family invite and has no reply of its own is shown
  // the family's reply in place of the "Reply now" card — see familyVisit.ts.
  const family = useFamilyVisit({
    loaded,
    hasReply: perEventAttendance !== null,
  });

  const eligible = useMemo(
    () => eventsForTier(effectiveTier, config),
    [effectiveTier, config]
  );
  // Same rule as TodayScreen: a guest who hasn't replied sees everything
  // they're eligible for; one who has sees only what they said yes to.
  const attending = useMemo(
    () =>
      perEventAttendance
        ? eligible.filter((event) => perEventAttendance[event.id] === true)
        : eligible,
    [eligible, perEventAttendance]
  );

  const hasReplied = perEventAttendance !== null;
  const firstEvent = attending[0] ?? eligible[0];

  // Calendar days between today and the first day they're coming, both taken
  // in the wedding's own zone so the answer doesn't shift with the reader's.
  const today = dayKey(now.toISOString(), config);
  const daysToGo = firstEvent
    ? Math.round(
        (Date.parse(dayKey(firstEvent.startsAt, config)) - Date.parse(today)) /
          86_400_000
      )
    : 0;

  return (
    <AppShell
      tab="today"
      tier={effectiveTier}
      live={false}
      photosTab={isPhotosTabOpen(config, now)}
    >
      <div
        className="flex-1 overflow-y-auto overflow-x-hidden"
        style={{ paddingBottom: BOTTOM_TAB_BAR_HEIGHT + 24 }}
      >
        {/* Full-bleed the same way TodayScreen's hero is, including the centred
            `max-w-content` inner box, and the same `overflow-x-hidden` pairing
            — without it this pane picks up a genuine (if invisible-looking)
            horizontal scrollbar above the 672px content column; see the
            comment on TodayScreen's scroll container for the measurements. */}
        <header className="relative left-1/2 w-screen -translate-x-1/2 overflow-hidden bg-[linear-gradient(165deg,var(--color-deeptide)_0%,var(--color-shallows-bright)_55%,var(--color-shallows)_100%)] pb-[34px] pt-[max(60px,env(safe-area-inset-top))]">
          <div className="animate-tide pointer-events-none absolute inset-0 bg-[radial-gradient(50%_45%_at_25%_25%,rgba(226,138,118,0.45),transparent_70%),radial-gradient(45%_45%_at_85%_60%,rgba(255,236,200,0.55),transparent_70%)]" />
          <div className="relative mx-auto w-full max-w-content px-6">
            <Palm
              className="animate-sway-b pointer-events-none absolute -right-2 -top-16 w-[170px] opacity-[0.28]"
              short
            />
            <p className="font-sans text-[9.5px] font-semibold uppercase tracking-[0.34em] text-foam/75">
              {guestName ? t("eyebrowWithName", { name: guestName }) : t("eyebrow")}
            </p>
            <p className="mt-2.5 font-display text-[44px] leading-[1.05] text-foam">
              {daysToGo > 0 ? t("countdown", { days: daysToGo }) : t("countdownNow")}
            </p>
            <p className="mt-2.5 max-w-[270px] font-sans text-[13.5px] leading-[1.6] text-foam/90 md:max-w-[420px]">
              {/* The town is itself translatable — same lookup StepDone uses. */}
              {t("intro", {
                region: override(
                  tWedding,
                  "destination.region",
                  config.destination.region
                ),
              })}
            </p>
          </div>
          <ScallopEdge className="text-sand" />
        </header>

        {/* Memories is the one live-wedding feature open before the weekend —
            a note to the couple doesn't need the wedding to have started.
            Promoted to just under the countdown at the couple's request. A
            morph surface rather than a plain link: the collapsed state is a
            one-line invitation, and opening it in place keeps the guest on the
            screen they just landed on instead of pushing them into a route
            they may not have meant to open. */}
        <section className="px-6 pt-4.5">
          <MorphSurface
            trigger={
              <>
                <p className="text-[9.5px] font-semibold uppercase tracking-[0.28em] text-driftwood-faint">
                  {tToday("memories.title")}
                </p>
                <p className="mt-1.5 text-[13px] leading-[1.5] text-driftwood-soft">
                  {tToday("memories.body")}
                </p>
              </>
            }
          >
            <Link
              href={`/memories?tier=${tierCode(effectiveTier)}`}
              className="inline-block rounded-pill bg-deeptide px-4 py-2.5 text-[12.5px] font-medium text-foam"
            >
              {tToday("memories.cta")}
            </Link>
          </MorphSurface>
        </section>

        {/* Your reply. Held back until the lookup settles rather than flashing
            "you haven't replied" at a guest who has. */}
        {loaded && (
          <section className={`px-6 ${GROUP_GAP}`}>
            <SectionHeading>{t("reply.title")}</SectionHeading>
            {family.showFamilyCard && family.code ? (
              <Card className="px-5 py-4.5">
                <p className="font-sans text-[14px] font-medium leading-[1.4] text-deeptide">
                  {t("reply.family.heading")}
                </p>
                <p className="mt-1.5 font-sans text-[13px] leading-[1.55] text-driftwood-soft">
                  {t("reply.family.body")}
                </p>
                <Link
                  href={`/i/${family.code}`}
                  className="mt-3.5 block rounded-pill bg-deeptide px-3 py-3 text-center font-sans text-[13px] font-medium text-foam"
                >
                  {t("reply.family.cta")}
                </Link>
              </Card>
            ) : (
            <Card className="px-5 py-4.5">
              <p className="font-sans text-[13px] leading-[1.55] text-driftwood-soft">
                {hasReplied
                  ? t("reply.done", {
                      party: partySize ?? 1,
                      going: attending.length,
                      total: eligible.length,
                    })
                  : t("reply.pending")}
              </p>
              <Link
                href={rsvpHref(effectiveTier)}
                className={
                  hasReplied
                    ? "mt-3 inline-block font-sans text-[11.5px] font-medium text-coral-ink"
                    : "mt-3.5 block rounded-pill bg-deeptide px-3 py-3 text-center font-sans text-[13px] font-medium text-foam"
                }
              >
                {hasReplied ? t("reply.changeCta") : t("reply.cta")}
              </Link>
            </Card>
            )}
          </section>
        )}

        {/* The same venue card the landing's Travel & stay shows, minus the
            photo (none exists for OTDC Panthanivas yet). `venueShort`, not `venue`: the
            name line is a heading, and the full postal address is what the
            map link is for. */}
        {firstEvent && (
          <section className={`px-6 ${GROUP_GAP}`}>
            <SectionHeading>{t("gettingThere.title")}</SectionHeading>
            <LocationCard
              href={mapsUrl(firstEvent)}
              name={eventCopy(tWedding, firstEvent).venueShort}
              subtitle={t("gettingThere.subtitle")}
              directionsLabel={tToday("getDirections")}
            />
          </section>
        )}

        {hasStream && (
          <section className={`px-6 ${GROUP_GAP}`}>
            <PlainList className="border-y border-hairline/60">
              <Link
                href={`/live?tier=${tierCode(effectiveTier)}`}
                className="flex items-center justify-between gap-3 py-3.5"
              >
                <div className="min-w-0">
                  <p className="font-sans text-[14px] leading-[1.3] text-driftwood">
                    {tLive("card.title")}
                  </p>
                  <p className="mt-0.5 font-sans text-[12.5px] leading-[1.5] text-driftwood-soft">
                    {tLive("card.body")}
                  </p>
                </div>
                <span className="flex-none font-sans text-[11.5px] font-medium text-coral-ink">
                  {tLive("card.cta")}
                </span>
              </Link>
            </PlainList>
          </section>
        )}

        {/* The way back to the invitation. `/` now redirects a guest who has
            replied straight here, so without this link the invitation itself —
            the hero, the days, travel and stay — would be unreachable for
            exactly the guests who were most pleased to receive it. `invite=1`
            is the flag that suppresses that redirect for one visit. */}
        <div className="flex flex-col items-center gap-2 px-6 pb-6 pt-7 text-center">
          <Link
            href={`/?tier=${tierCode(effectiveTier)}&invite=1`}
            className="font-sans text-[11.5px] font-medium text-coral-ink"
          >
            {t("viewInvitation")}
          </Link>
          <p className="mt-1 font-display text-[19px] leading-none text-driftwood-faint">
            {t("signOff")}
          </p>
          <GuestSignOut className="mt-5" />
        </div>
      </div>
      {perEventAttendance && <InstallBanner recoveryCode={recoveryCode} />}
    </AppShell>
  );
}
