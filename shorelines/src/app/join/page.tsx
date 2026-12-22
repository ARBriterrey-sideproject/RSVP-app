import { JoinScreen } from "@/components/join/JoinScreen";
import { resolveTier } from "@/content/wedding";
import { joinDestination } from "@/lib/guest/joinDestination";
import { resolveAsOf } from "@/lib/wedding/asOf";
import { getLiveWeddingConfig } from "@/lib/wedding/live";

/**
 * The venue QR's destination — not an RSVP. Guests scan a code on a table or
 * a sign, sign in (Google, or a phone OTP for anyone without a Google
 * account) and land inside the live features. One code serves everyone, so
 * there is no tier to carry; the post-sign-in route supplies its own.
 *
 * The live config is read because the couple open the gallery from the
 * dashboard, and the same printed code has to follow that.
 */
export default async function JoinPage({ searchParams }: PageProps<"/join">) {
  const params = await searchParams;
  const config = await getLiveWeddingConfig();
  return (
    <JoinScreen
      next={joinDestination(params.next, config, resolveAsOf(params.asOf))}
      tier={resolveTier(params.tier)}
    />
  );
}
