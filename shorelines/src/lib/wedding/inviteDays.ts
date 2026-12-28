import {
  dayKey,
  eventsForTier,
  mealsForEvents,
  scheduleTimeline,
  type Tier,
  type TimelineEntry,
  type WeddingConfig,
  type WeddingEvent,
} from "@/content/wedding";

/** One calendar day (in the wedding's zone) and everything on it, in time order. */
export type DayGroup = [key: string, entries: TimelineEntry[]];

/** Buckets a timeline by calendar day in the wedding's own time zone, days ascending. */
export function groupByDay(
  timeline: TimelineEntry[],
  config: WeddingConfig
): DayGroup[] {
  const map = new Map<string, TimelineEntry[]>();
  for (const entry of timeline) {
    const key = dayKey(entry.at, config);
    const list = map.get(key);
    if (list) list.push(entry);
    else map.set(key, [entry]);
  }
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
}

/**
 * What a family-invite page lists: the events on the reply, each day's rows in
 * time order, and the meals scoped to the days the family is actually here for.
 *
 * Nothing here filters by "now" — a past day stays on the page. A reply that
 * names no event at all (or only ones since hidden) falls back to the whole
 * tier rather than an empty page.
 */
export function inviteDays(
  tier: Tier,
  perEventAttendance: Record<string, boolean>,
  config: WeddingConfig
): {
  events: WeddingEvent[];
  attending: WeddingEvent[];
  notOnReply: WeddingEvent[];
  days: DayGroup[];
} {
  const events = eventsForTier(tier, config);
  const attending = events.filter((e) => perEventAttendance[e.id]);
  const notOnReply = events.filter((e) => !perEventAttendance[e.id]);
  const shown = attending.length > 0 ? attending : events;
  const days = groupByDay(
    scheduleTimeline(shown, mealsForEvents(shown, config)),
    config
  );
  return { events, attending, notOnReply, days };
}
