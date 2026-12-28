/**
 * Which invite this guest is on, when this device can honestly say. It goes
 * with a notification subscription, so a guest who hasn't replied is only
 * pinged about what their invite includes (functions/src/notifications.ts).
 *
 * The pages don't need this: `resolveTier` reads a missing letter as `full`,
 * and every link after that says `?tier=f`. So a letter in the address bar
 * isn't proof. `w` and `r` only ever come from an invite link, but `f` also
 * comes from a bare visit, or from the venue QR, which sends everyone to
 * `/today?tier=f`. Saving that `f` would widen a reception-only guest to the
 * full invite. It only counts when the page was opened on it from outside.
 */

import { resolveTier, tierCode, type Tier, type TierCode } from "@/content/wedding";
import { readReplied } from "./replied";

/** The tier a URL names, or null when it names none (or one we don't know). */
export function tierInUrl(url: string | null): Tier | null {
  if (!url) return null;
  let code: string | null;
  try {
    code = new URL(url).searchParams.get("tier");
  } catch {
    return null;
  }
  if (code === null) return null;
  const tier = resolveTier(code);
  return tierCode(tier) === code ? tier : null;
}

export function inviteTier(facts: {
  /** The tier letter of this guest's own reply (the `shorelines_replied` cookie). */
  replied: TierCode | null;
  /** The address bar now. */
  current: string;
  /** The address this visit came in on from outside the app; null when it didn't. */
  arrival: string | null;
}): Tier | null {
  if (facts.replied) return resolveTier(facts.replied);
  const shown = tierInUrl(facts.current);
  if (shown && shown !== "full") return shown;
  return tierInUrl(facts.arrival);
}

/**
 * The URL this page was opened on, if it was opened from outside: a tapped
 * link, a typed address or a home-screen icon. In-app navigation doesn't
 * change it. A reload, or a full page load from one of our own pages, is not
 * an arrival: by then the letter may be one the app added itself.
 */
function arrivalUrl(): string | null {
  const [entry] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  if (!entry || entry.type !== "navigate") return null;
  if (document.referrer.startsWith(`${window.location.origin}/`)) return null;
  return entry.name;
}

export function currentInviteTier(): Tier | null {
  return inviteTier({
    replied: readReplied(),
    current: window.location.href,
    arrival: arrivalUrl(),
  });
}
