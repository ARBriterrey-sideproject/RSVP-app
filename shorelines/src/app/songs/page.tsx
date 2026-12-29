import { SongsScreen } from "@/components/songs/SongsScreen";
import { EventModeLocked } from "@/components/nav/EventModeLocked";
import {
  songQueueOffEventIds,
  songRequestsOverride as readSongRequestsOverride,
} from "@/content/overlay";
import { isWeddingLive, resolveTier } from "@/content/wedding";
import { resolveAsOf } from "@/lib/wedding/asOf";
import { getLiveWeddingSnapshot } from "@/lib/wedding/live";

/** Event-mode gated — see EventModeLocked. Reached from links on TodayScreen, so it has no tab bar of its own. */
export default async function SongsPage({ searchParams }: PageProps<"/songs">) {
  const params = await searchParams;
  const tier = resolveTier(params.tier);
  const { config, overlay } = await getLiveWeddingSnapshot();
  const asOf = resolveAsOf(params.asOf);

  if (!isWeddingLive(config, asOf)) {
    return <EventModeLocked tier={tier} />;
  }

  return (
    <SongsScreen
      tier={tier}
      config={config}
      initialNow={asOf}
      songRequestsOverride={readSongRequestsOverride(overlay)}
      songQueueOffEventIds={songQueueOffEventIds(overlay)}
    />
  );
}
