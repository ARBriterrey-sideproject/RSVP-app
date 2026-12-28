/**
 * Which event a gallery photo was taken at, for the server's own decisions
 * (approving a photo needs one). Mirrors `eventAt` in
 * src/lib/gallery/sections.ts — Functions can't import from src/, so change
 * both together. The client copy decides where a photo is *shown*; this copy
 * only decides whether staff may approve it without naming an event.
 */

export const GALLERY_EVENT_MARGIN_MS = 30 * 60 * 1000;

export interface EventWindow {
  id: string;
  startsAt: string;
  endsAt: string;
}

/** The one event whose window (± margin) contains `at`, else null. */
export function eventAt(
  at: Date | null,
  events: readonly EventWindow[],
  marginMs: number = GALLERY_EVENT_MARGIN_MS
): string | null {
  if (!at) return null;
  const t = at.getTime();
  if (Number.isNaN(t)) return null;

  let found: string | null = null;
  for (const event of events) {
    const start = Date.parse(event.startsAt);
    const end = Date.parse(event.endsAt);
    if (Number.isNaN(start) || Number.isNaN(end)) continue;
    if (t >= start - marginMs && t <= end + marginMs) {
      if (found !== null) return null;
      found = event.id;
    }
  }
  return found;
}

/**
 * The live windows: `config/live`'s `events.{id}` where the couple moved a
 * time, the compiled default otherwise. Same overlay-first order as the
 * client's `applyOverlay`.
 */
export function liveWindows(
  live: Record<string, unknown>,
  defaults: Record<string, { startsAt: string; endsAt: string }>
): EventWindow[] {
  const overrides =
    live.events && typeof live.events === "object"
      ? (live.events as Record<string, { startsAt?: unknown; endsAt?: unknown }>)
      : {};
  return Object.entries(defaults).map(([id, fallback]) => {
    const o = overrides[id] ?? {};
    return {
      id,
      startsAt: typeof o.startsAt === "string" ? o.startsAt : fallback.startsAt,
      endsAt: typeof o.endsAt === "string" ? o.endsAt : fallback.endsAt,
    };
  });
}
