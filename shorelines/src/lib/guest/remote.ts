import type { GuestRsvp } from "@/components/today/useGuestRsvp";

/**
 * A remote guest has replied and said no to every ceremony. Not loaded, or no
 * reply at all, is *not* remote — an unreplied visitor hasn't declined anything.
 */
export function isRemoteGuest(
  g: Pick<GuestRsvp, "loaded" | "perEventAttendance">
): boolean {
  if (!g.loaded || !g.perEventAttendance) return false;
  const values = Object.values(g.perEventAttendance);
  return values.length > 0 && values.every((v) => v === false);
}
