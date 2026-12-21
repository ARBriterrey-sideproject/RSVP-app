"use client";

/**
 * Screen 1d, "The schedule" — identity file lines 453-602.
 *
 * A day-tab row jumps down a single scrolling timeline, grouped by calendar
 * day in the wedding's own time zone (`dayKey`), merging ceremonies and meals
 * (`scheduleTimeline`) so a lunch inside the Haldi window sits where it
 * actually falls rather than after every event card.
 *
 * Client, not server, for the same reason `RsvpFlow` is: the stored tier and
 * any private events this guest has been named for can only be resolved once
 * their own Firestore document has been read back, and that read has to happen
 * after the tier link resolves, not off it.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { onAuthStateChanged } from "firebase/auth";
import { doc, getDoc } from "firebase/firestore";
import { getFirebase } from "@/lib/firebase/client";
import {
  dayKey,
  eventsForTier,
  isTier,
  mapsUrl,
  mealsForEvents,
  scheduleTimeline,
  type Tier,
  type TimelineEntry,
  type WeddingConfig,
} from "@/content/wedding";
import type { PrivateEvent } from "@/content/schema";
import { myPrivateEvents } from "@/lib/firebase/privateEvents";
import { BOTTOM_TAB_BAR_HEIGHT } from "@/components/nav/BottomTabBar";
import { AppShell } from "@/components/layout/AppShell";
import { DayList } from "@/components/schedule/ScheduleDays";
import { Card, GROUP_GAP, SectionHeading } from "@/components/levels";


/**
 * "Just for you" — the private events this guest has been named for.
 *
 * A separate section below the timeline rather than rows interleaved into it,
 * because a private event is a reveal and not part of the schedule everyone
 * else is reading: interleaving would put an unexplained extra card between two
 * days that a guest comparing notes with a cousin would immediately notice.
 * There is nothing to accept here — the couple has already decided.
 */
function PrivateEventsSection({
  events,
  locale,
  timeZone,
  title,
  intro,
  directions,
}: {
  events: PrivateEvent[];
  locale: string;
  timeZone: string;
  title: string;
  intro: string;
  directions: string;
}) {
  return (
    <section className={`scroll-mt-6 ${GROUP_GAP}`}>
      <SectionHeading className="mb-1.5">{title}</SectionHeading>
      <p className="mb-4 font-sans text-[12.5px] leading-snug text-driftwood-soft">
        {intro}
      </p>

      <div className="flex flex-col gap-3">
        {events.map((event) => {
          const when = new Intl.DateTimeFormat(locale, {
            weekday: "long",
            day: "numeric",
            month: "long",
            hour: "numeric",
            minute: "2-digit",
            timeZone,
          }).format(new Date(event.startsAt));

          return (
            <Card key={event.id} accent="deeptide">
              <p className="relative font-display text-[27px] leading-none text-driftwood">
                {event.name}
              </p>
              <p className="relative mt-1.5 font-sans text-[12.5px] text-driftwood-soft">
                {when}
                {event.venue ? ` · ${event.venue}` : ""}
              </p>
              {event.dressCode && (
                <div className="relative mt-2.5">
                  <span className="rounded-pill bg-deeptide/10 px-2.5 py-1 font-sans text-[10.5px] font-medium text-driftwood">
                    {event.dressCode}
                  </span>
                </div>
              )}
              {event.note && (
                <p className="relative mt-2.5 font-sans text-[13px] leading-[1.5] text-driftwood-soft">
                  {event.note}
                </p>
              )}
              {event.mapsQuery && (
                <a
                  href={mapsUrl(event)}
                  target="_blank"
                  rel="noreferrer"
                  className="relative mt-3 inline-block font-sans text-[12.5px] font-medium text-deeptide underline underline-offset-2"
                >
                  {directions}
                </a>
              )}
            </Card>
          );
        })}
      </div>
    </section>
  );
}


