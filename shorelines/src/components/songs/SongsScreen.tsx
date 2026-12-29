"use client";

/**
 * /songs — where guests ask the DJ for a song at the Sangeet and vote on what
 * others have asked for. Everything sent here lands live on /dashboard/dj.
 *
 * The Today screen links here only while requests are being taken, but the page
 * stands on its own too: past the cutoff it still shows the queue, read-only,
 * and says requests are closed.
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { AppShell } from "@/components/layout/AppShell";
import { SongQueue } from "@/components/today/SongQueue";
import { useGuestRsvp } from "@/components/today/useGuestRsvp";
import {
  eventsForTier,
  tierCode,
  type Tier,
  type WeddingConfig,
} from "@/content/wedding";
import { eventCopy } from "@/i18n/weddingCopy";
import { isRemoteGuest } from "@/lib/guest/remote";
import {
  SONG_EVENT_ID,
  songRequestState,
  takesSongRequests,
} from "@/lib/wedding/songRequestWindow";

export function SongsScreen({
  tier,
  config,
  initialNow,
  songRequestsOverride,
  songQueueOffEventIds,
}: {
  tier: Tier;
  config: WeddingConfig;
  /** Testing clock (`?asOf=`); real time when absent. */
  initialNow?: Date;
  songRequestsOverride: boolean;
  songQueueOffEventIds: string[];
}) {
  const t = useTranslations("today");
  const tWedding = useTranslations("wedding");
  const { loaded, storedTier, perEventAttendance } = useGuestRsvp();
  const remote = isRemoteGuest({ loaded, perEventAttendance });
  const effectiveTier = storedTier ?? tier;

  // Ticks, so a page left open closes itself at the cutoff.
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

  const event = eventsForTier(effectiveTier, config).find(
    (e) => e.id === SONG_EVENT_ID
  );
  const state = songRequestState({
    event,
    now,
    override: songRequestsOverride,
    queueOffEventIds: songQueueOffEventIds,
  });

  return (
    <AppShell bell={!remote}>
      <header className="flex-none px-6 pt-8 pb-3">
        <Link
          href={`/?tier=${tierCode(effectiveTier)}`}
          className="font-sans text-[12.5px] font-medium text-driftwood-faint"
        >
          {t("songRequests.back")}
        </Link>
        <h1 className="mt-2 font-serif text-2xl text-deeptide">
          {t("songRequests.title")}
        </h1>
      </header>
      <div className="flex-1 overflow-y-auto px-6 pb-8">
        {!event || state === "unavailable" ? (
          <p className="pt-8 text-center font-sans text-sm text-driftwood-soft">
            {t("songRequests.unavailable")}
          </p>
        ) : (
          <SongQueue
            event={event}
            eventLabel={eventCopy(tWedding, event).name}
            overrideActive={state === "override"}
            acceptsRequests={takesSongRequests(state)}
            t={t}
          />
        )}
      </div>
    </AppShell>
  );
}
