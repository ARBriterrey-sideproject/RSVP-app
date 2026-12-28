"use client";

/**
 * Screen 1e, "Today" — identity file lines 604-703.
 *
 * The other half of "one app, one link, two phases": `page.tsx` swaps this in
 * for `InviteLanding` once `isWeddingLive(config)` is true, on the same tier
 * link the guest has always had. Client, not server, for the same reason as
 * `ScheduleScreen` — the stored tier, the guest's name and which events they
 * actually said yes to can only come from their own Firestore document, never
 * the URL they arrived on.
 *
 * Two deliberate departures from the mockup, both explained where they
 * happen below: "High tide" becomes "Feels like" (Open-Meteo has no tide
 * data, and this app doesn't invent facts it can't source — see the
 * room-block card precedent in CLAUDE.md), and the bare countdown numeral
 * becomes a translated, unit-labelled duration.
 */

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { onAuthStateChanged } from "firebase/auth";
import { onSnapshot } from "firebase/firestore";
import { getFirebase } from "@/lib/firebase/client";
import { useGuestRsvp } from "@/components/today/useGuestRsvp";
import { InstallBanner } from "@/components/today/InstallBanner";
import { PushOptInCard } from "@/components/push/PushOptInCard";
import { isRemoteGuest } from "@/lib/guest/remote";
import {
  pollFromDoc,
  pollsQuery,
  type Poll,
} from "@/lib/firebase/polls";
import { SongQueue } from "@/components/today/SongQueue";
import {
  Card,
  GROUP_GAP,
  HeroCard,
  PlainList,
  SectionHeading,
  WITHIN_GAP,
} from "@/components/levels";
import {
  forecastable,
  readWeather,
  weatherPoint,
  weatherRequestUrl,
} from "@/lib/wedding/weather";
import {
  ACCENT_FILL,
  dayKey,
  eventsForTier,
  mealsForEvents,
  scheduleTimeline,
  tierCode,
  type EmergencyContact,
  type Tier,
  type TimelineEntry,
  type WeddingConfig,
} from "@/content/wedding";
import {
  colourName,
  eventCopy,
  scheduleCopy,
  type Lookup,
} from "@/i18n/weddingCopy";
import { DressColours } from "@/components/DressColours";
import { BOTTOM_TAB_BAR_HEIGHT } from "@/components/nav/BottomTabBar";
import { GuestSignOut } from "@/components/auth/GuestSignOut";
import { AppShell } from "@/components/layout/AppShell";
import { Palm } from "@/components/motifs";
import { ScallopEdge } from "@/components/rsvp/ui";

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

/** N/NE/E/.../NW from a wind bearing — a real derivation, not an invented fact. */
function compassPoint(deg: number): string {
  const points = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  return points[Math.round(deg / 45) % 8];
}

/** Formats a bare "HH:MM" (Open-Meteo's local-time strings) without touching the browser's own zone. */
function formatClock(hhmm: string, locale: string): string {
  const [h, m] = hhmm.split(":").map(Number);
  return new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(new Date(2000, 0, 1, h, m));
}

type Weather = {
  /** The day's forecast high rather than "now" (a day other than today). */
  forecast: boolean;
  tempC: number;
  apparentC: number;
  windKmh: number;
  windCompass: string;
  sunsetLabel: string;
  condition: "clear" | "cloudy" | "rain" | "storm" | "other";
} | null;

function conditionBucket(code: number): "clear" | "cloudy" | "rain" | "storm" | "other" {
  if (code === 0) return "clear";
  if (code <= 3 || code === 45 || code === 48) return "cloudy";
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return "rain";
  if (code >= 95) return "storm";
  return "other";
}

