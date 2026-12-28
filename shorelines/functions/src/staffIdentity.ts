import { logger } from "firebase-functions/v2";
import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import {
  CAMERA_SLUG,
  MAX_CAMERAS_PER_ACCOUNT,
  STAFF_ROLES,
  type StaffRole,
  rosterIdentity,
} from "./shared";

/**
 * Who gets which role, keyed by email address.
 *
 * A roster rather than a database collection, and a roster rather than a
 * one-off seeding script, because both alternatives have a bootstrap problem:
 * granting the *first* admin needs an admin. An env var has no such hole, it is
 * six lines for a six-person wedding, and it can't be edited by anything that
 * compromises the app — only by someone who can already deploy.
 *
 * Set STAFF_ROSTER as JSON: {"bride@example.com":"couple","dj@example.com":"dj"}
 * Locally that lives in functions/.env.local (emulator-only, never deployed).
 */
export function staffRoster(): Record<string, StaffRole> {
  const raw = process.env.STAFF_ROSTER;
  if (!raw) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Never throw here: a malformed roster must fail closed (nobody gets a
    // role) rather than take down every callable in the app.
    logger.error("STAFF_ROSTER is not valid JSON — no roles will be granted.");
    return {};
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    logger.error("STAFF_ROSTER must be a JSON object of email -> role.");
    return {};
  }

  const out: Record<string, StaffRole> = {};
  for (const [email, role] of Object.entries(parsed as Record<string, unknown>)) {
    if ((STAFF_ROLES as readonly string[]).includes(role as string)) {
      out[email.trim().toLowerCase()] = role as StaffRole;
    } else {
      logger.error(`STAFF_ROSTER: "${role}" is not a role; skipping ${email}.`);
    }
  }
  return out;
}

/**
 * The same roster, keyed by E.164 phone number instead of email — a second
 * way in for staff who'd rather not keep a password, added alongside the
 * email/Google path rather than instead of it (see `syncRole`).
 *
 * A phone number is its own verification: signing in still goes through a
 * real OTP, so there is no `phone_number_verified` gate to add here the way
 * there is for `email_verified` below. What a phone roster entry does *not*
 * get you is email's other property — the address can't be silently handed
 * to a new owner the way a mobile number can (a couple of months unused, in
 * India's telecom system, and it's reissued). Pull an entry the day that
 * number stops being that person's, not just whenever convenient — a stale
 * entry is a standing grant to whoever the carrier gives the number to next.
 *
 * Set STAFF_PHONE_ROSTER as JSON: {"+919876543210":"couple"}
 */
export function staffPhoneRoster(): Record<string, StaffRole> {
  const raw = process.env.STAFF_PHONE_ROSTER;
  if (!raw) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logger.error("STAFF_PHONE_ROSTER is not valid JSON — no roles will be granted.");
    return {};
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    logger.error("STAFF_PHONE_ROSTER must be a JSON object of phone -> role.");
    return {};
  }

  const out: Record<string, StaffRole> = {};
  for (const [phone, role] of Object.entries(parsed as Record<string, unknown>)) {
    if (!(STAFF_ROLES as readonly string[]).includes(role as string)) {
      logger.error(`STAFF_PHONE_ROSTER: "${role}" is not a role; skipping ${phone}.`);
      continue;
    }
    const trimmed = phone.trim();
    if (!/^\+[1-9]\d{7,14}$/.test(trimmed)) {
      logger.error(`STAFF_PHONE_ROSTER: "${phone}" is not E.164; skipping.`);
      continue;
    }
    out[trimmed] = role as StaffRole;
  }
  return out;
}

/** A stored camera list, cleaned: valid slugs only, deduped, capped. */
export function normaliseCameras(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ok = raw.filter((c): c is string => typeof c === "string" && CAMERA_SLUG.test(c));
  return [...new Set(ok)].slice(0, MAX_CAMERAS_PER_ACCOUNT);
}

/** Whether this identity is pinned by a deploy-time roster entry. */
export function envRosterRole(identity: string): StaffRole | null {
  if (identity.startsWith("email:")) {
    return staffRoster()[identity.slice("email:".length)] ?? null;
  }
  if (identity.startsWith("phone:")) {
    return staffPhoneRoster()[identity.slice("phone:".length)] ?? null;
  }
  return null;
}

export function verifiedStaffIdentity(auth: CallableRequest["auth"]) {
  if (!auth) {
    throw new HttpsError("unauthenticated", "Sign in first.");
  }

  const email = String(auth.token.email ?? "")
    .trim()
    .toLowerCase();
  const phone = String(auth.token.phone_number ?? "").trim();

  // Same gate as `syncRole`, for the same reason: an unverified address is
  // not evidence of anything, so it can't be allowed to open a request an
  // admin might approve on the strength of the address alone.
  if (email && auth.token.email_verified !== true) {
    throw new HttpsError(
      "failed-precondition",
      "Confirm your email address first — check your inbox for the link.",
    );
  }

  const identity = rosterIdentity(auth);
  if (!identity) {
    throw new HttpsError(
      "failed-precondition",
      "Sign in with an email address or a phone number first.",
    );
  }

  return { auth, email, phone, identity };
}