export function ScheduleScreen({
  tier,
  config,
  live,
  photosTab,
}: {
  tier: Tier;
  /** Live config — literal plus the couple's runtime overrides — from the server wrapper. */
  config: WeddingConfig;
  /**
   * Whether Event mode is live — forwarded to `BottomTabBar` so the
   * Chat/Photos tabs don't appear before there's anything there.
   */
  live: boolean;
  /** Whether the Photos tab leads anywhere yet — `isPhotosTabOpen`. */
  photosTab?: boolean;
}) {
  const t = useTranslations("schedule");
  const locale = useLocale();
  const timeZone = config.dates.timeZone;

  // Same pattern as RsvpFlow: the stored tier can only come from the guest's
  // own Firestore document, never the link they arrived on. Until that read
  // resolves, the schedule shows exactly what the tier link is entitled to and
  // nothing more.
  const [storedTier, setStoredTier] = useState<Tier | null>(null);
  const effectiveTier = storedTier ?? tier;

  // Private events are resolved entirely server-side: the callable reads this
  // guest's own invite list and returns only what's on it. A guest named for
  // nothing and a guest who hasn't replied get the same empty answer, so a
  // failed call is indistinguishable from not being invited — which is the
  // right failure mode for something whose whole point is not being announced.
  const [privateEvents, setPrivateEvents] = useState<PrivateEvent[]>([]);

  useEffect(() => {
    const { auth, db } = getFirebase();
    return onAuthStateChanged(auth, async (user) => {
      if (!user) return;
      const snap = await getDoc(doc(db, "rsvps", user.uid));
      if (!snap.exists()) return;
      const stored = snap.data();
      if (isTier(stored.tier)) setStoredTier(stored.tier);
      try {
        setPrivateEvents(await myPrivateEvents());
      } catch {
        setPrivateEvents([]);
      }
    });
  }, []);

  const events = useMemo(
    () => eventsForTier(effectiveTier, config),
    [effectiveTier, config]
  );
  const meals = useMemo(() => mealsForEvents(events, config), [events, config]);
  const timeline = useMemo(
    () => scheduleTimeline(events, meals),
    [events, meals]
  );

  const days = useMemo(() => {
    const map = new Map<string, TimelineEntry[]>();
    for (const entry of timeline) {
      const key = dayKey(entry.at, config);
      const list = map.get(key);
      if (list) list.push(entry);
      else map.set(key, [entry]);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [timeline, config]);

  const [activeDay, setActiveDay] = useState<string | undefined>(
    () => days[0]?.[0]
  );

  const sectionRefs = useRef(new Map<string, HTMLDivElement>());

  useEffect(() => {
    const observer = new IntersectionObserver(
      (observed) => {
        const visible = observed.find((entry) => entry.isIntersecting);
        const key = visible?.target.getAttribute("data-day");
        if (key) setActiveDay(key);
      },
      { rootMargin: "-40% 0px -55% 0px", threshold: 0 }
    );
    for (const el of sectionRefs.current.values()) observer.observe(el);
    return () => observer.disconnect();
  }, [days]);

  const timeZoneLabel = useMemo(() => {
    const part = new Intl.DateTimeFormat(locale, {
      timeZone,
      timeZoneName: "short",
    })
      .formatToParts(new Date())
      .find((p) => p.type === "timeZoneName");
    return part?.value ?? "";
  }, [locale, timeZone]);

  return (
    <AppShell tab="schedule" tier={effectiveTier} live={live} photosTab={photosTab}>
      <header className="flex-none px-6 pb-4 pt-[max(28px,env(safe-area-inset-top))]">
        <h1 className="font-display text-[36px] leading-none text-deeptide">
          {t("title")}
        </h1>
        <p className="mt-1.5 font-sans text-[13px] text-driftwood-soft">
          {t("subtitle", {
            tz: timeZoneLabel,
            region: config.destination.shortLabel,
          })}
        </p>

        <div className="mt-5 flex gap-2">
          {days.map(([key, entries]) => {
            const date = new Date(entries[0].at);
            const weekday = new Intl.DateTimeFormat(locale, {
              weekday: "short",
              timeZone,
            }).format(date);
            const dayNum = new Intl.DateTimeFormat(locale, {
              day: "numeric",
              timeZone,
            }).format(date);
            const isActive = key === activeDay;
            return (
              <a
                key={key}
                href={`#day-${key}`}
                className={`flex-1 rounded-[12px] py-2 text-center font-sans transition-colors ${
                  isActive
                    ? "bg-deeptide text-foam"
                    : "bg-card text-driftwood-soft"
                }`}
              >
                <span className="block text-[10px] uppercase tracking-[0.08em] opacity-80">
                  {weekday}
                </span>
                <span className="block text-[15px] font-medium leading-tight">
                  {dayNum}
                </span>
              </a>
            );
          })}
        </div>
      </header>

      <div
        className="flex-1 scroll-smooth overflow-y-auto px-6 pt-1.5"
        style={{ paddingBottom: BOTTOM_TAB_BAR_HEIGHT + 24 }}
      >
        <DayList
          days={days}
          timeZone={timeZone}
          mainEventLabel={t("mainEvent")}
          signOff={t("signOff")}
          registerRef={(key, el) => {
            if (el) sectionRefs.current.set(key, el);
            else sectionRefs.current.delete(key);
          }}
        />

        {privateEvents.length > 0 && (
          <PrivateEventsSection
            events={privateEvents}
            locale={locale}
            timeZone={timeZone}
            title={t("privateTitle")}
            intro={t("privateIntro")}
            directions={t("privateDirections")}
          />
        )}
      </div>
    </AppShell>
  );
}
