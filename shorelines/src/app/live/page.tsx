import { LiveScreen } from "@/components/live/LiveScreen";
import { liveStreamId } from "@/content/overlay";
import { isWeddingLive, resolveTier } from "@/content/wedding";
import { resolveAsOf } from "@/lib/wedding/asOf";
import { getLiveWeddingSnapshot } from "@/lib/wedding/live";

/**
 * The ceremony stream. Public, no sign-in: the embed is the only thing here,
 * and the video id lives in `config/live` (couple-rank dashboard write), read
 * through the same one-minute cache as every other guest route.
 */
export default async function Live({ searchParams }: PageProps<"/live">) {
  const params = await searchParams;
  const { config, overlay } = await getLiveWeddingSnapshot();
  const asOf = resolveAsOf(params.asOf);
  const wedding = config.events.find((e) => e.id === "wedding");
  if (!wedding) return null;

  return (
    <LiveScreen
      videoId={liveStreamId(overlay)}
      startsAt={wedding.startsAt}
      endsAt={wedding.endsAt}
      tier={resolveTier(params.tier)}
      initialNow={asOf}
      live={isWeddingLive(config, asOf)}
    />
  );
}
