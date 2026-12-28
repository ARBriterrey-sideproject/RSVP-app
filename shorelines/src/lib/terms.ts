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

// Dates and contact live in wedding.config.ts (photos.keepUntil, photos.faceSearch).
// Confirmed 23 Dec 2026, not legally reviewed.
export const TERMS_FROM = ["photos", "rsvp", "chat", "join"] as const;
export type TermsFrom = (typeof TERMS_FROM)[number];

export function termsHref(tierCode: string, from: TermsFrom = "photos"): string {
  return `/terms?tier=${tierCode}&from=${from}`;
}

export function resolveTermsFrom(value: unknown): TermsFrom {
  return TERMS_FROM.find((from) => from === value) ?? "photos";
}
