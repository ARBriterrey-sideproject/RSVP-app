/**
 * The event terms a guest accepts on /photos ("I accept the terms for this
 * event").
 *
 * `TERMS_VERSION` is bumped whenever the wording of /terms changes in a way a
 * guest should re-consent to; `acceptEventTerms` refuses any other number, and
 * the local copy of the tick is keyed by it, so a bump quietly asks everyone
 * again. It is deliberately independent of the face-search consent version
 * (a different promise, a different page, a different cadence).
 *
 * Client-safe: no Firebase imports. functions/src/index.ts carries its own copy
 * of the number — a separate package, so it can't import from here — and the
 * functions test pins them together.
 */
export const TERMS_VERSION = 1;

/** localStorage key for the tick, e.g. `terms:v1`. */
export function termsStorageKey(version: number = TERMS_VERSION): string {
  return `terms:v${version}`;
}

/**
 * PLACEHOLDERS FOR COUNSEL — neither value below has been confirmed by the
 * couple or reviewed by a lawyer. They live here, in one place, so the real
 * answers are a one-line edit each and a grep for `PLACEHOLDER` finds them.
 *
 * - `TERMS_RETENTION_DATE`: the day the shared gallery is taken down and
 *   uploads and face-search data are deleted unless the couple say otherwise.
 *   29 January 2027 is a stand-in. ISO date, rendered per locale on /terms.
 * - `TERMS_CONTACT`: how a guest asks for a photo to be removed. For now that
 *   is the in-app concierge thread with the coordinators (`/chat`); swap in
 *   an e-mail address or phone number once the couple name one.
 */
export const TERMS_RETENTION_DATE = "2027-01-29"; // PLACEHOLDER — confirm with counsel.
export const TERMS_CONTACT = { kind: "chat", href: "/chat" } as const; // PLACEHOLDER — confirm with counsel.
