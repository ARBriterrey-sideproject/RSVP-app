"use client";

/**
 * The ceremony stream, for guests who can't be on the beach.
 *
 * Three states, decided by what the couple have set and what time it is:
 *   1. no video id yet  -> "not set up yet" (the link can circulate early)
 *   2. before `startsAt` -> a countdown, no iframe (nothing to play)
 *   3. otherwise         -> the YouTube embed
 *
 * `youtube-nocookie.com` and a strict referrer policy keep the embed from
 * dropping tracking cookies before the guest has pressed play.
 */

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { AppShell } from "@/components/layout/AppShell";
import type { Tier } from "@/content/wedding";

function countdownParts(ms: number) {
  const totalMinutes = Math.max(0, Math.ceil(ms / 60_000));
  return {
    days: Math.floor(totalMinutes / 1440),
    hours: Math.floor((totalMinutes % 1440) / 60),
    minutes: totalMinutes % 60,
  };
}

export function LiveScreen({
  videoId,
  startsAt,
  // The window's end is part of the contract but nothing ends the embed: a
  // stream that overruns the ceremony should keep playing.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  endsAt,
  tier,
  initialNow,
  live = false,
}: {
  videoId: string | null;
  startsAt: string;
  endsAt: string;
  tier?: Tier;
  /** Dev-only `?asOf=` anchor; time keeps flowing from it. */
  initialNow?: Date;
  /** Inside the wedding window: the tab bar then carries Chat and Photos. */
  live?: boolean;
}) {
  const t = useTranslations("live");

  const [offsetMs] = useState(() =>
    initialNow ? initialNow.getTime() - Date.now() : 0
  );
  const [now, setNow] = useState(() => Date.now() + offsetMs);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now() + offsetMs), 15_000);
    return () => clearInterval(id);
  }, [offsetMs]);

  const remaining = Date.parse(startsAt) - now;
  const started = remaining <= 0;

  let body;
  if (!videoId) {
    body = (
      <div className="rounded-card border border-driftwood/[0.08] bg-foam px-5 py-6 text-center">
        <p className="font-serif text-[20px] font-light text-driftwood">
          {t("notSetUp.title")}
        </p>
        <p className="mt-2 font-sans text-[13px] leading-[1.6] text-driftwood-soft">
          {t("notSetUp.body")}
        </p>
      </div>
    );
  } else if (!started) {
    const { days, hours, minutes } = countdownParts(remaining);
    body = (
      <div
        data-testid="live-countdown"
        className="rounded-card border border-driftwood/[0.08] bg-foam px-5 py-6 text-center"
      >
        <p className="font-serif text-[20px] font-light text-driftwood">
          {t("countdown.title")}
        </p>
        <p className="mt-3 font-display text-[38px] leading-none text-deeptide">
          {days >= 1
            ? t("countdown.days", { d: days, h: hours })
            : t("countdown.hours", { h: hours, m: minutes })}
        </p>
        <p className="mt-3 font-sans text-[13px] leading-[1.6] text-driftwood-soft">
          {t("countdown.body")}
        </p>
      </div>
    );
  } else {
    body = (
      <div className="overflow-hidden rounded-card border border-driftwood/[0.08] bg-foam">
        <div className="aspect-video w-full">
          <iframe
            className="size-full"
            src={`https://www.youtube-nocookie.com/embed/${videoId}?rel=0&modestbranding=1`}
            title={t("iframeTitle")}
            allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
            allowFullScreen
            referrerPolicy="strict-origin-when-cross-origin"
          />
        </div>
      </div>
    );
  }

  return (
    <AppShell tab="today" tier={tier} live={live}>
      <div className="flex-1 overflow-y-auto px-6 pb-24 pt-[max(48px,env(safe-area-inset-top))]">
        <p className="font-sans text-[9.5px] font-semibold uppercase tracking-[0.28em] text-driftwood-faint">
          {t("eyebrow")}
        </p>
        <h1 className="mb-5 mt-2 font-display text-[40px] leading-[1.05] text-driftwood">
          {t("title")}
        </h1>
        {body}
      </div>
    </AppShell>
  );
}