function LaterRow({
  entry,
  t,
  locale,
  timeZone,
}: {
  entry: TimelineEntry;
  t: Lookup;
  locale: string;
  timeZone: string;
}) {
  const isMeal = entry.kind === "meal";
  const name = isMeal
    ? scheduleCopy(t, entry.item).name
    : eventCopy(t, entry.event).name;
  const sub = isMeal
    ? scheduleCopy(t, entry.item).note
    : `${eventCopy(t, entry.event).daypart} · ${eventCopy(t, entry.event).venueShort}`;
  const dotClass = isMeal ? "bg-hairline" : ACCENT_FILL[entry.event.accent];

  return (
    <div className="flex items-center gap-3 py-3">
      <div className="w-[46px] flex-none font-sans text-[13px] text-driftwood">
        {timeParts(entry.at, locale, timeZone).main}
      </div>
      <span className={`size-[7px] flex-none rounded-full ${dotClass}`} />
      <div className="flex-1">
        <p className="font-sans text-[14px] leading-[1.3] text-driftwood">
          {name}
        </p>
        {sub && (
          <p className="mt-0.5 font-sans text-[12px] leading-[1.4] text-driftwood-soft">
            {sub}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * An open poll's turnout, not its answers: results stay hidden until the poll
 * closes (see "Live polls" in functions/src/index.ts).
 */
function PollMiniRow({ poll }: { poll: Poll }) {
  const pct =
    poll.eligibleCount > 0
      ? Math.min(100, (poll.voteCount / poll.eligibleCount) * 100)
      : 0;

  return (
    <div>
      <p className="font-sans text-[13px] leading-[1.35] text-driftwood">
        {poll.question}
      </p>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-driftwood/10">
        <div className="h-full rounded-full bg-deeptide" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/**
 * Mirrors SONG_REQUEST_CUTOFF_MS in functions/src/index.ts. Only decides
 * whether to show the queue at all; the server re-checks every request and
 * vote against the real start time.
 */
const SONG_REQUEST_CUTOFF_MS = 30 * 60 * 1000;

/**
 * What a guest sees in the queue's place when `submitSongRequest` would only
 * refuse them: signed out, or holding only an anonymous session. No RSVP is
 * needed (assertCanUseSongQueue in functions/src/index.ts), so the way in is
 * the venue sign-in at /join, which brings them back here afterwards.
 */
function SongRequestSignInPrompt({ tier, t }: { tier: Tier; t: Lookup }) {
  return (
    <Card className="px-5 py-4.5">
      <p className="font-sans text-[9.5px] font-semibold uppercase tracking-[0.28em] text-driftwood-soft">
        {t("songRequests.title")}
      </p>
      <Link
        href={`/join?next=${encodeURIComponent(`/today?tier=${tierCode(tier)}`)}`}
        className="mt-1.5 inline-block py-1.5 font-sans text-[13px] font-medium text-coral-ink underline underline-offset-4"
      >
        {t("songRequests.signIn")}
      </Link>
    </Card>
  );
}

const SONG_SECTION_ID = "song-requests";

/** A level-3 link: a row in a plain list, no box. */
function PlainLinkRow({
  href,
  title,
  body,
  cta,
}: {
  href: string;
  title: string;
  body: string;
  cta: string;
}) {
  return (
    <Link href={href} className="flex items-center justify-between gap-3 py-3.5">
      <div className="min-w-0">
        <p className="font-sans text-[14px] leading-[1.3] text-driftwood">{title}</p>
        <p className="mt-0.5 font-sans text-[12.5px] leading-[1.5] text-driftwood-soft">
          {body}
        </p>
      </div>
      <span className="flex-none font-sans text-[11.5px] font-medium text-coral-ink">
        {cta}
      </span>
    </Link>
  );
}

/**
 * One emergency contact as a tap-to-call row. The name and role are typed into
 * the dashboard in English, so they show as typed in every locale; the phone
 * keeps its spaces on screen and loses them in the `tel:` link.
 */
function ContactRow({ contact, cta }: { contact: EmergencyContact; cta: string }) {
  return (
    <a
      href={`tel:${contact.phone.replace(/[^\d+]/g, "")}`}
      className="flex items-center justify-between gap-3 py-3.5"
    >
      <div className="min-w-0">
        <p className="font-sans text-[14px] leading-[1.3] text-driftwood">{contact.name}</p>
        <p className="mt-0.5 font-sans text-[12.5px] leading-[1.5] text-driftwood-soft">
          {contact.role} · {contact.phone}
        </p>
      </div>
      <span className="flex-none font-sans text-[11.5px] font-medium text-coral-ink">{cta}</span>
    </a>
  );
}

export function TodayScreen({
  tier,
  config,
  initialNow,
  songRequestsOverride,
  hasStream = false,
  songQueueOffEventIds = [],
  contacts = [],
}: {
  tier: Tier;
  /** Live config — literal plus the couple's runtime overrides — from the server wrapper. */
  config: WeddingConfig;
  /**
   * Dev-only anchor for "now", passed down from a `?asOf=` search param so this
   * screen can be reached and tested before the real wedding window opens.
   * Time still ticks forward in real time from this point — it isn't frozen.
   */
  initialNow?: Date;
  /** Lifts the 30-minute song-request cutoff entirely — read from `config/live` in `page.tsx`. */
  songRequestsOverride?: boolean;
  /** The couple have set a ceremony stream. */
  hasStream?: boolean;
  /** Events whose song queue the admin switched off — no banner, no now-playing. */
  songQueueOffEventIds?: string[];
  /** The people to ring for help — `config/live`'s emergency contacts, edited from the dashboard. */
  contacts?: EmergencyContact[];
}) {
  const t = useTranslations("today");
  const tLive = useTranslations("live");
  const tWedding = useTranslations("wedding");
  const tLanding = useTranslations("landing");
  const locale = useLocale();
  const timeZone = config.dates.timeZone;

  const [nowOffsetMs] = useState(() =>
    initialNow ? initialNow.getTime() - Date.now() : 0
  );
  const [now, setNow] = useState(() => new Date(Date.now() + nowOffsetMs));
  useEffect(() => {
    const id = setInterval(
      () => setNow(new Date(Date.now() + nowOffsetMs)),
      30_000
    );
    return () => clearInterval(id);
  }, [nowOffsetMs]);

  // Same pattern as ScheduleScreen and RsvpFlow: the stored tier, guest name
  // and per-event replies can only come from the guest's own Firestore
  // document, never the link they arrived on. Shared with UpcomingScreen.
  const {
    verified,
    storedTier,
    guestName,
    perEventAttendance,
    recoveryCode,
    loaded,
  } = useGuestRsvp();
  const remote = isRemoteGuest({ loaded, perEventAttendance });
  const effectiveTier = storedTier ?? tier;

  const eligible = useMemo(
    () => eventsForTier(effectiveTier, config),
    [effectiveTier, config]
  );
  // A guest who hasn't replied yet (no RSVP doc) sees everything they're
  // eligible for; one who has sees only what they actually said yes to.
  const attending = useMemo(
    () =>
      perEventAttendance
        ? eligible.filter((event) => perEventAttendance[event.id] === true)
        : eligible,
    [eligible, perEventAttendance]
  );

  const today = dayKey(now.toISOString(), config);
  const todayEvents = useMemo(
    () => attending.filter((event) => dayKey(event.startsAt, config) === today),
    [attending, config, today]
  );
  const todayMeals = useMemo(() => {
    const meals = mealsForEvents(attending, config);
    return meals.filter((item) => dayKey(item.startsAt, config) === today);
  }, [attending, config, today]);
  const todayTimeline = useMemo(
    () => scheduleTimeline(todayEvents, todayMeals),
    [todayEvents, todayMeals]
  );

  const nextEvent = todayEvents.find(
    (event) => Date.parse(event.startsAt) > now.getTime()
  );
  const currentEvent = todayEvents.find(
    (event) =>
      Date.parse(event.startsAt) <= now.getTime() &&
      now.getTime() < Date.parse(event.endsAt)
  );
  const laterEntries = todayTimeline.filter((entry) => {
    if (Date.parse(entry.at) <= now.getTime()) return false;
    if (nextEvent && entry.kind === "event" && entry.event.id === nextEvent.id)
      return false;
    return true;
  });

  const hourInTz = Number(
    new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      hourCycle: "h23",
      timeZone,
    }).format(now)
  );
  const period =
    hourInTz < 12 ? "morning" : hourInTz < 17 ? "afternoon" : "evening";

  const eyebrowDate = new Intl.DateTimeFormat(locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone,
  }).format(now);

  const firstToday = todayEvents[0];
  const lastToday = todayEvents[todayEvents.length - 1];
  const firstTime = firstToday
    ? (() => {
        const p = timeParts(firstToday.startsAt, locale, timeZone);
        return `${p.main} ${p.meridiem}`.trim();
      })()
    : "";
  const summary = t("summary", {
    count: todayEvents.length,
    first: firstToday ? eventCopy(tWedding, firstToday).name : "",
    firstTime,
    last:
      todayEvents.length > 1 && lastToday
        ? eventCopy(tWedding, lastToday).name
        : "",
  });

  const countdown = useMemo(() => {
    if (!nextEvent) return null;
    const ms = Math.max(0, Date.parse(nextEvent.startsAt) - now.getTime());
    const totalMinutes = Math.round(ms / 60000);
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes;
    if (days >= 1) return t("countdown.days", { d: days });
    if (hours >= 1) return t("countdown.hours", { h: hours });
    return t("countdown.minutes", { m: minutes });
  }, [nextEvent, now, t]);

  // One entry per event, not per distinct label: two ceremonies can share a
  // dress-code line but not a palette, and the colours are the point now.
  const dressCodes = useMemo(
    () =>
      todayEvents.map((event) => {
        const copy = eventCopy(tWedding, event);
        return {
          id: event.id,
          name: copy.name,
          label: copy.dressCode,
          accent: event.accent,
          palette: event.dressPalette,
        };
      }),
    [todayEvents, tWedding]
  );

  /*
   * Weather for the venue of the event the guest is heading to, on the day
   * being viewed (which `?asOf=` can move): see src/lib/wedding/weather.ts.
   * Keyed on primitives so the 30-second clock doesn't refetch it.
   */
  const point = weatherPoint(
    [currentEvent, nextEvent, todayEvents[0]],
    config.destination.coordinates
  );
  const realToday = dayKey(new Date().toISOString(), config);
  const canForecast = forecastable(today, realToday);
  // Tagged with the request it answers, so a reading for another day or venue
  // is never shown — no synchronous reset needed when either changes.
  const weatherKey = `${today}|${point.lat}|${point.lng}`;
  const [reading, setReading] = useState<{ key: string; value: Weather }>({
    key: "",
    value: null,
  });
  const weather = canForecast && reading.key === weatherKey ? reading.value : null;
  useEffect(() => {
    if (!canForecast) return;
    const controller = new AbortController();
    const url = weatherRequestUrl({
      point: { lat: point.lat, lng: point.lng },
      timeZone,
      day: today,
      includeCurrent: today === realToday,
    });
    const key = `${today}|${point.lat}|${point.lng}`;
    fetch(url, { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        const parsed = readWeather(data);
        setReading({
          key,
          value: parsed && {
            forecast: parsed.forecast,
            tempC: parsed.tempC,
            apparentC: parsed.apparentC,
            windKmh: parsed.windKmh,
            windCompass: compassPoint(parsed.windDeg),
            sunsetLabel: parsed.sunset ? formatClock(parsed.sunset, locale) : "",
            condition: conditionBucket(parsed.weatherCode),
          },
        });
      })
      .catch(() => {
        // Offline or refused: no forecast is better than a fabricated one —
        // the card just stays hidden.
        if (!controller.signal.aborted) setReading({ key, value: null });
      });
    return () => controller.abort();
  }, [canForecast, point.lat, point.lng, today, realToday, timeZone, locale]);

  // DJ requests belong to the Sangeet alone (mirrors submitSongRequest).
  const songEvent = todayEvents.find((event) => event.id === "sangeet");
  const songRequestsOpen = useMemo(() => {
    if (!songEvent) return false;
    if (songQueueOffEventIds.includes(songEvent.id)) return false;
    if (songRequestsOverride) return true;
    return now.getTime() < Date.parse(songEvent.startsAt) - SONG_REQUEST_CUTOFF_MS;
  }, [songEvent, now, songRequestsOverride, songQueueOffEventIds]);

  /*
   * The Up next card's two actions. Polls: the poll page, unless this guest is
   * watching from afar (the polls card below is hidden for them too). Song
   * requests: only while the existing song UI would show itself — the Sangeet,
   * queue on, before the cutoff — and it opens that UI rather than a new one.
   */
  const showPollsAction = !remote;
  const showSongAction = Boolean(songEvent && songRequestsOpen);
  const [songOpenRequest, setSongOpenRequest] = useState(0);
  function openSongRequests() {
    setSongOpenRequest((n) => n + 1);
    requestAnimationFrame(() =>
      document
        .getElementById(SONG_SECTION_ID)
        ?.scrollIntoView({ behavior: "smooth", block: "start" })
    );
  }
  const songRequestsOverrideActive = Boolean(
    songRequestsOverride &&
      songEvent &&
      now.getTime() >= Date.parse(songEvent.startsAt) - SONG_REQUEST_CUTOFF_MS
  );

  // Polls are readable only when signed in, so the listener follows the
  // session: none while signed out (it would only be refused), a fresh one
  // after sign-in, and torn down the moment the guest signs out.
  const [pollsUid, setPollsUid] = useState<string | null>(null);
  useEffect(() => {
    const { auth } = getFirebase();
    return onAuthStateChanged(auth, (user) => setPollsUid(user?.uid ?? null));
  }, []);

  const [openPolls, setOpenPolls] = useState<Poll[]>([]);
  useEffect(() => {
    if (!pollsUid) return;
    const { db } = getFirebase();
    return onSnapshot(
      pollsQuery(db),
      (snap) => {
        setOpenPolls(
          snap.docs.map((d) => pollFromDoc(d)).filter((poll) => poll.status === "open")
        );
      },
      () => setOpenPolls([])
    );
  }, [pollsUid]);
  const shownPolls = pollsUid ? openPolls : [];

  const weddingEvent = config.events.find((e) => e.id === "wedding");
  const daysToWedding = weddingEvent
    ? Math.round(
        (Date.parse(dayKey(weddingEvent.startsAt, config)) -
          Date.parse(today)) /
          86_400_000
      )
    : 0;

  // Everything below is the guest's *own* day, derived from a reply that takes
  // a round trip to read. Rendering before it lands shows every tier-eligible
  // event — including ones they declined — and then silently drops them a
  // moment later, which reads as the app changing its mind. UpcomingScreen
  // holds its reply card back the same way.
  if (!loaded) {
    return (
      <AppShell tab="today" tier={effectiveTier}>
        <div className="flex-1" aria-busy="true" />
      </AppShell>
    );
  }

  return (
    <AppShell tab="today" tier={effectiveTier}>
      <div
        className="flex-1 overflow-y-auto overflow-x-hidden"
        style={{ paddingBottom: BOTTOM_TAB_BAR_HEIGHT + 24 }}
      >
        {/* Breaks out of AppShell's max-w-content wrapper to stay full-bleed:
            `left-1/2 -translate-x-1/2 w-screen` recenters on the viewport
            regardless of the capped parent's own width/position.

            The text and the palm sit in their own `max-w-content` box rather
            than in the header directly. `overflow-x: auto` does NOT clip an
            overflowing child back to the container's column — it makes the
            overflow *scrollable*, which on a viewport wider than the content
            column left this pane with a genuine, empty horizontal scrollbar
            (confirmed via scrollWidth/clientWidth: at 1920px wide,
            scrollWidth was 1920 against a 672px clientWidth). `overflow-x-hidden`
            keeps the breakout purely visual, matching RsvpFlow's scroll
            container, which already carries the same pairing for the same
            reason (its "done" banner does the same full-bleed trick). Centring
            the text here still keeps it inside the visible band on desktop. */}
        <header className="relative left-1/2 w-screen -translate-x-1/2 overflow-hidden bg-[linear-gradient(165deg,var(--color-deeptide)_0%,var(--color-shallows-bright)_55%,var(--color-shallows)_100%)] pb-[34px] pt-[max(60px,env(safe-area-inset-top))]">
          <div className="animate-tide pointer-events-none absolute inset-0 bg-[radial-gradient(50%_45%_at_25%_25%,rgba(226,138,118,0.45),transparent_70%),radial-gradient(45%_45%_at_85%_60%,rgba(255,236,200,0.55),transparent_70%)]" />
          <div className="relative mx-auto w-full max-w-content px-6">
            <Palm
              className="animate-sway-b pointer-events-none absolute -right-2 -top-16 w-[170px] opacity-[0.28]"
              short
            />
            <p className="font-sans text-[9.5px] font-semibold uppercase tracking-[0.34em] text-foam/75">
              {eyebrowDate}
            </p>
            <p className="mt-2.5 font-display text-[44px] leading-[1.05] text-foam">
              {guestName
                ? t("greetingWithName", { greeting: t(`greeting.${period}`), name: guestName })
                : t(`greeting.${period}`)}
            </p>
            <p className="mt-2.5 max-w-[270px] font-sans text-[13.5px] leading-[1.6] text-foam/90 md:max-w-[420px]">
              {summary}
            </p>
          </div>
          <ScallopEdge className="text-sand" />
        </header>

        {nextEvent && (
          <section className="px-6 pt-4.5">
            <HeroCard>
              <p className="font-sans text-[10px] font-semibold uppercase tracking-[0.28em] text-foam/85">
                {t("upNext")}
              </p>
              <p className="mt-2 font-display text-[32px] leading-[1.05] text-foam">
                {eventCopy(tWedding, nextEvent).name}
              </p>
              <div className="mt-3 flex flex-wrap items-end justify-between gap-x-4 gap-y-1">
                <p className="flex items-baseline gap-1.5" data-testid="up-next-time">
                  <span className="font-serif text-[46px] font-medium leading-none text-foam">
                    {timeParts(nextEvent.startsAt, locale, timeZone).main}
                  </span>
                  <span className="font-sans text-[13px] font-medium uppercase tracking-[0.08em] text-foam/90">
                    {timeParts(nextEvent.startsAt, locale, timeZone).meridiem}
                  </span>
                </p>
                <p className="pb-1 font-sans text-[12.5px] text-foam/90">
                  {countdown} {t("fromNow")}
                </p>
              </div>
              <p className="mt-1.5 font-sans text-[13px] text-foam/90">
                {eventCopy(tWedding, nextEvent).venueShort}
              </p>
              {showPollsAction || showSongAction ? (
                <div className="mt-4 flex gap-2">
                  {showPollsAction ? (
                    <Link
                      href={`/polls?tier=${tierCode(effectiveTier)}`}
                      className="flex-1 rounded-pill bg-foam px-3 py-3 text-center font-sans text-[12.5px] font-medium text-deeptide"
                    >
                      {t("actions.polls")}
                    </Link>
                  ) : null}
                  {showSongAction ? (
                    <button
                      type="button"
                      onClick={openSongRequests}
                      aria-controls={SONG_SECTION_ID}
                      className="flex-1 rounded-pill border border-foam/60 px-3 py-2.5 text-center font-sans text-[12.5px] font-medium text-foam"
                    >
                      {t("actions.songRequests")}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </HeroCard>
          </section>
        )}

        {/* The one-time notifications ask. A guest watching from afar gets
            neither ping (polls and the song queue are for the venue). */}
        {loaded && !remote ? <PushOptInCard className="px-6 pt-4.5" /> : null}

        {weather || dressCodes.length > 0 ? (
          <section className={`px-6 ${GROUP_GAP}`}>
            <SectionHeading>{t("sections.conditions")}</SectionHeading>
            <div className={`flex flex-col ${WITHIN_GAP}`}>
              {weather && (
                <Card className="flex items-center gap-4 px-5 py-4.5">
                  <div className="flex-none text-center">
                    <p className="font-serif text-[34px] leading-none text-driftwood">
                      {weather.tempC}°
                    </p>
                    <p className="mt-1.5 font-sans text-[10px] uppercase tracking-[0.14em] text-driftwood-soft">
                      {t(`weather.condition.${weather.condition}`)}
                    </p>
                    {weather.forecast ? (
                      <p className="mt-1 font-sans text-[10px] text-driftwood-soft">
                        {t("weather.forecastHigh")}
                      </p>
                    ) : null}
                  </div>
                  <div className="h-13 w-px flex-none bg-driftwood/10" />
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5 font-sans text-[12.5px] text-driftwood-soft">
                    <div className="flex justify-between gap-2">
                      <span>{t("weather.feelsLike")}</span>
                      <span className="text-driftwood">{weather.apparentC}°</span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span>{t("weather.sunset")}</span>
                      <span className="text-driftwood">{weather.sunsetLabel}</span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span>{t("weather.seaBreeze")}</span>
                      <span className="whitespace-nowrap text-driftwood">
                        {weather.windKmh} km/h {weather.windCompass}
                      </span>
                    </div>
                  </div>
                </Card>
              )}

              {dressCodes.length > 0 && (
                <Card
                  accent={dressCodes.length === 1 ? dressCodes[0].accent : undefined}
                  className="px-5 py-4.5"
                >
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="font-sans text-[10px] font-semibold uppercase tracking-[0.24em] text-driftwood-soft">
                      {t("dressCode.title")}
                    </p>
                    <Link
                      href={`/schedule?tier=${tierCode(effectiveTier)}`}
                      className="flex-none font-sans text-[11.5px] text-coral-ink"
                    >
                      {t("dressCode.fullGuide")}
                    </Link>
                  </div>
                  <ul className="mt-3 flex flex-col gap-3.5">
                    {dressCodes.map((d) => (
                      <li
                        key={d.id}
                        className={dressCodes.length > 1 ? "relative pl-3.5" : undefined}
                      >
                        {dressCodes.length > 1 && (
                          <>
                            {/* One strip per ceremony when a day has several. */}
                            <span
                              aria-hidden
                              className={`absolute inset-y-0.5 left-0 w-[3px] rounded-full ${ACCENT_FILL[d.accent]}`}
                            />
                            <p className="mb-1.5 font-display text-[20px] leading-none text-driftwood">
                              {d.name}
                            </p>
                          </>
                        )}
                        <DressColours
                          defaultOpen
                          palette={d.palette}
                          accent={d.accent}
                          dressCode={d.label}
                          colourLabel={(name) => colourName(tWedding, name)}
                          seeLabel={tLanding("seeColours")}
                          hideLabel={tLanding("hideColours")}
                        />
                      </li>
                    ))}
                  </ul>
                  <p className="mt-3 font-sans text-[12px] leading-[1.6] text-driftwood-soft">
                    {t("dressCode.footnote")}
                  </p>
                </Card>
              )}
            </div>
          </section>
        ) : null}

        {laterEntries.length > 0 && (
          <section className={`px-6 ${GROUP_GAP}`}>
            <SectionHeading>{t("laterToday")}</SectionHeading>
            <PlainList>
              {laterEntries.map((entry) => (
                <LaterRow
                  key={entry.kind === "meal" ? `meal-${entry.item.id}` : `event-${entry.event.id}`}
                  entry={entry}
                  t={tWedding}
                  locale={locale}
                  timeZone={timeZone}
                />
              ))}
            </PlainList>
          </section>
        )}

        <section className={`px-6 ${GROUP_GAP}`}>
          <SectionHeading>{t("sections.joinIn")}</SectionHeading>
          {songEvent && songRequestsOpen ? (
            <div className={`mb-4 flex flex-col ${WITHIN_GAP}`}>
              {songEvent && songRequestsOpen && (
                <div id={SONG_SECTION_ID} className="scroll-mt-4">
                  {verified ? (
                    <SongQueue
                      key={songOpenRequest}
                      defaultOpen={songOpenRequest > 0}
                      event={songEvent}
                      eventLabel={eventCopy(tWedding, songEvent).name}
                      overrideActive={songRequestsOverrideActive}
                      t={t}
                    />
                  ) : (
                    <SongRequestSignInPrompt tier={effectiveTier} t={t} />
                  )}
                </div>
              )}
            </div>
          ) : null}

          <PlainList>
            {!pollsUid && !nextEvent && showPollsAction && (
              <Link
                href={`/polls?tier=${tierCode(effectiveTier)}`}
                className="block py-3.5 font-sans text-[14px] text-coral-ink"
              >
                {t("actions.polls")}
              </Link>
            )}
            {!remote && shownPolls.length > 0 && (
              <Link
                href={`/polls?tier=${tierCode(effectiveTier)}`}
                className="block py-3.5"
              >
                <p className="flex items-baseline justify-between gap-3 font-sans text-[14px] text-driftwood">
                  <span>{t("polls.title")}</span>
                  <span className="flex-none text-[11.5px] font-medium text-coral-ink">
                    {t("polls.cta")}
                  </span>
                </p>
                <div className="mt-2.5 flex flex-col gap-3">
                  {shownPolls.slice(0, 2).map((poll) => (
                    <PollMiniRow key={poll.id} poll={poll} />
                  ))}
                </div>
              </Link>
            )}

            {hasStream && (
              <PlainLinkRow
                href={`/live?tier=${tierCode(effectiveTier)}`}
                title={tLive("card.title")}
                body={tLive("card.body")}
                cta={tLive("card.cta")}
              />
            )}

            <PlainLinkRow
              href={`/memories?tier=${tierCode(effectiveTier)}`}
              title={t("memories.title")}
              body={t("memories.body")}
              cta={t("memories.cta")}
            />
          </PlainList>
        </section>

        {contacts.length > 0 && (
          <section className={`px-6 ${GROUP_GAP}`}>
            <SectionHeading>{t("contacts.title")}</SectionHeading>
            <PlainList>
              {contacts.map((contact) => (
                <ContactRow key={contact.id} contact={contact} cta={t("contacts.call")} />
              ))}
            </PlainList>
          </section>
        )}

        <div className="flex flex-col items-center gap-2 px-6 pb-6 pt-7 text-center">
          <p className="font-display text-[19px] leading-none text-driftwood-faint">
            {daysToWedding > 0
              ? t("signOff.before", { days: daysToWedding })
              : t("signOff.after")}
          </p>
          <GuestSignOut className="mt-5" />
        </div>
      </div>
      {perEventAttendance && <InstallBanner recoveryCode={recoveryCode} />}
    </AppShell>
  );
}
