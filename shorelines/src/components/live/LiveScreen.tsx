"use client";

/**
 * The ceremony stream, for guests who can't be on the beach.
 *
 * Decided by what the couple have set and what time it is:
 *   1. nothing set        -> "starts soon" (the page can circulate early)
 *   2. a Facebook address -> Facebook's player, straight away: the address
 *      only exists once the camera is live, so there is nothing to count to
 *   3. a YouTube id       -> a countdown before `startsAt`, then the embed
 *
 * The page re-reads itself while it is open, so a guest who is already waiting
 * gets the video without reloading, and gets the new one if the stream drops
 * and is restarted under another address. An unchanged address keeps the same
 * iframe, so a refresh never interrupts playback.
 *
 * A cross-origin player can't tell this page that it failed, so the Facebook
 * case always carries a plain link to the video rather than waiting for an
 * error that will never arrive.
 *
 * `youtube-nocookie.com` and a strict referrer policy keep the embed from
 * dropping tracking cookies before the guest has pressed play.
 */

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { AppShell } from "@/components/layout/AppShell";
import type { LiveStream } from "@/content/overlay";
import type { Tier } from "@/content/wedding";
import { facebookEmbedSrc } from "@/lib/wedding/facebook";

const REFRESH_MS = 30_000;

function countdownParts(ms: number) {
  const totalMinutes = Math.max(0, Math.ceil(ms / 60_000));
  return {
    days: Math.floor(totalMinutes / 1440),
    hours: Math.floor((totalMinutes % 1440) / 60),
    minutes: totalMinutes % 60,
  };
}

export function LiveScreen({
  stream,
  startsAt,
  // The window's end is part of the contract but nothing ends the embed: a
  // stream that overruns the ceremony should keep playing.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  endsAt,
  tier,
  initialNow,
  live = false,
}: {
  stream: LiveStream | null;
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

  const router = useRouter();
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible") router.refresh();
    };
    const id = setInterval(refresh, REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [router]);

  const remaining = Date.parse(startsAt) - now;
  const started = remaining <= 0;

  let body;
  if (!stream) {
    body = (
      <div className="rounded-card border border-driftwood/[0.08] bg-foam px-5 py-6 text-center">
        <p className="font-serif text-[20px] font-light text-driftwood">
          {t("startsSoon.title")}
        </p>
        <p className="mt-2 font-sans text-[13px] leading-[1.6] text-driftwood-soft">
          {t("startsSoon.body")}
        </p>
      </div>
    );
  } else if (stream.kind === "facebook") {
    body = (
      <>
        <div className="overflow-hidden rounded-card border border-driftwood/[0.08] bg-foam">
          <div className="aspect-video w-full">
            <iframe
              key={stream.url}
              className="size-full"
              src={facebookEmbedSrc(stream.url)}
              title={t("iframeTitle")}
              allow="autoplay; clipboard-write; encrypted-media; picture-in-picture; web-share; fullscreen"
              allowFullScreen
              scrolling="no"
              referrerPolicy="strict-origin-when-cross-origin"
            />
          </div>
        </div>
        <p className="mt-4 text-center font-sans text-[14px] leading-[1.6]">
          <a
            href={stream.url}
            target="_blank"
            rel="noreferrer"
            className="text-coral-ink underline underline-offset-4"
          >
            {t("onFacebook")}
          </a>
        </p>
      </>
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
            src={`https://www.youtube-nocookie.com/embed/${stream.videoId}?rel=0&modestbranding=1`}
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
