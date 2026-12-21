/**
 * Invite tiers, as the functions need them: the stored values, the one-letter
 * codes a link carries, and which ceremonies each tier's invite includes.
 *
 * Functions can't import the app's config, so two of these are copies. The
 * codes mirror TIER_CODES in src/content/wedding.ts and EVENT_TIERS mirrors
 * each event's `tiers` in src/content/wedding.config.ts. Change them together;
 * tests/unit/pushText.test.ts fails when they drift.
 *
 * Pure: no Firebase, so the unit tests can import it directly.
 */

export const TIERS = ["full", "wedding_only", "reception_only"] as const;
export type Tier = (typeof TIERS)[number];

const TIER_CODES: Record<Tier, "f" | "w" | "r"> = {
  full: "f",
  wedding_only: "w",
  reception_only: "r",
};

export const EVENT_TIERS: Record<string, readonly Tier[]> = {
  engagement: ["full"],
  mehendi: ["full"],
  haldi: ["full"],
  sangeet: ["full"],
  wedding: ["full", "wedding_only"],
  reception: ["full", "reception_only"],
};

export function isTier(value: unknown): value is Tier {
  return typeof value === "string" && (TIERS as readonly string[]).includes(value);
}

/**
 * Whether an invite of this tier includes the event. No tier means no reply,
 * so nothing narrower than the whole invite is known: the pages show such a
 * guest everything too (`resolveTier` falls back to `full`).
 */
export function tierIncludes(tier: Tier | null, eventId: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(EVENT_TIERS, eventId)) return false;
  return EVENT_TIERS[eventId].includes(tier ?? "full");
}

/** `/polls` → `/polls?tier=w`, like every in-app link. Bare when no tier is known. */
export function tierHref(path: string, tier: Tier | null): string {
  return tier ? `${path}?tier=${TIER_CODES[tier]}` : path;
}
