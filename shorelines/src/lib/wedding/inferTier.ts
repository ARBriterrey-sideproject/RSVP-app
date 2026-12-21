import type { Tier, WeddingEvent } from "@/content/wedding";

/** Narrowest first, so a tie on size resolves the same way every time. */
const TIER_ORDER: Tier[] = ["reception_only", "wedding_only", "full"];

/**
 * The tier a family-invite mirror must have been filed under, worked out from
 * the events it says the party attends.
 *
 * `submitRsvp` has always written `tier` into `invites/{shareCode}`, so this is
 * the safety net for a mirror that predates (or lacks) it rather than the
 * normal path. It picks the narrowest tier whose events cover every event the
 * party is attending, and falls back to `full` — the widest, and what an
 * unrecognised link resolves to anyway — when nothing narrower fits or there is
 * nothing to go on. A hidden event is absent from `events`, so an id that names
 * one is ignored rather than forcing the widest tier.
 *
 * The result only picks which tab links the page renders; it unlocks nothing.
 */
export function inferTier(
  events: Pick<WeddingEvent, "id" | "tiers">[],
  attendedIds: string[]
): Tier {
  const known = new Set<string>(events.map((e) => e.id));
  const wanted = attendedIds.filter((id) => known.has(id));
  if (wanted.length === 0) return "full";

  const sizeOf = (tier: Tier) =>
    events.filter((e) => e.tiers.includes(tier)).length;

  const fits = TIER_ORDER.filter((tier) =>
    wanted.every((id) => events.find((e) => e.id === id)?.tiers.includes(tier))
  );
  if (fits.length === 0) return "full";
  return fits.reduce((best, tier) => (sizeOf(tier) < sizeOf(best) ? tier : best));
}
