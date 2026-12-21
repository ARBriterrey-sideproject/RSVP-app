/**
 * "This device has opened a family invite" — the share code, remembered.
 *
 * A relative who scans the family QR lands on `/i/<code>`, a page with no form
 * on purpose. But the app around it is one app: Today's "Reply now" card and
 * the tab bar's RSVP tab were two taps from a second reply for the very person
 * the page was built to keep out of the form. So the device remembers which
 * family it was handed, and the rest of the app swaps the way to /rsvp for a
 * way back to that family's page.
 *
 * Only the code is stored — never a name, never anything off the invite. The
 * code is already in the URL the visitor opened, and it is the same capability
 * that opens the world-readable `invites/{code}` doc, so this adds nothing a
 * device didn't already hold.
 *
 * `localStorage` rather than a cookie, unlike `replied.ts`: nothing on the
 * server needs it. `/i/` is a client read and the screens that react are all
 * client components; a cookie would only be sent on every request for no one.
 *
 * NOT a gate. `/rsvp` stays reachable by URL — a relative who genuinely needs a
 * reply of their own uses their own invite link. This only stops the app
 * *offering* the form to someone who has just been shown that someone else
 * replied for them.
 */

export const FAMILY_CODE_KEY = "shorelines_family_code";

/** Fired on this tab after a write — the `storage` event only reaches *other* tabs. */
export const FAMILY_CODE_EVENT = "shorelines:family-code";

/** Same alphabet and length `newShareCode` mints in functions/src/index.ts. */
const SHARE_CODE = /^[a-z0-9]{10}$/;

export function isShareCode(value: unknown): value is string {
  return typeof value === "string" && SHARE_CODE.test(value);
}

function store(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    // Safari private mode and blocked-storage setups throw on access.
    return null;
  }
}

function announce(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(FAMILY_CODE_EVENT));
  }
}

/** The remembered code, or null — anything we didn't write reads as nothing. */
export function readFamilyCode(): string | null {
  try {
    const value = store()?.getItem(FAMILY_CODE_KEY);
    return isShareCode(value) ? value : null;
  } catch {
    return null;
  }
}

export function rememberFamilyCode(code: string): void {
  if (!isShareCode(code) || readFamilyCode() === code) return;
  try {
    store()?.setItem(FAMILY_CODE_KEY, code);
    announce();
  } catch {
    // Quota / blocked storage: the visit just isn't remembered.
  }
}

/**
 * Forget the family. With `only`, forgets just that code — `/i/<gone>` must not
 * wipe a *different* family the device had been handed since.
 */
export function clearFamilyCode(only?: string): void {
  const current = readFamilyCode();
  if (current === null || (only !== undefined && current !== only)) return;
  try {
    store()?.removeItem(FAMILY_CODE_KEY);
    announce();
  } catch {
    // Nothing to do.
  }
}

/**
 * What the app should show, given what this device remembers and what the
 * guest's own reply lookup says. Pure, so the three cases that matter are
 * tested without a browser:
 *
 *  - has a reply of their own          → normal UI, whatever code is held
 *  - a code and no reply               → family card, no RSVP tab
 *  - neither                           → normal UI
 *
 * `loaded` is the `useGuestRsvp` flag: until the lookup settles we can't say
 * "no reply", so the card waits — but the RSVP tab is already hidden, because a
 * device holding a code is far likelier a relative than a replied guest, and a
 * tab that appears late is less jarring than one that vanishes.
 */
export function familyView(input: {
  code: string | null;
  loaded: boolean;
  hasReply: boolean;
}): { hideRsvp: boolean; showFamilyCard: boolean; code: string | null } {
  const { code, loaded, hasReply } = input;
  if (!code || (loaded && hasReply)) {
    return { hideRsvp: false, showFamilyCard: false, code: null };
  }
  return { hideRsvp: true, showFamilyCard: loaded, code };
}

/**
 * Where the landing's one call to action should go for this visitor. Pure, for
 * the same reason `familyView` is.
 *
 *  - holding a code, lookup pending → "wait": the plain CTA would be a tap
 *    straight to /rsvp for exactly the person the code says shouldn't, so the
 *    landing holds the space empty until the lookup settles
 *  - a code and no reply            → "family"
 *  - a reply of their own           → "replied" (the existing card)
 *  - neither                        → "rsvp" (today's button)
 */
export function landingCta(input: {
  code: string | null;
  loaded: boolean;
  hasReply: boolean;
}): "wait" | "family" | "replied" | "rsvp" {
  const { code, loaded, hasReply } = input;
  if (loaded && hasReply) return "replied";
  if (!code) return "rsvp";
  return loaded ? "family" : "wait";
}

/** The venue sign-in, not an RSVP: `/join` is the live-features door. */
export const FAMILY_CHAT_JOIN_HREF = "/join?next=/chat";

/**
 * Where chat's "join" link points. Everyone but a remembered family device with
 * no reply keeps the verify-on-/rsvp path; that device is sent to `/join`,
 * which signs in without asking for a reply.
 */
export function chatJoinTarget(input: {
  family: boolean;
  rsvpHref: string;
}): { href: string; family: boolean } {
  return input.family
    ? { href: FAMILY_CHAT_JOIN_HREF, family: true }
    : { href: input.rsvpHref, family: false };
}

/** How long a family device waits on its own reply lookup before moving on. */
export const LOOKUP_TIMEOUT_MS = 4000;

/**
 * Has the reply lookup given an answer we can act on? A lookup that failed
 * (offline, blocked) or has been silent past `LOOKUP_TIMEOUT_MS` counts: the
 * alternative is a blank space on the landing for as long as the venue has no
 * signal. A settled-by-failure lookup reads as "no reply of its own", so the
 * device falls back to the family card if it holds a code, else the plain
 * button — the same two outcomes as a lookup that simply found nothing.
 */
export function lookupSettled(input: {
  loaded: boolean;
  failed: boolean;
  timedOut: boolean;
}): boolean {
  return input.loaded || input.failed || input.timedOut;
}

/** What one read of `invites/<code>` told us. */
export type InviteProbe = "exists" | "missing" | "unknown";

/**
 * Classify a read of the invite doc. Only a read that *succeeds* and finds
 * nothing is "missing"; a thrown read — offline, permission, network — is
 * "unknown", because forgetting the family on a dropped signal would hand the
 * RSVP path back to a relative at the venue.
 */
export async function probeInvite(
  read: () => Promise<boolean>
): Promise<InviteProbe> {
  try {
    return (await read()) ? "exists" : "missing";
  } catch {
    return "unknown";
  }
}

/** Forget `code` once its invite is known to be gone; anything else keeps it. */
export function settleFamilyCode(code: string, probe: InviteProbe): void {
  if (probe === "missing") clearFamilyCode(code);
}
