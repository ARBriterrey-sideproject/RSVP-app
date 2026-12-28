import { createHash, randomBytes, randomUUID } from "node:crypto";
import { RELAY_KEYS } from "./relayKeys";
import { envRosterRole, normaliseCameras, staffRoster, staffPhoneRoster, verifiedStaffIdentity } from "./staffIdentity";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { HttpsError, onCall, onRequest } from "firebase-functions/v2/https";
import { onObjectFinalized } from "firebase-functions/v2/storage";
import { logger } from "firebase-functions/v2";
import { parse as parseExif } from "exifr";
import sharp from "sharp";
import { isProfane } from "./profanity";
import { officialUploadFor, readPhotoLimits } from "./cameraRelay";
import { creditFor } from "./galleryCredits";
import { CAPTURE_TAGS, captureFromExif } from "./galleryExif";
import { eventAt, liveWindows } from "./gallerySort";
import {
  ENFORCE_APP_CHECK,
  EVENT_IDS,
  EVENT_START_TIMES,
  GALLERY_PHOTO_ID,
  RANK,
  REGION,
  SONG_REQUEST_CUTOFF_MS,
  SONG_REQUEST_EVENT_ID,
  STAFF_ROLES,
  type StaffRole,
  assert,
  db,
  CAMERA_SLUG,
  MAX_CAMERAS_PER_ACCOUNT,
  camerasOf,
  claimsFor,
  effectiveHiddenIds,
  hasPhotoAccess,
  parseHttpsUrl,
  parseInstant,
  isDj,
  isPhotographer,
  rankOf,
  rejectDjIfGuestOff,
  rejectPhotographer,
  rosterIdentity,
  rotateDownloadToken,
  saveDerivedCopy,
  storageTokenUrl,
} from "./shared";
import { onSchedule } from "firebase-functions/v2/scheduler";
import {
  closeReason,
  parsePollSettings,
  type CloseReason,
  type PollSettings,
} from "./pollRules";
import { TIERS, type Tier } from "./tiers";

const DIETARY = ["vegetarian", "non_vegetarian"] as const;

const TRANSPORT_MODES = ["airplane", "train", "self"] as const;
type TransportMode = (typeof TRANSPORT_MODES)[number];

const LOCALES = ["en", "hi", "kn", "or"] as const;

/**
 * ── The approval roster ──────────────────────────────────────────────────
 *
 * `staffAccess/{identity}` is the day-to-day way someone gets a role: they
 * sign in, ask for access, and an admin approves them with a role. The env
 * rosters in staffIdentity.ts did not go away and are **not** redundant — they are the root
 * of trust:
 *
 *  - **Bootstrap.** Approving the first admin needs an admin. `STAFF_ROSTER`
 *    has no such hole, which is the whole reason a collection was originally
 *    rejected (see the comment on `staffRoster`). It now holds one entry
 *    instead of the whole team.
 *  - **Break-glass.** If an admin account is lost, or this collection is
 *    emptied by a bad migration, the env roster is still there and still
 *    grants. Recovering does not require the thing that broke.
 *  - **Precedence.** `syncRole` checks the env roster *first* and returns on a
 *    hit. Nothing writable from the dashboard can demote a deploy-time entry,
 *    so a compromised admin account cannot lock the real admin out.
 *
 * Nothing here is client-writable: the rules deny `staffAccess` outright and
 * only the staff and photographer invite callables can change it.
 */
const STAFF_ACCESS_STATUSES = ["pending", "approved", "denied"] as const;
type StaffAccessStatus = (typeof STAFF_ACCESS_STATUSES)[number];

/**
 * `/dashboard` is a normal URL on an open-access app, so the request queue is
 * something anyone with a verified address can add a row to. One row per
 * identity keeps that naturally bounded, and this caps the pathological case
 * where someone owns a lot of addresses — the admin gets a queue they can
 * still read, not ten thousand rows.
 */
const MAX_PENDING_STAFF_REQUESTS = 50;

interface StaffAccessRecord {
  status: StaffAccessStatus;
  role: StaffRole | null;
  /** A photographer's cameras; empty for everyone else. */
  cameras: string[];
}

/**
 * This identity's row, normalised. Only `approved` grants — a pending or
 * denied row is the absence of a role, not a lesser one.
 */
async function readStaffAccess(
  identity: string
): Promise<StaffAccessRecord | null> {
  const snap = await db.collection("staffAccess").doc(identity).get();
  if (!snap.exists) return null;
  const status = snap.get("status");
  const role = snap.get("role");
  return {
    status: (STAFF_ACCESS_STATUSES as readonly string[]).includes(status as string)
      ? (status as StaffAccessStatus)
      : "pending",
    role: (STAFF_ROLES as readonly string[]).includes(role as string)
      ? (role as StaffRole)
      : null,
    cameras: normaliseCameras(snap.get("cameras")),
  };
}

/** Same cameras, order-insensitive. */
function sameCameras(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && [...a].sort().join(",") === [...b].sort().join(",");
}

/**
 * Soft cap on party size. Open access means anyone with a link can submit, so
 * this is the main thing stopping one bogus entry from skewing headcounts.
 * Keep in sync with PARTY_SIZE_SOFT_CAP in src/content/wedding.ts.
 */
const PARTY_SIZE_SOFT_CAP = 15;

const MAX_NAME_LEN = 80;
const MAX_NOTE_LEN = 500;

/** "12703 Falaknuma" is longer than a flight number; both fit in 24. */
const MAX_SERVICE_LEN = 24;

/** Recovery codes are 20 chars (see newRecoveryCode); a little headroom. */
const MAX_RECOVERY_CODE_LEN = 24;

interface PartyMember {
  /** Empty for anyone the guest chose not to name — only party[0] is required. */
  name: string;
  ageGroup: "adult" | "child";
  dietary: string;
}

interface Travel {
  arrivalOn: string | null;
  departureOn: string | null;
  mode: TransportMode | null;
  serviceNumber: string | null;
  wantsPickup: boolean;
}

interface SubmitRsvpPayload {
  tier?: unknown;
  language?: unknown;
  party?: unknown;
  perEventAttendance?: unknown;
  notes?: unknown;
  travel?: unknown;
  phone?: unknown;
  wantsUpdates?: unknown;
}

/**
 * The version of the event terms (/terms) this build asks guests to accept.
 * Mirrors TERMS_VERSION in src/lib/terms.ts — this package can't import from
 * the app, and tests/functions/terms.test.ts pins the two together. Bump both
 * when the wording changes.
 */
const TERMS_VERSION = 1;

/**
 * Records that this uid accepted the event terms (the toggle on /photos).
 *
 * Anonymous sessions are accepted on purpose: /photos never asks a guest to
 * verify a number, so requiring a phone-auth token here would lock the toggle
 * for exactly the guests it exists for. Idempotent — a repeat call for the
 * same version leaves the original `acceptedAt` alone.
 *
 * This is a record, not a gate: storage.rules does not check it.
 */
export const acceptEventTerms = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Open the app again to accept the terms.");
    }

    const { version } = (request.data ?? {}) as { version?: unknown };
    assert(
      typeof version === "number" && version === TERMS_VERSION,
      "Those aren't the current terms."
    );

    const ref = db.collection("termsAcceptances").doc(uid);
    await db.runTransaction(async (tx) => {
      const existing = await tx.get(ref);
      if (existing.exists && existing.get("version") === version) return;
      tx.set(ref, { version, acceptedAt: FieldValue.serverTimestamp() });
    });

    return { ok: true };
  }
);

/**
 * Firestore `Timestamp`s don't survive a callable's JSON round-trip as
 * anything useful, so anything shipped to a client goes out as ISO-8601.
 */
function isoOrNull(value: unknown): string | null {
  if (value instanceof Timestamp) return value.toDate().toISOString();
  return null;
}

function cleanString(value: unknown, maxLen: number, field: string): string {
  assert(typeof value === "string", `${field} must be a string`);
  const trimmed = (value as string).trim();
  assert(trimmed.length > 0, `${field} must not be empty`);
  assert(
    trimmed.length <= maxLen,
    `${field} must be ${maxLen} characters or fewer`
  );
  return trimmed;
}

/**
 * `requireLeadName` is false when the guest is declining. Regrets skip the
 * party step entirely, so there is no name to give — and none is needed: a
 * decline is identified by the verified phone number on the token.
 */
function parseParty(value: unknown, requireLeadName: boolean): PartyMember[] {
  assert(Array.isArray(value), "party must be an array");
  const party = value as unknown[];

  assert(party.length >= 1, "party must include at least one person");
  assert(
    party.length <= PARTY_SIZE_SOFT_CAP,
    `party may not exceed ${PARTY_SIZE_SOFT_CAP} people`
  );

  return party.map((raw, i) => {
    assert(
      typeof raw === "object" && raw !== null,
      `party[${i}] must be an object`
    );
    const member = raw as Record<string, unknown>;

    const ageGroup = member.ageGroup;
    assert(
      ageGroup === "adult" || ageGroup === "child",
      `party[${i}].ageGroup must be "adult" or "child"`
    );

    assert(
      typeof member.dietary === "string",
      `party[${i}].dietary must be a string`
    );
    const dietary = normaliseDietary(
      member.dietary as string,
      `party[${i}].dietary`
    );

    // Only the person replying has to give a name — the UI offers the rest as
    // optional ("Names can come later"), so a blank is a valid answer here.
    const name = i === 0 && requireLeadName
      ? cleanString(member.name, MAX_NAME_LEN, "party[0].name")
      : optionalString(member.name, MAX_NAME_LEN, `party[${i}].name`) ?? "";

    return { name, ageGroup, dietary };
  });
}

/**
 * The list shrank from six options to two (the couple asked for a plain
 * veg/non-veg split, with the specifics moved to the free-text notes field).
 * A migration map used to fold the retired ids forward; it was removed with the
 * client-side one in src/content/wedding.ts, since no document outside a
 * throwaway emulator ever held them. These two must stay in sync — accepting an
 * id here that the client can't render sends a guest to a blank radio list.
 */
function normaliseDietary(
  value: string,
  field: string
): (typeof DIETARY)[number] {
  assert(
    (DIETARY as readonly string[]).includes(value),
    `${field} is not a recognised option`
  );
  return value as (typeof DIETARY)[number];
}

/**
 * Travel details for step 4. Every field is optional by design — a guest
 * driving down from Brahmapur submits this step untouched.
 *
 * Dates are stored as the raw `YYYY-MM-DD` strings the client produced rather
 * than Timestamps: they are calendar days in India, and converting them
 * server-side would silently reinterpret them as UTC midnight, which is the
 * previous day locally.
 */
function parseTravel(value: unknown): Travel {
  if (value === undefined || value === null) return emptyTravel();

  assert(
    typeof value === "object" && !Array.isArray(value),
    "travel must be an object"
  );
  const input = value as Record<string, unknown>;

  const mode = parseTransportMode(input.mode);

  return {
    arrivalOn: optionalDate(input.arrivalOn, "travel.arrivalOn"),
    departureOn: optionalDate(input.departureOn, "travel.departureOn"),
    mode,
    // Driving yourself has no service number and needs no car, whatever the
    // client sent. The UI clears both on switching to "self"; this makes it
    // true regardless of which client sent the payload.
    serviceNumber:
      mode === "self"
        ? null
        : optionalString(
            input.serviceNumber,
            MAX_SERVICE_LEN,
            "travel.serviceNumber"
          ),
    wantsPickup: mode !== "self" && input.wantsPickup === true,
  };
}

function emptyTravel(): Travel {
  return {
    arrivalOn: null,
    departureOn: null,
    mode: null,
    serviceNumber: null,
    wantsPickup: false,
  };
}

function parseTransportMode(value: unknown): TransportMode | null {
  if (value === undefined || value === null || value === "") return null;
  assert(
    typeof value === "string" &&
      (TRANSPORT_MODES as readonly string[]).includes(value),
    "travel.mode is not a recognised mode of transport"
  );
  return value as TransportMode;
}

/** Accepts the `YYYY-MM-DD` shape a date input produces. */
function optionalDate(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  assert(typeof value === "string", `${field} must be a string`);
  assert(
    /^\d{4}-\d{2}-\d{2}$/.test(value as string),
    `${field} must look like 2026-12-28`
  );
  return value as string;
}

function optionalString(
  value: unknown,
  maxLen: number,
  field: string
): string | null {
  if (value === undefined || value === null || value === "") return null;
  assert(typeof value === "string", `${field} must be a string`);
  const trimmed = (value as string).trim();
  if (trimmed.length === 0) return null;
  assert(
    trimmed.length <= maxLen,
    `${field} must be ${maxLen} characters or fewer`
  );
  return trimmed;
}

function parseAttendance(value: unknown): Record<string, boolean> {
  assert(
    typeof value === "object" && value !== null && !Array.isArray(value),
    "perEventAttendance must be an object"
  );
  const input = value as Record<string, unknown>;
  const out: Record<string, boolean> = {};

  for (const [key, attending] of Object.entries(input)) {
    assert(
      (EVENT_IDS as readonly string[]).includes(key),
      `perEventAttendance contains unknown event "${key}"`
    );
    assert(
      typeof attending === "boolean",
      `perEventAttendance.${key} must be a boolean`
    );
    out[key] = attending;
  }

  return out;
}

/**
 * The single write path for an RSVP.
 *
 * Two invariants live here and nowhere else:
 *  1. TIER IS IMMUTABLE. It is taken from the client only on first creation
 *     (the link they arrived on) and is never read from the client again. A
 *     guest cannot promote themselves from reception_only to full.
 *  2. PARTY SIZE IS CAPPED server-side. The client cap is UI feedback only.
 */
export const submitRsvp = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError(
        "unauthenticated",
        "Sign in before submitting an RSVP."
      );
    }
    rejectPhotographer(request.auth);
    await rejectDjIfGuestOff(request.auth);

    const payload = (request.data ?? {}) as SubmitRsvpPayload;

    const claimedAttendance = parseAttendance(payload.perEventAttendance);
    const isAttending = Object.values(claimedAttendance).some(Boolean);

    const party = parseParty(payload.party, isAttending);
    const travel = parseTravel(payload.travel);
    const phone = optionalPhone(payload.phone);

    const language = (LOCALES as readonly string[]).includes(
      payload.language as string
    )
      ? (payload.language as string)
      : "en";

    const notes =
      payload.notes === undefined ||
      payload.notes === null ||
      payload.notes === ""
        ? null
        : cleanString(payload.notes, MAX_NOTE_LEN, "notes");

    const ref = db.collection("rsvps").doc(uid);
    const liveRef = db.collection("config").doc("live");

    // A transaction because tier immutability is a read-then-write decision:
    // without it, two concurrent submissions could both see "no existing doc"
    // and race to set different tiers.
    const result = await db.runTransaction(async (tx) => {
      const existing = await tx.get(ref);
      const live = await tx.get(liveRef);

      // A hidden ceremony isn't on the guest's screen, so the form can't send
      // it — and `perEventAttendance` is replaced whole below. Without this, a
      // guest editing their reply while the Mehendi is hidden would silently
      // lose their yes, and un-hiding it wouldn't bring it back. The stored
      // answer wins over anything claimed: the guest couldn't see the event.
      const hiddenIds = effectiveHiddenIds(live.get("hiddenEventIds"));
      const storedAttendance = (existing.get("perEventAttendance") ??
        {}) as Record<string, unknown>;
      const attendance: Record<string, boolean> = { ...claimedAttendance };
      if (Array.isArray(hiddenIds)) {
        for (const id of hiddenIds) {
          if (typeof id !== "string") continue;
          if (typeof storedAttendance[id] === "boolean") {
            attendance[id] = storedAttendance[id] as boolean;
          } else {
            delete attendance[id];
          }
        }
      }

      let tier: Tier;
      if (existing.exists) {
        // Ignore whatever tier the client sent. This is the immutability rule.
        tier = existing.get("tier") as Tier;
      } else {
        const claimed = payload.tier;
        assert(
          typeof claimed === "string" &&
            (TIERS as readonly string[]).includes(claimed),
          "tier is not a recognised invite tier"
        );
        tier = claimed as Tier;
      }

      // Minted once and never rotated, so a QR the family has already printed
      // or forwarded keeps working after they edit their reply.
      const shareCode: string =
        (existing.get("shareCode") as string | undefined) ?? newShareCode();

      // The way back in when the verified number itself is gone — a lost phone,
      // a dead SIM, someone who replied on a relative's handset. Never mirrored
      // into invites/{shareCode}, which is public.
      const recoveryCode: string =
        (existing.get("recoveryCode") as string | undefined) ??
        newRecoveryCode();

      // "Keep me posted" belongs to the decline screen. Judged on the stored
      // attendance (hidden ceremonies included), so a reply that is attending
      // anything can never carry it, whatever the client claims. Never
      // mirrored into the public invite.
      const attendingAnything = Object.values(attendance).some(Boolean);
      const wantsUpdates = !attendingAnything && payload.wantsUpdates === true;

      const base = {
        tier,
        language,
        party,
        partySize: party.length,
        perEventAttendance: attendance,
        travel,
        notes,
        // Unverified — typed by the guest, kept only for the couple to call.
        submittedByPhone: phone,
        // Read off the token, never off the payload: this is the number the
        // reply is provably tied to, and the reason two replies can't share
        // one. Distinct from submittedByPhone, which the guest may change to
        // whoever should actually be rung.
        verifiedPhone: request.auth?.token.phone_number ?? null,
        wantsUpdates,
        shareCode,
        recoveryCode,
        updatedAt: FieldValue.serverTimestamp(),
      };

      if (existing.exists) {
        tx.update(ref, base);
      } else {
        // `flagged` only set on creation — an update must never touch it, or a
        // guest editing their own reply would silently clear a flag the couple
        // put there on purpose.
        tx.set(ref, {
          ...base,
          ownerUid: uid,
          flagged: false,
          createdAt: FieldValue.serverTimestamp(),
        });
      }

      // The public mirror the QR points at. Written in the same transaction so
      // a scanned code can never show a reply the guest has since changed.
      tx.set(db.collection("invites").doc(shareCode), {
        ownerUid: uid,
        tier,
        // Names only. No phone number, no travel plans, no notes — a QR gets
        // forwarded, and everything in this document is effectively public.
        party: party.map(({ name, ageGroup }) => ({ name, ageGroup })),
        partySize: party.length,
        perEventAttendance: attendance,
        updatedAt: FieldValue.serverTimestamp(),
      });

      return { tier, created: !existing.exists, shareCode, recoveryCode };
    });

    return {
      ok: true,
      tier: result.tier,
      created: result.created,
      shareCode: result.shareCode,
      recoveryCode: result.recoveryCode,
      partySize: party.length,
    };
  }
);

/**
 * Format-checked only, never verified. This is the number the guest typed for
 * the couple to call — usually the one they verified, but editable, so it
 * proves nothing. Identity is `verifiedPhone`, read off the token. Optional: a
 * guest who clears it still gets to RSVP.
 */
function optionalPhone(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  assert(typeof value === "string", "phone must be a string");
  const trimmed = (value as string).trim();
  if (trimmed.length === 0) return null;
  assert(
    /^\+[1-9]\d{7,14}$/.test(trimmed),
    "phone is not a valid E.164 number"
  );
  return trimmed;
}

/**
 * Exchanges a guest's recovery code for a sign-in token.
 *
 * The fallback path, not the usual one: a guest normally gets back into their
 * reply by verifying the same number again, which resolves to the same uid.
 * This is for when that number can't be reached at all. The rules deny `list`
 * on `rsvps` to anyone but staff, so the lookup has to happen here, with the
 * Admin SDK, rather than as a client-side query.
 */
export const recoverRsvp = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const { code } = (request.data ?? {}) as { code?: unknown };
    const clean = cleanString(code, MAX_RECOVERY_CODE_LEN, "code");

    const snap = await db
      .collection("rsvps")
      .where("recoveryCode", "==", clean)
      .limit(1)
      .get();

    if (snap.empty) {
      throw new HttpsError("not-found", "That recovery link isn't valid.");
    }

    const uid = snap.docs[0].id;
    const token = await getAuth().createCustomToken(uid);
    return { token };
  }
);

/* -------------------------------------------------------------------------
 * Private events — privateEvents/{id}, revealed per guest.
 * ---------------------------------------------------------------------- */

/**
 * A gathering the couple adds after the app is built, shown only to the guests
 * they name one by one.
 *
 * These are runtime data, not config: which ones exist is the couple's to
 * decide on the day. There is nothing to RSVP for — the couple has already
 * settled who is coming, so the app's job is to tell those guests where and
 * when, not to ask them again.
 *
 * SECURITY. The reveal lives entirely on this side. Firestore rules let staff
 * read `privateEvents` and refuse everyone else, so a guest's only way to one
 * is `getMyPrivateEvents`, which reads the invite list off *their own* RSVP
 * document with the Admin SDK. There is no tier, no URL parameter and no client
 * flag anywhere in the path — the closest thing to a leak is a doc id, which
 * buys nothing without a matching entry on the caller's own document.
 */
const MAX_PRIVATE_EVENTS = 20;
const MAX_PRIVATE_EVENT_NOTE_LEN = 400;

interface PrivateEventPayload {
  id?: unknown;
  name?: unknown;
  startsAt?: unknown;
  endsAt?: unknown;
  venue?: unknown;
  mapsQuery?: unknown;
  dressCode?: unknown;
  note?: unknown;
}

/** Optional free text: absent, null or "" all mean "not set", never an error. */
function optionalText(value: unknown, maxLen: number, field: string): string {
  if (value === undefined || value === null || value === "") return "";
  return cleanString(value, maxLen, field);
}

/**
 * Creates a private event, or edits one when `id` names an existing document.
 *
 * Couple and up — not coordinators. Who gets asked is the couple's invitation
 * to extend, and a coordinator arranging cars has no business knowing the
 * gathering exists.
 */
export const savePrivateEvent = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    if (rankOf(request.auth?.token.role) < RANK.couple) {
      throw new HttpsError(
        "permission-denied",
        "Only the couple can add a private event."
      );
    }

    const payload = (request.data ?? {}) as PrivateEventPayload;

    const name = cleanString(payload.name, 80, "name");
    const startsAt = parseInstant(payload.startsAt, "startsAt");
    const endsAt = parseInstant(payload.endsAt, "endsAt");
    // Same reason `applyOverlay` rejects an inverted window as a pair: nothing
    // downstream fails on one, it just renders an event that ends before it
    // begins, which reads as a bug in the app rather than a typo in the form.
    assert(
      Date.parse(endsAt) >= Date.parse(startsAt),
      "The end time must not be before the start time."
    );

    const doc = {
      name,
      startsAt,
      endsAt,
      venue: optionalText(payload.venue, 120, "venue"),
      mapsQuery: optionalText(payload.mapsQuery, 200, "mapsQuery"),
      dressCode: optionalText(payload.dressCode, 80, "dressCode"),
      note: optionalText(payload.note, MAX_PRIVATE_EVENT_NOTE_LEN, "note"),
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: request.auth?.uid ?? null,
    };

    const collection = db.collection("privateEvents");

    if (typeof payload.id === "string" && payload.id.length > 0) {
      const ref = collection.doc(payload.id);
      const existing = await ref.get();
      assert(existing.exists, "That private event no longer exists.");
      await ref.update(doc);
      return { ok: true, id: ref.id };
    }

    const count = (await collection.count().get()).data().count;
    assert(
      count < MAX_PRIVATE_EVENTS,
      `You can have at most ${MAX_PRIVATE_EVENTS} private events.`
    );

    const ref = collection.doc();
    await ref.set({ ...doc, createdAt: FieldValue.serverTimestamp() });
    return { ok: true, id: ref.id };
  }
);

/**
 * Deletes a private event and every guest's invite to it in the same pass.
 *
 * The second half is the point. Leaving stale ids on guest documents would mean
 * `getMyPrivateEvents` quietly skipping a missing doc forever, and re-creating
 * an event with the same id would hand it back to a guest list nobody chose.
 */
export const deletePrivateEvent = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    if (rankOf(request.auth?.token.role) < RANK.couple) {
      throw new HttpsError(
        "permission-denied",
        "Only the couple can delete a private event."
      );
    }

    const { id } = (request.data ?? {}) as { id?: unknown };
    assert(typeof id === "string" && id.length > 0, "id is required");

    const invited = await db
      .collection("rsvps")
      .where("invitedPrivateEventIds", "array-contains", id as string)
      .get();

    const batch = db.batch();
    for (const guest of invited.docs) {
      batch.update(guest.ref, {
        invitedPrivateEventIds: FieldValue.arrayRemove(id as string),
      });
    }
    batch.delete(db.collection("privateEvents").doc(id as string));
    await batch.commit();

    return { ok: true, id, revoked: invited.size };
  }
);

/**
 * Adds or removes one guest's invite to one private event.
 *
 * The invite lives on the guest's own RSVP document rather than a member list
 * on the event, so the read that reveals it — `getMyPrivateEvents` — is a
 * single lookup of a document the caller already owns.
 */
export const setPrivateEventInvite = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    if (rankOf(request.auth?.token.role) < RANK.couple) {
      throw new HttpsError(
        "permission-denied",
        "Only the couple can change who's invited to a private event."
      );
    }

    const { eventId, ownerUid, invited } = (request.data ?? {}) as {
      eventId?: unknown;
      ownerUid?: unknown;
      invited?: unknown;
    };
    assert(
      typeof eventId === "string" && eventId.length > 0,
      "eventId is required"
    );
    assert(
      typeof ownerUid === "string" && ownerUid.length > 0,
      "ownerUid is required"
    );
    assert(typeof invited === "boolean", "invited must be a boolean");

    const event = await db
      .collection("privateEvents")
      .doc(eventId as string)
      .get();
    assert(event.exists, "That private event no longer exists.");

    const ref = db.collection("rsvps").doc(ownerUid as string);
    const snap = await ref.get();
    assert(snap.exists, "That guest has not replied yet.");

    await ref.update({
      invitedPrivateEventIds: invited
        ? FieldValue.arrayUnion(eventId as string)
        : FieldValue.arrayRemove(eventId as string),
      updatedAt: FieldValue.serverTimestamp(),
    });

    return { ok: true, eventId, ownerUid, invited };
  }
);

/**
 * The guest's side: every private event this caller has been named for.
 *
 * Any signed-in guest may call it, and that is safe precisely because the
 * answer is derived from `rsvps/{their own uid}` — there is no parameter to
 * tamper with. A guest who has been named for nothing gets an empty list, which
 * is the same answer a guest who has not replied yet gets.
 */
export const getMyPrivateEvents = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in first.");
    }
    rejectPhotographer(request.auth);
    await rejectDjIfGuestOff(request.auth);

    const guest = await db.collection("rsvps").doc(uid).get();
    const ids = guest.get("invitedPrivateEventIds");
    if (!Array.isArray(ids) || ids.length === 0) return { events: [] };

    const refs = ids
      .filter((id): id is string => typeof id === "string" && id.length > 0)
      .slice(0, MAX_PRIVATE_EVENTS)
      .map((id) => db.collection("privateEvents").doc(id));
    if (refs.length === 0) return { events: [] };

    const docs = await db.getAll(...refs);

    const events = docs
      .filter((doc) => doc.exists)
      .map((doc) => ({
        id: doc.id,
        name: doc.get("name") ?? "",
        startsAt: doc.get("startsAt") ?? "",
        endsAt: doc.get("endsAt") ?? "",
        venue: doc.get("venue") ?? "",
        mapsQuery: doc.get("mapsQuery") ?? "",
        dressCode: doc.get("dressCode") ?? "",
        note: doc.get("note") ?? "",
      }))
      .sort((a, b) => String(a.startsAt).localeCompare(String(b.startsAt)));

    return { events };
  }
);

/**
 * Marks a reply for the couple's attention (a suspicious headcount, a duplicate
 * submission from a different phone) without removing it. Firestore rules
 * refuse every client write to `rsvps`, so this callable is the only path even
 * for the couple's own account, same as `setPrivateEventInvite` above.
 *
 * `flagged` is only ever set at creation and never touched by `submitRsvp`'s
 * update path — see the comment there. That is what lets a flag survive a
 * guest going back in and editing their own reply.
 */
export const flagResponse = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    if (rankOf(request.auth?.token.role) < RANK.couple) {
      throw new HttpsError(
        "permission-denied",
        "Only the couple can flag a reply."
      );
    }

    const { ownerUid, flagged } = (request.data ?? {}) as {
      ownerUid?: unknown;
      flagged?: unknown;
    };
    assert(
      typeof ownerUid === "string" && ownerUid.length > 0,
      "ownerUid is required"
    );
    assert(typeof flagged === "boolean", "flagged must be a boolean");

    const ref = db.collection("rsvps").doc(ownerUid as string);
    const snap = await ref.get();
    assert(snap.exists, "That guest has not replied yet.");

    await ref.update({ flagged, updatedAt: FieldValue.serverTimestamp() });
    return { ok: true, ownerUid, flagged };
  }
);

/**
 * Removes a bogus reply — the abuse-mitigation backstop for open access
 * (anyone with a link can RSVP, so a rogue entry has to be removable). Deletes
 * the mirrored `invites/{shareCode}` doc in the same batch so a forwarded QR
 * for a deleted entry stops resolving instead of 404ing on a dangling read.
 *
 * The guest's Firebase Auth account is untouched: if they return with the same
 * phone number, `submitRsvp` sees no existing doc and creates a fresh one, same
 * as any first-time guest.
 */
export const deleteResponse = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    if (rankOf(request.auth?.token.role) < RANK.couple) {
      throw new HttpsError(
        "permission-denied",
        "Only the couple can delete a reply."
      );
    }

    const { ownerUid } = (request.data ?? {}) as { ownerUid?: unknown };
    assert(
      typeof ownerUid === "string" && ownerUid.length > 0,
      "ownerUid is required"
    );

    const ref = db.collection("rsvps").doc(ownerUid as string);
    const snap = await ref.get();
    assert(snap.exists, "That guest has not replied yet.");

    const shareCode = snap.get("shareCode") as string | undefined;
    const batch = db.batch();
    batch.delete(ref);
    if (shareCode) batch.delete(db.collection("invites").doc(shareCode));
    await batch.commit();

    logger.info("rsvp deleted", { uid: request.auth?.uid, ownerUid });
    return { ok: true, ownerUid };
  }
);

/**
 * Reconciles the signed-in staff account's `role` custom claim with the roster.
 *
 * Called by the dashboard on every sign-in and on every app load. It both
 * grants and revokes: an address removed from the roster loses its claim the
 * next time that person opens the dashboard.
 *
 * The email-verified check is the load-bearing line. Without it, anyone who
 * knows the bride's email address could register it with a password of their
 * own choosing before she does, and inherit `couple` — which is read access to
 * every guest's phone number and to the private memories inbox. A password
 * account has to click a link in that mailbox first; a Google account arrives
 * verified by Google.
 *
 * Two authorities, checked in this order:
 *
 *   1. the deploy-time env roster — one break-glass admin, changeable only by
 *      someone who can already deploy; and
 *   2. `staffAccess/{identity}`, where an admin has approved a request.
 *
 * The order is the safety property. An env-roster entry can never be demoted
 * or removed by anything reachable from the dashboard, so a compromised admin
 * account cannot lock the real admin out — see the comment on the collection.
 *
 * `email_verified` applies to both authorities equally: the approval path
 * cannot be used to slip a role onto an unverified address.
 */
export const syncRole = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK, secrets: ["STAFF_ROSTER", "STAFF_PHONE_ROSTER"] },
  async (request) => {
    const auth = request.auth;
    if (!auth) {
      throw new HttpsError("unauthenticated", "Sign in first.");
    }

    const email = String(auth.token.email ?? "").trim().toLowerCase();
    const phone = String(auth.token.phone_number ?? "").trim();
    const current = (auth.token.role as string | undefined) ?? null;

    // A phone-auth staff sign-in has already proven itself via OTP — that's
    // the same bar `email_verified` clears below, so there is no separate
    // gate here. Checked before email so a staff member who signed in with
    // phone isn't sent down the email branch just because their Google
    // account (if any) happens to also carry an address.
    if (phone) {
      const identity = `phone:${phone}`;
      const pinned = staffPhoneRoster()[phone] ?? null;
      const record = pinned ? null : await readStaffAccess(identity);
      const assigned = pinned ?? (record?.status === "approved" ? record.role : null);
      const access: StaffAccessStatus | null = pinned ? "approved" : record?.status ?? null;
      const photoAccess = assigned
        ? rankOf(assigned) >= RANK.couple ||
          (rankOf(assigned) >= RANK.coordinator && (await hasPhotoAccess(identity)))
        : false;
      const cameras = assigned === "photographer" ? record?.cameras ?? [] : [];
      if (assigned === current && sameCameras(cameras, camerasOf(auth.token as Record<string, unknown>))) {
        return { role: assigned, changed: false, photoAccess, access };
      }

      await getAuth().setCustomUserClaims(auth.uid, claimsFor(assigned, cameras));

      logger.info("staff role updated (phone)", {
        uid: auth.uid,
        phone,
        from: current,
        to: assigned,
        source: pinned ? "roster" : "approval",
      });

      return { role: assigned, changed: true, photoAccess, access };
    }

    // A phone-auth guest reaching this endpoint has no email and simply gets
    // nothing back — not an error, since the dashboard is a normal URL and a
    // curious guest may well open it.
    if (!email) return { role: null, changed: false, photoAccess: false, access: null };

    if (auth.token.email_verified !== true) {
      throw new HttpsError(
        "failed-precondition",
        "Confirm your email address first — check your inbox for the link."
      );
    }

    const identity = `email:${email}`;
    const pinned = staffRoster()[email] ?? null;
    const record = pinned ? null : await readStaffAccess(identity);
    const assigned = pinned ?? (record?.status === "approved" ? record.role : null);
    // `access` is how the gate tells "asked, waiting" apart from "never asked"
    // — the client can't read `staffAccess` itself, the rules deny it.
    const access: StaffAccessStatus | null = pinned ? "approved" : record?.status ?? null;
    const photoAccess = assigned
      ? rankOf(assigned) >= RANK.couple ||
          (rankOf(assigned) >= RANK.coordinator && (await hasPhotoAccess(identity)))
      : false;

    const cameras = assigned === "photographer" ? record?.cameras ?? [] : [];
    if (assigned === current && sameCameras(cameras, camerasOf(auth.token as Record<string, unknown>))) {
      return { role: assigned, changed: false, photoAccess, access };
    }

    // Replacing the whole claim object, not merging: dropping off the roster
    // has to actually remove the role, not leave a stale one behind.
    await getAuth().setCustomUserClaims(auth.uid, claimsFor(assigned, cameras));

    logger.info("staff role updated", {
      uid: auth.uid,
      email,
      from: current,
      to: assigned,
      source: pinned ? "roster" : "approval",
    });

    // The caller's existing ID token still carries the old claim — the client
    // has to force-refresh before Firestore rules will see this.
    return { role: assigned, changed: true, photoAccess, access };
  }
);

/**
 * Everything the "Staff access" panel renders: the deploy-time env roster (read
 * only — changing it needs deploy access, on purpose) and the `staffAccess`
 * request queue, which is the part an admin actually acts on via
 * `decideStaffAccess`.
 *
 * Timestamps go out as ISO strings rather than Firestore `Timestamp` objects,
 * which don't survive the callable's JSON serialisation intact.
 */
export const getStaffRoster = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK, secrets: ["STAFF_ROSTER", "STAFF_PHONE_ROSTER"] },
  async (request) => {
    // manageStaff = couple (3): the couple see the panel to decide requests
    // for the roles below them. Keep in sync with src/lib/auth/roles.ts.
    if (rankOf(request.auth?.token.role) < RANK.couple) {
      throw new HttpsError(
        "permission-denied",
        "Only the couple or an admin can view the staff roster."
      );
    }

    const email = Object.entries(staffRoster()).map(([email, role]) => ({
      email,
      role,
    }));
    const phone = Object.entries(staffPhoneRoster()).map(([phone, role]) => ({
      phone,
      role,
    }));

    const photoAccessSnap = await db.collection("staffPhotoAccess").get();
    const photoAccess: Record<string, boolean> = {};
    for (const doc of photoAccessSnap.docs) {
      photoAccess[doc.id] = doc.get("allowed") === true;
    }

    const requestsSnap = await db.collection("staffAccess").get();
    const requests = requestsSnap.docs
      .map((doc) => ({
        identity: doc.id,
        kind: doc.get("kind") === "phone" ? "phone" : "email",
        value: String(doc.get("value") ?? ""),
        status: String(doc.get("status") ?? "pending"),
        role: (STAFF_ROLES as readonly string[]).includes(doc.get("role"))
          ? (doc.get("role") as StaffRole)
          : null,
        cameras: normaliseCameras(doc.get("cameras")),
        displayName: doc.get("displayName") ?? null,
        requestedAt: isoOrNull(doc.get("requestedAt")),
        decidedAt: isoOrNull(doc.get("decidedAt")),
        decidedByIdentity: doc.get("decidedByIdentity") ?? null,
      }))
      // Pending first — that's the queue an admin came here to clear.
      .sort((a, b) => {
        if ((a.status === "pending") !== (b.status === "pending")) {
          return a.status === "pending" ? -1 : 1;
        }
        return (b.requestedAt ?? "").localeCompare(a.requestedAt ?? "");
      });

    return { email, phone, photoAccess, requests };
  }
);

/**
 * "I'm staff, please let me in." Creates or refreshes this identity's row in
 * `staffAccess` with `status: "pending"`; grants nothing by itself.
 *
 * Anyone signed in can call this — that's the point, it's how someone with no
 * role asks for one, and `/dashboard` is a normal URL on an open-access app.
 * Three things keep that from being a spam surface: one row per identity (a
 * re-request overwrites, it never stacks), a verified email or a completed
 * OTP to have an identity at all, and a hard cap on how many pending rows can
 * exist at once.
 */
export const requestStaffAccess = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK, secrets: ["STAFF_ROSTER", "STAFF_PHONE_ROSTER"] },
  async (request) => {
    const { auth, email, phone, identity } = verifiedStaffIdentity(request.auth);

    // Already pinned by the env roster: a row here would never be read.
    if (envRosterRole(identity)) {
      return { status: "approved" as const, identity };
    }

    const kind = email ? "email" : "phone";
    const value = email || phone;
    const ref = db.collection("staffAccess").doc(identity);
    const existing = await ref.get();

    if (existing.get("status") === "approved") {
      return { status: "approved" as const, identity };
    }

    if (!existing.exists) {
      const pending = await db
        .collection("staffAccess")
        .where("status", "==", "pending")
        .limit(MAX_PENDING_STAFF_REQUESTS)
        .get();
      if (pending.size >= MAX_PENDING_STAFF_REQUESTS) {
        throw new HttpsError(
          "resource-exhausted",
          "There are too many access requests waiting. Ask an admin to clear the queue."
        );
      }
    }

    const name = String(auth.token.name ?? "").trim().slice(0, 80);

    // Full overwrite, not a merge: a previously denied row goes back to
    // pending cleanly, with the old decision gone rather than half-present.
    await ref.set({
      kind,
      value,
      status: "pending",
      role: null,
      displayName: name || null,
      uid: auth.uid,
      requestedAt: FieldValue.serverTimestamp(),
      decidedAt: null,
      decidedBy: null,
      decidedByIdentity: null,
    });

    logger.info("staff access requested", { uid: auth.uid, identity });
    return { status: "pending" as const, identity };
  }
);

/**
 * An admin approves a request with a role, or denies it with `role: null`.
 * The only write path onto a `staffAccess` decision — the rules deny the
 * collection outright.
 *
 * Two refusals matter more than they look:
 *
 *  - **Env-roster identities.** Writing a row for one would be accepted and
 *    then silently never read, since `syncRole` returns on the roster hit. A
 *    refusal is better than a decision that appears to apply and doesn't.
 *  - **Yourself.** Otherwise the only admin can deny themselves and lock
 *    everyone out of the one endpoint that could undo it.
 *
 * The claim is applied here rather than waiting for the person's next
 * `syncRole`, so an approval takes effect while the admin is still watching —
 * but only for a verified account, so this can't be a way around that gate.
 */
export const decideStaffAccess = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK, secrets: ["STAFF_ROSTER", "STAFF_PHONE_ROSTER"] },
  async (request) => {
    // Couple rank may decide, but only below itself: an admin decides couple
    // and admin requests. Keep in sync with grantableRoles() in
    // src/lib/auth/roles.ts.
    const callerRank = rankOf(request.auth?.token.role);
    if (callerRank < RANK.couple) {
      throw new HttpsError(
        "permission-denied",
        "Only the couple or an admin can decide staff access."
      );
    }

    const { identity, role, cameras: rawCameras } = (request.data ?? {}) as {
      identity?: unknown;
      role?: unknown;
      cameras?: unknown;
    };
    assert(
      typeof identity === "string" && /^(email|phone):.+$/.test(identity),
      "identity must be an email: or phone: key"
    );
    assert(
      role === null ||
        (typeof role === "string" && (STAFF_ROLES as readonly string[]).includes(role)),
      "role must be a staff role or null"
    );
    const decided = (role as StaffRole | null) ?? null;
    // Cameras only mean something for a photographer; anyone else stores none.
    assert(
      rawCameras === undefined ||
        (Array.isArray(rawCameras) &&
          rawCameras.length <= MAX_CAMERAS_PER_ACCOUNT &&
          rawCameras.every((c) => typeof c === "string" && CAMERA_SLUG.test(c))),
      "cameras must be a short list of camera folder names"
    );
    const cameras = decided === "photographer" ? normaliseCameras(rawCameras) : [];

    const callerIdentity = rosterIdentity(request.auth);
    if (identity === callerIdentity) {
      throw new HttpsError(
        "failed-precondition",
        "You can't change your own access."
      );
    }
    if (envRosterRole(identity)) {
      throw new HttpsError(
        "failed-precondition",
        "That person is pinned by the deploy-time roster and can only be changed by redeploying."
      );
    }

    const ref = db.collection("staffAccess").doc(identity);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw new HttpsError("not-found", "No such access request.");
      }

      // Below admin, both the role being given and the role being taken away
      // must sit under the caller's rank — so the couple can't grant couple or
      // admin, nor deny or demote someone an admin has already made one.
      if (callerRank < RANK.admin) {
        const current = snap.get("status") === "approved" ? snap.get("role") : null;
        if (rankOf(decided) >= callerRank || rankOf(current) >= callerRank) {
          throw new HttpsError(
            "permission-denied",
            "Only an admin can grant or change couple or admin access."
          );
        }
      }

      if (snap.get("role") === "photographer") {
        const owned = await tx.get(db.collection(RELAY_KEYS).where("ownerIdentity", "==", identity));
        for (const key of owned.docs) {
          if (key.get("revokedAt") == null && !cameras.includes(key.get("photographer"))) {
            tx.update(key.ref, { revokedAt: FieldValue.serverTimestamp(), revokedBy: request.auth!.uid });
          }
        }
      }
      tx.update(ref, {
        status: decided ? "approved" : "denied",
        role: decided,
        cameras,
        decidedAt: FieldValue.serverTimestamp(),
        decidedBy: request.auth?.uid ?? null,
        decidedByIdentity: callerIdentity,
      });
    });

    // Apply (or clear) the claim now. Best-effort: the row is the authority
    // and `syncRole` reconciles from it on their next load, so a missing Auth
    // account — approved before they've ever signed in — isn't an error.
    const value = identity.slice(identity.indexOf(":") + 1);
    let applied = false;
    try {
      const user =
        identity.startsWith("email:")
          ? await getAuth().getUserByEmail(value)
          : await getAuth().getUserByPhoneNumber(value);
      const verified = identity.startsWith("phone:") || user.emailVerified;
      if (verified || !decided) {
        await getAuth().setCustomUserClaims(user.uid, claimsFor(decided, cameras));
        applied = true;
      }
    } catch (error) {
      logger.info("staff access decided, claim not applied yet", { identity, error });
    }

    const log = decided === "admin" ? logger.warn : logger.info;
    log("staff access decided", {
      by: request.auth?.uid,
      byIdentity: callerIdentity,
      identity,
      role: decided,
      applied,
    });

    return { ok: true, identity, role: decided, cameras, applied };
  }
);

/**
 * Grants or revokes one specific coordinator's photo-view access. Admin-only,
 * because this shapes who gets access rather than just using it. Couple and
 * admin identities never need an entry here since they pass the rank checks
 * in the firestore rules and `getGalleryOriginal` regardless; writing or deleting a
 * grant for one of them would be accepted but is simply never read.
 */
export const setStaffPhotoAccess = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    if (rankOf(request.auth?.token.role) < RANK.admin) {
      throw new HttpsError(
        "permission-denied",
        "Only an admin can change photo access."
      );
    }

    const { kind, value, allowed } = (request.data ?? {}) as {
      kind?: unknown;
      value?: unknown;
      allowed?: unknown;
    };
    assert(kind === "email" || kind === "phone", 'kind must be "email" or "phone"');
    assert(typeof value === "string" && value.trim().length > 0, "value is required");
    assert(typeof allowed === "boolean", "allowed must be a boolean");

    const normalised = kind === "email" ? value.trim().toLowerCase() : value.trim();
    if (kind === "phone") {
      assert(
        /^\+[1-9]\d{7,14}$/.test(normalised),
        "value is not a valid E.164 phone number"
      );
    }
    const identity = `${kind}:${normalised}`;
    const ref = db.collection("staffPhotoAccess").doc(identity);

    if (allowed) {
      await ref.set({
        allowed: true,
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: request.auth?.uid ?? null,
      });
    } else {
      await ref.delete();
    }

    return { ok: true, identity, allowed };
  }
);

/**
 * The QR/share code. 10 chars from an unambiguous alphabet (no O/0, I/1) —
 * ~50 bits, which is far past guessable, and still readable if someone has to
 * type it off a printed card.
 */
function newShareCode(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = randomBytes(10);
  let out = "";
  for (const byte of bytes) out += alphabet[byte % alphabet.length];
  return out;
}

/**
 * The recovery code. Longer than the share code (20 vs 10 chars, same
 * unambiguous alphabet) because this one grants sign-in — recoverRsvp mints a
 * custom token for whoever holds it — rather than a read-only view.
 */
function newRecoveryCode(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = randomBytes(20);
  let out = "";
  for (const byte of bytes) out += alphabet[byte % alphabet.length];
  return out;
}

/* -------------------------------------------------------------------------
 * v2 guest features: chat, memories, polls, song requests, photo albums.
 * ---------------------------------------------------------------------- */

const CHAT_COOLDOWN_MS = 3_000;
const MAX_CHAT_LEN = 500;
const MAX_SONG_LEN = 120;
const MAX_ARTIST_LEN = 120;

/**
 * Whether the caller proved a phone number — what the RSVP gate requires and
 * what posting to the group room now requires too. An anonymous session never
 * carries `phone_number`; a recovery-link sign-in (a custom token minted for
 * the guest's phone-derived uid) does, since the claim comes off the user
 * record, not the sign-in method.
 */
function isPhoneVerified(token: { [key: string]: unknown } | undefined): boolean {
  if (!token) return false;
  const provider = (token.firebase as { sign_in_provider?: unknown } | undefined)
    ?.sign_in_provider;
  if (provider === "anonymous") return false;
  return typeof token.phone_number === "string" && token.phone_number.length > 0;
}

function isValidRoomId(roomId: string): boolean {
  return roomId === "group" || /^dm_[A-Za-z0-9]+$/.test(roomId);
}

const STAFF_CHAT_NAME = "Wedding team";

/** An email address anywhere in it, or enough digits to be a phone number. */
function looksLikeContact(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (/\S@\S/.test(value) || value.replace(/\D/g, "").length >= 7)
  );
}

/**
 * Spam is the one new risk a guest write surface introduces: chat is the first
 * genuinely high-frequency write path in the app — everything else is one RSVP,
 * one vote, one song request, so the shape of the write is its own limit. A
 * verified number raises the cost of a throwaway identity but doesn't cap how
 * fast the one identity a guest already has can post.
 * A guest under cooldown is rejected before the message is written; staff are
 * exempt, since a rostered account isn't the thing this is guarding against.
 */
export const sendChatMessage = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in before sending a message.");
    }
    rejectPhotographer(request.auth);
    await rejectDjIfGuestOff(request.auth);

    const rank = rankOf(request.auth?.token.role);
    const isStaffCaller = rank >= RANK.coordinator;

    const { roomId, text, name, anonymous, messageId } = (request.data ?? {}) as {
      roomId?: unknown;
      text?: unknown;
      name?: unknown;
      anonymous?: unknown;
      messageId?: unknown;
    };
    assert(
      typeof roomId === "string" && isValidRoomId(roomId),
      "roomId is not recognised"
    );

    // A guest may address the group room or their own concierge thread only —
    // never another guest's dm_ room. Staff may reply into any thread.
    if (!isStaffCaller) {
      assert(
        roomId === "group" || roomId === `dm_${uid}`,
        "You may only message the group room or your own concierge thread."
      );
    }

    const isGroupRoom = roomId === "group";

    // The kill switch. Only the group room closes — a concierge thread is how
    // a guest reaches staff, and that matters most when something has gone
    // wrong. Absent means open: only an explicit `false` closes the room.
    if (isGroupRoom && !isStaffCaller) {
      const live = await db.collection("config").doc("live").get();
      if (live.get("chatOpen") === false) {
        throw new HttpsError("failed-precondition", "chat_closed");
      }
    }

    // The group room is read by every guest, so posting there needs the same
    // verified number the RSVP gate insists on — an anonymous session from
    // /polls or /photos costs nothing to mint. The concierge thread stays open
    // to it: only staff read that.
    if (isGroupRoom && !isStaffCaller && !isPhoneVerified(request.auth?.token)) {
      throw new HttpsError("permission-denied", "verify_required");
    }

    // `null` counts as absent: the callable SDK sends an `undefined` field as null.
    assert(
      anonymous == null || typeof anonymous === "boolean",
      "anonymous must be true or false"
    );
    const isAnonymous = anonymous === true;
    // The client may pick the message id (a Firestore auto-id it generated) so
    // it knows which post is its own before the snapshot arrives — needed for
    // anonymous posts, which carry no uid to recognise them by. `create`
    // below refuses an id that is already taken, so it can't overwrite.
    assert(
      messageId == null ||
        (typeof messageId === "string" && /^[A-Za-z0-9]{20}$/.test(messageId)),
      "messageId is not recognised"
    );
    if (isAnonymous) {
      // Staff speak for the wedding and must stay identifiable, and a
      // concierge thread is already private to the guest and the coordinators,
      // so there is nobody to be anonymous from.
      assert(!isStaffCaller, "Staff can't post anonymously.");
      assert(roomId === "group", "Anonymous posts are for the group room only.");
      // Anonymous to other guests, never to staff: a guest who only holds a
      // throwaway anonymous session has no phone or Google account behind it,
      // so staff would have nobody to find. They can still post by name.
      if (request.auth?.token.firebase?.sign_in_provider === "anonymous") {
        throw new HttpsError(
          "failed-precondition",
          "Sign in with your phone or Google to post anonymously."
        );
      }
      const live = await db.collection("config").doc("live").get();
      if (live.get("chatAnonymousOff") === true) {
        // A code, not a sentence: the chat screen maps it to a translated line.
        throw new HttpsError("failed-precondition", "anonymous_off");
      }
    }

    // Length first: the profanity regexes must never run over unbounded text.
    const cleanText = cleanString(text, MAX_CHAT_LEN, "text");
    if (isGroupRoom && !isStaffCaller && isProfane(cleanText)) {
      throw new HttpsError("invalid-argument", "profanity");
    }
    // The display name is shown beside every message, but it came from the
    // guest's own RSVP, long before chat existed — a surname that trips the
    // filter must not lock them out. Fall back to "Guest" instead of refusing.
    // A staff name is whatever the dashboard sent, and every guest reads it:
    // an address or a phone number is never used as one.
    let displayName = isStaffCaller
      ? looksLikeContact(name)
        ? STAFF_CHAT_NAME
        : optionalString(name, MAX_NAME_LEN, "name") ?? STAFF_CHAT_NAME
      : optionalString(name, MAX_NAME_LEN, "name") ?? "Guest";
    if (isGroupRoom && !isStaffCaller && isProfane(displayName)) {
      displayName = "Guest";
    }

    if (!isStaffCaller) {
      const cooldownRef = db.collection("chatCooldowns").doc(uid);
      const cooldownSnap = await cooldownRef.get();
      const lastSentAt = cooldownSnap.get("lastSentAt") as
        | FirebaseFirestore.Timestamp
        | undefined;
      if (lastSentAt && Date.now() - lastSentAt.toMillis() < CHAT_COOLDOWN_MS) {
        throw new HttpsError(
          "resource-exhausted",
          "Slow down a little before sending another message."
        );
      }
      await cooldownRef.set({ lastSentAt: FieldValue.serverTimestamp() });
    }

    const messages = db.collection("chats").doc(roomId).collection("messages");
    const ref = typeof messageId === "string" ? messages.doc(messageId) : messages.doc();

    if (!isAnonymous) {
      await refuseTakenId(
        ref.create({
          ownerUid: uid,
          authorRole: isStaffCaller ? "staff" : "guest",
          name: displayName,
          text: cleanText,
          createdAt: FieldValue.serverTimestamp(),
          flagged: false,
          // Guests read the group room through `where("hidden", "==", false)`,
          // and the rules refuse them any message without it.
          hidden: false,
          reportCount: 0,
        })
      );
      return { ok: true, id: ref.id };
    }

    /*
     * Anonymous: the message every guest can read carries no uid and no name —
     * a uid there would undo the whole thing, because the same guest's named
     * messages carry it too. Who really sent it goes in chatAnonAuthors, which
     * the rules let staff read and nobody write, so a coordinator can still
     * see who is behind a post and moderate it. One batch, so there is never
     * an anonymous message whose author staff can't find.
     */
    const batch = db.batch();
    batch.create(ref, {
      ownerUid: null,
      authorRole: "guest",
      name: "Anonymous",
      anonymous: true,
      text: cleanText,
      createdAt: FieldValue.serverTimestamp(),
      flagged: false,
      // Guests read the group room through `where("hidden", "==", false)`,
      // and the rules refuse them any message without it.
      hidden: false,
      reportCount: 0,
    });
    batch.set(db.collection("chatAnonAuthors").doc(ref.id), {
      roomId,
      ownerUid: uid,
      name: displayName,
      createdAt: FieldValue.serverTimestamp(),
    });
    await refuseTakenId(batch.commit());

    return { ok: true, id: ref.id };
  }
);

/** A client-picked message id that's already in use is a clean 409, not a 500. */
async function refuseTakenId(write: Promise<unknown>): Promise<void> {
  try {
    await write;
  } catch (error) {
    if ((error as { code?: unknown }).code === 6) {
      throw new HttpsError("already-exists", "That message id is already taken.");
    }
    throw error;
  }
}

/**
 * Flag, unflag or delete a chat message. Coordinator and up — the same rank
 * that reads the concierge threads, since moderating a room and staffing it
 * are the same job.
 */
export const moderateChatMessage = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    if (rankOf(request.auth?.token.role) < RANK.coordinator) {
      throw new HttpsError(
        "permission-denied",
        "You need a staff account to moderate chat."
      );
    }

    const { roomId, messageId, action } = (request.data ?? {}) as {
      roomId?: unknown;
      messageId?: unknown;
      action?: unknown;
    };
    assert(typeof roomId === "string" && roomId.length > 0, "roomId is required");
    assert(
      typeof messageId === "string" && messageId.length > 0,
      "messageId is required"
    );
    assert(
      action === "flag" ||
        action === "unflag" ||
        action === "hide" ||
        action === "unhide" ||
        action === "delete",
      'action must be "flag", "unflag", "hide", "unhide" or "delete"'
    );

    const ref = db
      .collection("chats")
      .doc(roomId)
      .collection("messages")
      .doc(messageId);
    const snap = await ref.get();
    assert(snap.exists, "That message doesn't exist.");

    if (action === "delete") {
      // An anonymous post's author record goes with it; a no-op otherwise.
      const batch = db.batch();
      batch.delete(ref);
      batch.delete(db.collection("chatAnonAuthors").doc(messageId));
      await batch.commit();
    } else if (action === "hide" || action === "unhide") {
      // Hidden, not deleted: the message stays for staff (the rules let them
      // read it) and can be put back, while guests stop seeing it at once.
      await ref.update({ hidden: action === "hide" });
    } else {
      await ref.update({ flagged: action === "flag" });
    }

    return { ok: true, roomId, messageId, action };
  }
);

/*
 * ---- Live polls --------------------------------------------------------------
 *
 * A poll belongs to one event. Staff write the question, options and settings
 * straight to `polls/{pollId}` (status "scheduled"); everything after that is
 * the server's:
 *
 *   scheduled → open    when the event's real start time passes (sweepPolls),
 *                       or staff press "Open now" (setPollState)
 *   open      → closed  when a close rule in pollRules.ts trips (checked on
 *                       every vote and every minute), or staff close it
 *
 * Answers stay hidden until close. Votes sit in `pollVotes` (a guest can read
 * only their own) and counts in `pollTallies/{pollId}`, which guests can read
 * only once the poll is closed. The poll doc carries just `voteCount` and
 * `eligibleCount` so guests can see "23 of 50 have voted" without seeing how.
 *
 * The voter pool (pollRules.ts VoterPool) is either the households that RSVP'd
 * yes to the event, or those plus walk-ins: any other signed-in, non-anonymous
 * account that opens the polls page or votes. Walk-ins are counted once per
 * event in `pollPools/{eventId}` (`walkIns`, plus a `members/{uid}` doc each),
 * so the pool, and with it every percentage, grows as they turn up. By
 * default they're counted as soon as they sign in at the venue QR
 * (venueCheckIn); an admin can switch that to "only once they open the polls
 * page". A Google sign-in is first asked whether it already RSVP'd by phone,
 * so one household isn't counted twice (needsRsvpCheck).
 */

type PollStatus = "scheduled" | "open" | "closed";

function eventStartMs(
  overlaySnap: FirebaseFirestore.DocumentSnapshot,
  eventId: string
): number {
  return Date.parse(
    (overlaySnap.get(`events.${eventId}.startsAt`) as string | undefined) ??
      EVENT_START_TIMES[eventId].startsAt
  );
}

function isKnownEvent(eventId: unknown): eventId is string {
  return (
    typeof eventId === "string" &&
    Object.prototype.hasOwnProperty.call(EVENT_START_TIMES, eventId)
  );
}

/** Households that replied yes to this event. A count query: no docs are read. */
async function rsvpYesCount(eventId: string): Promise<number> {
  const snap = await db
    .collection("rsvps")
    .where(`perEventAttendance.${eventId}`, "==", true)
    .count()
    .get();
  return snap.data().count;
}

function poolSize(
  settings: PollSettings,
  rsvpYes: number,
  walkIns: number
): number {
  return settings.voterPool === "everyone" ? rsvpYes + walkIns : rsvpYes;
}

function tallyCounts(
  tally: FirebaseFirestore.DocumentSnapshot,
  options: { id: string }[]
): number[] {
  const counts = (tally.get("counts") ?? {}) as Record<string, number>;
  return options.map((option) => counts[option.id] ?? 0);
}

function closeFields(reason: CloseReason | "staff") {
  return {
    status: "closed" as PollStatus,
    closedAt: FieldValue.serverTimestamp(),
    closeReason: reason,
  };
}

/**
 * A verified guest reports a group-room message. Two distinct reporters hide
 * it (staff can unhide). Reporting is idempotent per uid, and neither your own
 * message nor a concierge thread can be reported.
 */
export const reportChatMessage = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in before reporting.");
    }
    if (!isPhoneVerified(request.auth?.token)) {
      throw new HttpsError("permission-denied", "verify_required");
    }

    const { roomId, messageId } = (request.data ?? {}) as {
      roomId?: unknown;
      messageId?: unknown;
    };
    assert(typeof roomId === "string" && roomId.length > 0, "roomId is required");
    assert(
      typeof messageId === "string" && messageId.length > 0,
      "messageId is required"
    );
    assert(roomId === "group", "Only group messages can be reported.");

    const ref = db
      .collection("chats")
      .doc(roomId)
      .collection("messages")
      .doc(messageId);

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw new HttpsError("not-found", "That message doesn't exist.");
      }
      assert(snap.get("ownerUid") !== uid, "You can't report your own message.");
      // Only guests' messages can be reported: two numbers must not be able to
      // hide a coordinator's or the couple's message.
      assert(
        snap.get("authorRole") === "guest",
        "Only guest messages can be reported."
      );

      // Reporter uids live in a staff-only doc, never on the message guests read.
      const reportRef = db.collection("chatReports").doc(messageId);
      const reportSnap = await tx.get(reportRef);
      const uids = (reportSnap.get("uids") as string[] | undefined) ?? [];
      if (uids.includes(uid)) return;
      const count = uids.length + 1;
      tx.set(reportRef, { roomId, uids: FieldValue.arrayUnion(uid) }, { merge: true });
      tx.update(ref, {
        reportCount: count,
        ...(count >= 2 ? { hidden: true } : {}),
      });
    });

    return { ok: true };
  }
);

/**
 * Open a poll inside a transaction: stamps `openedAt` (the time rule counts
 * from it) and makes sure its tally exists. Reopening a closed poll keeps the
 * votes already cast but restarts the clock.
 */
function openPollInTx(
  tx: FirebaseFirestore.Transaction,
  pollRef: FirebaseFirestore.DocumentReference,
  tallyRef: FirebaseFirestore.DocumentReference,
  tally: FirebaseFirestore.DocumentSnapshot,
  eventId: string,
  rsvpYes: number,
  walkIns: number,
  settings: PollSettings
) {
  const total = (tally.get("total") as number | undefined) ?? 0;
  if (!tally.exists) {
    tx.set(tallyRef, { pollId: pollRef.id, eventId, counts: {}, total: 0, rsvpYes });
  } else {
    tx.update(tallyRef, { rsvpYes });
  }
  tx.update(pollRef, {
    status: "open",
    openedAt: FieldValue.serverTimestamp(),
    closedAt: null,
    closeReason: null,
    voteCount: total,
    eligibleCount: Math.max(poolSize(settings, rsvpYes, walkIns), total),
  });
}

/**
 * Adds a non-RSVP account to the event's walk-in count, once. Returns whether
 * it was new. Must run inside the caller's transaction, after its reads.
 */
function addWalkInInTx(
  tx: FirebaseFirestore.Transaction,
  poolRef: FirebaseFirestore.DocumentReference,
  memberRef: FirebaseFirestore.DocumentReference,
  member: FirebaseFirestore.DocumentSnapshot
): boolean {
  if (member.exists) return false;
  tx.set(memberRef, { joinedAt: FieldValue.serverTimestamp() });
  tx.set(poolRef, { walkIns: FieldValue.increment(1) }, { merge: true });
  return true;
}

function isAnonymous(
  auth: { token: { firebase?: { sign_in_provider?: string } } } | undefined
): boolean {
  return auth?.token.firebase?.sign_in_provider === "anonymous";
}

/**
 * One vote per guest per poll. The vote doc's id is `${pollId}_${uid}`, and
 * the transaction refuses if it already exists. The same transaction bumps the
 * tally and checks the close rules, so the vote that settles a poll is the
 * one that closes it, and no vote can land after that.
 *
 * Who may vote: a household that RSVP'd yes to the poll's event. If the poll's
 * pool is "everyone", any other signed-in, non-anonymous account may too, and
 * its first vote (or visit, joinPollPool) adds it to the walk-in count.
 */
export const castVote = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid || isAnonymous(request.auth)) {
      throw new HttpsError("unauthenticated", "Sign in before voting.");
    }
    rejectPhotographer(request.auth);
    await rejectDjIfGuestOff(request.auth);

    const { pollId, optionId } = (request.data ?? {}) as {
      pollId?: unknown;
      optionId?: unknown;
    };
    assert(typeof pollId === "string" && pollId.length > 0, "pollId is required");
    assert(
      typeof optionId === "string" && optionId.length > 0,
      "optionId is required"
    );

    if (await needsRsvpCheck(request.auth!, await db.collection("config").doc("live").get())) {
      throw new HttpsError(
        "failed-precondition",
        "Tell us whether you RSVP'd before voting.",
        { reason: "rsvp-check" }
      );
    }

    const pollRef = db.collection("polls").doc(pollId);
    const tallyRef = db.collection("pollTallies").doc(pollId);
    const voteRef = db.collection("pollVotes").doc(`${pollId}_${uid}`);

    return db.runTransaction(async (tx) => {
      const poll = await tx.get(pollRef);
      assert(poll.exists, "That poll doesn't exist.");
      if (poll.get("status") !== "open") {
        throw new HttpsError("failed-precondition", "That poll isn't open.");
      }
      const eventId = poll.get("eventId");
      assert(isKnownEvent(eventId), "That poll has no event.");
      const options = (poll.get("options") as { id: string }[] | undefined) ?? [];
      assert(
        options.some((option) => option.id === optionId),
        "That's not an option on this poll."
      );
      const settings = parsePollSettings(poll.get("settings"));

      const poolRef = db.collection("pollPools").doc(eventId);
      const memberRef = poolRef.collection("members").doc(uid);
      const [tally, vote, rsvp, pool, member] = await Promise.all([
        tx.get(tallyRef),
        tx.get(voteRef),
        tx.get(db.collection("rsvps").doc(uid)),
        tx.get(poolRef),
        tx.get(memberRef),
      ]);
      if (vote.exists) {
        throw new HttpsError("already-exists", "You've already voted on this poll.");
      }

      const repliedYes = rsvp.get(`perEventAttendance.${eventId}`) === true;
      let walkIns = (pool.get("walkIns") as number | undefined) ?? 0;
      if (!repliedYes) {
        if (settings.voterPool !== "everyone") {
          throw new HttpsError(
            "permission-denied",
            "This poll is for guests who RSVP'd to this event."
          );
        }
        if (addWalkInInTx(tx, poolRef, memberRef, member)) walkIns += 1;
      }

      tx.create(voteRef, {
        pollId,
        optionId,
        ownerUid: uid,
        createdAt: FieldValue.serverTimestamp(),
      });

      const counts = tallyCounts(tally, options).map((n, i) =>
        options[i].id === optionId ? n + 1 : n
      );
      const total = counts.reduce((sum, n) => sum + n, 0);
      const rsvpYes = (tally.get("rsvpYes") as number | undefined) ?? 0;
      const eligible = Math.max(poolSize(settings, rsvpYes, walkIns), total);

      tx.set(
        tallyRef,
        { pollId, eventId, counts: { [optionId]: FieldValue.increment(1) }, total },
        { merge: true }
      );

      const openedAt = poll.get("openedAt") as Timestamp | null | undefined;
      const reason = closeReason({
        counts,
        eligible,
        settings,
        openedAtMs: openedAt ? openedAt.toMillis() : null,
        nowMs: Date.now(),
      });
      tx.update(pollRef, {
        voteCount: total,
        eligibleCount: eligible,
        ...(reason ? closeFields(reason) : {}),
      });

      return { ok: true, closed: reason !== null };
    });
  }
);

/**
 * Adds a non-RSVP account to one event's walk-in count, once. A household that
 * RSVP'd yes to that event is already in the pool, so it's skipped. Returns
 * whether the count went up.
 */
async function countWalkIn(uid: string, eventId: string): Promise<boolean> {
  const poolRef = db.collection("pollPools").doc(eventId);
  const memberRef = poolRef.collection("members").doc(uid);
  return db.runTransaction(async (tx) => {
    const [rsvp, member] = await Promise.all([
      tx.get(db.collection("rsvps").doc(uid)),
      tx.get(memberRef),
    ]);
    if (rsvp.get(`perEventAttendance.${eventId}`) === true) return false;
    return addWalkInInTx(tx, poolRef, memberRef, member);
  });
}

/**
 * Count a walk-in toward an event's voter pool when they open the polls page.
 * With the default settings they were usually counted already, when they
 * signed in at the venue QR (venueCheckIn); this catches anyone who wasn't.
 * Does nothing for an anonymous session (can't vote).
 */
export const joinPollPool = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid || isAnonymous(request.auth)) return { counted: false };
    const { eventId } = (request.data ?? {}) as { eventId?: unknown };
    assert(isKnownEvent(eventId), "eventId is not a recognised event");

    const counted = await countWalkIn(uid, eventId);
    if (counted) await refreshOpenPolls(eventId);
    return { counted };
  }
);

/**
 * Events a guest scanning the venue QR right now is there for: from two hours
 * before an event starts until an hour after it ends, using the real,
 * overlay-adjusted times, and leaving out hidden events.
 */
function eventsAtVenueNow(
  overlaySnap: FirebaseFirestore.DocumentSnapshot,
  nowMs: number
): string[] {
  const hidden = effectiveHiddenIds(overlaySnap.get("hiddenEventIds"));
  return Object.keys(EVENT_START_TIMES).filter((eventId) => {
    if (hidden.includes(eventId)) return false;
    const startsAt = eventStartMs(overlaySnap, eventId);
    const endsAt = Date.parse(
      (overlaySnap.get(`events.${eventId}.endsAt`) as string | undefined) ??
        EVENT_START_TIMES[eventId].endsAt
    );
    return nowMs >= startsAt - 2 * 60 * 60 * 1000 && nowMs <= endsAt + 60 * 60 * 1000;
  });
}

/**
 * A Google sign-in carries no phone number, so the server can't tell whether
 * the person behind it already RSVP'd by phone under another account. Unless
 * an admin switched it off (config/live.venueRsvpCheckOff), such an account
 * is asked once, at the venue QR, and isn't counted or allowed to vote until
 * it answers. Saying yes moves them onto their RSVP account (on the phone, in
 * JoinScreen); saying no is recorded in `venueCheckIns/{uid}`.
 */
async function needsRsvpCheck(
  auth: { uid: string; token: Record<string, unknown> & { firebase?: { sign_in_provider?: string } } },
  overlaySnap: FirebaseFirestore.DocumentSnapshot
): Promise<boolean> {
  if (overlaySnap.get("venueRsvpCheckOff") === true) return false;
  if (auth.token.firebase?.sign_in_provider !== "google.com") return false;
  if (auth.token.phone_number) return false;
  const checkIn = await db.collection("venueCheckIns").doc(auth.uid).get();
  return !checkIn.exists;
}

/**
 * The venue QR's sign-in, after the guest is in. Asks the RSVP question when
 * needsRsvpCheck says so; otherwise counts them as a walk-in for every event
 * on at the venue now, unless an admin set walk-ins to count only once they
 * open the polls page (config/live.pollWalkInsAtJoinOff).
 *
 * `declinedRsvp: true` is the guest answering "No, I didn't RSVP".
 */
export const venueCheckIn = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const auth = request.auth;
    if (!auth?.uid || isAnonymous(auth)) {
      throw new HttpsError("unauthenticated", "Sign in first.");
    }
    const { declinedRsvp } = (request.data ?? {}) as { declinedRsvp?: unknown };
    const overlaySnap = await db.collection("config").doc("live").get();

    if (declinedRsvp === true) {
      await db
        .collection("venueCheckIns")
        .doc(auth.uid)
        .set({ rsvpCheck: "declined", answeredAt: FieldValue.serverTimestamp() });
    } else if (await needsRsvpCheck(auth, overlaySnap)) {
      return { askRsvp: true, counted: [] as string[] };
    }

    if (overlaySnap.get("pollWalkInsAtJoinOff") === true) {
      return { askRsvp: false, counted: [] as string[] };
    }
    const counted: string[] = [];
    for (const eventId of eventsAtVenueNow(overlaySnap, Date.now())) {
      if (await countWalkIn(auth.uid, eventId)) counted.push(eventId);
    }
    await Promise.all(counted.map((eventId) => refreshOpenPolls(eventId)));
    return { askRsvp: false, counted };
  }
);

/**
 * Takes this account back out of every walk-in count, for a guest who has
 * just proved (by phone, in JoinScreen) that they already RSVP'd under another
 * account and is about to switch to it. Any event where this account already
 * voted keeps its count, so the pool never drops below the votes cast.
 */
export const releaseWalkIn = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "Sign in first.");

    const votes = await db.collection("pollVotes").where("ownerUid", "==", uid).get();
    const votedEvents = new Set<string>();
    await Promise.all(
      votes.docs.map(async (vote) => {
        const poll = await db.collection("polls").doc(vote.get("pollId") as string).get();
        const eventId = poll.get("eventId");
        if (typeof eventId === "string") votedEvents.add(eventId);
      })
    );

    const released: string[] = [];
    for (const eventId of Object.keys(EVENT_START_TIMES)) {
      if (votedEvents.has(eventId)) continue;
      const poolRef = db.collection("pollPools").doc(eventId);
      const memberRef = poolRef.collection("members").doc(uid);
      const removed = await db.runTransaction(async (tx) => {
        const member = await tx.get(memberRef);
        if (!member.exists) return false;
        tx.delete(memberRef);
        tx.set(poolRef, { walkIns: FieldValue.increment(-1) }, { merge: true });
        return true;
      });
      if (removed) released.push(eventId);
    }
    await Promise.all(released.map((eventId) => refreshOpenPolls(eventId)));
    return { released };
  }
);

/**
 * Staff controls: open a scheduled poll early, close one by hand, or reopen a
 * closed one (votes kept, clock restarted). Coordinator and up.
 */
export const setPollState = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    if (rankOf(request.auth?.token.role) < RANK.coordinator) {
      throw new HttpsError("permission-denied", "Staff only.");
    }
    const { pollId, action } = (request.data ?? {}) as {
      pollId?: unknown;
      action?: unknown;
    };
    assert(typeof pollId === "string" && pollId.length > 0, "pollId is required");
    assert(action === "open" || action === "close", "action must be open or close");

    const pollRef = db.collection("polls").doc(pollId);
    const tallyRef = db.collection("pollTallies").doc(pollId);
    const first = await pollRef.get();
    assert(first.exists, "That poll doesn't exist.");
    const eventId = first.get("eventId");
    assert(isKnownEvent(eventId), "That poll has no event.");
    const rsvpYes = action === "open" ? await rsvpYesCount(eventId) : 0;
    const poolRef = db.collection("pollPools").doc(eventId);

    await db.runTransaction(async (tx) => {
      const [poll, tally, pool] = await Promise.all([
        tx.get(pollRef),
        tx.get(tallyRef),
        tx.get(poolRef),
      ]);
      const status = poll.get("status") as PollStatus;
      if (action === "close") {
        if (status !== "closed") tx.update(pollRef, closeFields("staff"));
        return;
      }
      if (status === "open") return;
      openPollInTx(
        tx,
        pollRef,
        tallyRef,
        tally,
        eventId,
        rsvpYes,
        (pool.get("walkIns") as number | undefined) ?? 0,
        parsePollSettings(poll.get("settings"))
      );
    });
    return { ok: true };
  }
);

/*
 * ---- Guest poll suggestions ---------------------------------------------------
 *
 * A guest can't write a poll: polls go straight to every guest's screen. They
 * can suggest one instead. `suggestPoll` files it in `pollSuggestions/{id}` as
 * "pending"; staff read the queue in the dashboard's Polls panel and either
 * add it (`decidePollSuggestion` writes a normal "scheduled" poll, which opens
 * by itself when its event starts, like any other) or decline it. Nothing a
 * guest suggests reaches another guest without a coordinator choosing it.
 *
 * The guest may read back their own suggestions (to see whether one was
 * added); staff read them all. The rules allow no client writes at all.
 */

const MAX_POLL_QUESTION_LEN = 200;
const MAX_POLL_OPTION_LEN = 80;
const MIN_POLL_OPTIONS = 2;
const MAX_POLL_OPTIONS = 4;
/** Per guest, ever. Generous for a wedding weekend; caps a spam run. */
const MAX_SUGGESTIONS_PER_GUEST = 5;
const SUGGESTION_COOLDOWN_MS = 30_000;

function parsePollQuestion(value: unknown): string {
  return cleanString(value, MAX_POLL_QUESTION_LEN, "question");
}

function parsePollOptionLabels(value: unknown): string[] {
  assert(Array.isArray(value), "options must be a list");
  const labels = (value as unknown[])
    .map((option, i) => optionalString(option, MAX_POLL_OPTION_LEN, `options[${i}]`))
    .filter((label): label is string => label !== null);
  assert(
    labels.length >= MIN_POLL_OPTIONS && labels.length <= MAX_POLL_OPTIONS,
    `A poll needs ${MIN_POLL_OPTIONS} to ${MAX_POLL_OPTIONS} choices`
  );
  const folded = labels.map((label) => label.toLocaleLowerCase());
  assert(new Set(folded).size === folded.length, "Each choice must be different");
  return labels;
}

function eventEndMs(
  overlaySnap: FirebaseFirestore.DocumentSnapshot,
  eventId: string
): number {
  return Date.parse(
    (overlaySnap.get(`events.${eventId}.endsAt`) as string | undefined) ??
      EVENT_START_TIMES[eventId].endsAt
  );
}

export const suggestPoll = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid || isAnonymous(request.auth)) {
      throw new HttpsError("unauthenticated", "Sign in before suggesting a poll.");
    }
    rejectPhotographer(request.auth);
    await rejectDjIfGuestOff(request.auth);

    const { question, options, eventId } = (request.data ?? {}) as {
      question?: unknown;
      options?: unknown;
      eventId?: unknown;
    };
    assert(isKnownEvent(eventId), "eventId is not a recognised event");
    // Lengths first: the profanity regexes must never run over unbounded text.
    const cleanQuestion = parsePollQuestion(question);
    const labels = parsePollOptionLabels(options);
    if ([cleanQuestion, ...labels].some((text) => isProfane(text))) {
      throw new HttpsError("invalid-argument", "profanity");
    }

    const overlaySnap = await db.collection("config").doc("live").get();
    if (effectiveHiddenIds(overlaySnap.get("hiddenEventIds")).includes(eventId)) {
      throw new HttpsError("failed-precondition", "event_hidden");
    }
    if (Date.now() > eventEndMs(overlaySnap, eventId)) {
      throw new HttpsError("failed-precondition", "event_over");
    }

    // Shown to staff beside the suggestion, never to other guests.
    const rsvp = await db.collection("rsvps").doc(uid).get();
    const party = rsvp.get("party") as { name?: unknown }[] | undefined;
    const rawName = party?.[0]?.name ?? request.auth?.token.name;
    const authorName =
      typeof rawName === "string" && rawName.trim() && !looksLikeContact(rawName)
        ? rawName.trim().slice(0, MAX_NAME_LEN)
        : null;

    const counterRef = db.collection("pollSuggesters").doc(uid);
    const suggestionRef = db.collection("pollSuggestions").doc();
    await db.runTransaction(async (tx) => {
      const counter = await tx.get(counterRef);
      const count = (counter.get("count") as number | undefined) ?? 0;
      const lastAt = counter.get("lastAt") as FirebaseFirestore.Timestamp | undefined;
      if (count >= MAX_SUGGESTIONS_PER_GUEST) {
        throw new HttpsError("resource-exhausted", "limit");
      }
      if (lastAt && Date.now() - lastAt.toMillis() < SUGGESTION_COOLDOWN_MS) {
        throw new HttpsError("resource-exhausted", "slow_down");
      }
      tx.set(counterRef, { count: count + 1, lastAt: FieldValue.serverTimestamp() });
      tx.create(suggestionRef, {
        question: cleanQuestion,
        options: labels,
        eventId,
        authorUid: uid,
        authorName,
        status: "pending",
        createdAt: FieldValue.serverTimestamp(),
      });
    });
    return { ok: true, id: suggestionRef.id };
  }
);

/**
 * Staff: add a guest's suggestion as a poll, optionally after tidying the
 * wording or moving it to another event, or decline it. Coordinator and up,
 * the same rank that writes polls (`managePolls`).
 */
export const decidePollSuggestion = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const staffUid = request.auth?.uid;
    if (!staffUid || rankOf(request.auth?.token.role) < RANK.coordinator) {
      throw new HttpsError("permission-denied", "Staff only.");
    }
    const { id, decision, question, options, eventId } = (request.data ?? {}) as {
      id?: unknown;
      decision?: unknown;
      question?: unknown;
      options?: unknown;
      eventId?: unknown;
    };
    assert(typeof id === "string" && /^[A-Za-z0-9]{1,64}$/.test(id), "id is required");
    assert(decision === "approve" || decision === "decline", "decision must be approve or decline");

    const suggestionRef = db.collection("pollSuggestions").doc(id);
    return db.runTransaction(async (tx) => {
      const suggestion = await tx.get(suggestionRef);
      assert(suggestion.exists, "That suggestion doesn't exist.");
      if (suggestion.get("status") !== "pending") {
        throw new HttpsError("failed-precondition", "That suggestion has already been decided.");
      }
      const decided = { decidedAt: FieldValue.serverTimestamp(), decidedBy: staffUid };
      if (decision === "decline") {
        tx.update(suggestionRef, { status: "declined", ...decided });
        return { ok: true, pollId: null };
      }

      // `null` counts as absent: the callable SDK sends an `undefined` field as null.
      const finalEventId = eventId ?? suggestion.get("eventId");
      assert(isKnownEvent(finalEventId), "eventId is not a recognised event");
      const finalQuestion = parsePollQuestion(question ?? suggestion.get("question"));
      const labels = parsePollOptionLabels(options ?? suggestion.get("options"));

      // The same shape the dashboard's own "New poll" form writes.
      const pollRef = db.collection("polls").doc();
      tx.create(pollRef, {
        question: finalQuestion,
        options: labels.map((label, i) => ({ id: `option-${i + 1}`, label })),
        eventId: finalEventId,
        settings: parsePollSettings(undefined),
        status: "scheduled",
        createdAt: FieldValue.serverTimestamp(),
        createdBy: staffUid,
      });
      tx.update(suggestionRef, { status: "approved", pollId: pollRef.id, ...decided });
      return { ok: true, pollId: pollRef.id };
    });
  }
);

/**
 * Re-check one open poll against the clock and the current pool size, and
 * close it if a rule now trips (a time limit ran out, or the pool changed).
 */
async function refreshPoll(
  pollId: string,
  eventId: string,
  rsvpYes: number
): Promise<void> {
  const pollRef = db.collection("polls").doc(pollId);
  const tallyRef = db.collection("pollTallies").doc(pollId);
  const poolRef = db.collection("pollPools").doc(eventId);
  await db.runTransaction(async (tx) => {
    const [poll, tally, pool] = await Promise.all([
      tx.get(pollRef),
      tx.get(tallyRef),
      tx.get(poolRef),
    ]);
    if (poll.get("status") !== "open") return;
    const settings = parsePollSettings(poll.get("settings"));
    const options = (poll.get("options") as { id: string }[] | undefined) ?? [];
    const counts = tallyCounts(tally, options);
    const total = counts.reduce((sum, n) => sum + n, 0);
    const walkIns = (pool.get("walkIns") as number | undefined) ?? 0;
    const eligible = Math.max(poolSize(settings, rsvpYes, walkIns), total);
    const openedAt = poll.get("openedAt") as Timestamp | null | undefined;
    const reason = closeReason({
      counts,
      eligible,
      settings,
      openedAtMs: openedAt ? openedAt.toMillis() : null,
      nowMs: Date.now(),
    });
    tx.set(tallyRef, { pollId, eventId, rsvpYes }, { merge: true });
    tx.update(pollRef, {
      eligibleCount: eligible,
      ...(reason ? closeFields(reason) : {}),
    });
  });
}

async function refreshOpenPolls(eventId: string): Promise<void> {
  const open = await db
    .collection("polls")
    .where("eventId", "==", eventId)
    .where("status", "==", "open")
    .get();
  if (open.empty) return;
  const rsvpYes = await rsvpYesCount(eventId);
  await Promise.all(open.docs.map((doc) => refreshPoll(doc.id, eventId, rsvpYes)));
}

/**
 * Every minute: open the polls whose event has started, and close the open
 * ones whose time is up. Votes close polls on their own; this catches the
 * rules that trip with nobody voting (time) and refreshes the RSVP count.
 * Event times come from config/live, same as the song queue's cutoff.
 */
export const sweepPolls = onSchedule(
  { region: REGION, schedule: "every 1 minutes", timeZone: "Asia/Kolkata" },
  async () => {
    const snap = await db
      .collection("polls")
      .where("status", "in", ["scheduled", "open"])
      .get();
    if (snap.empty) return;

    const overlaySnap = await db.collection("config").doc("live").get();
    const hidden = effectiveHiddenIds(overlaySnap.get("hiddenEventIds"));
    const nowMs = Date.now();
    const rsvpByEvent = new Map<string, Promise<number>>();
    const rsvpFor = (eventId: string) => {
      if (!rsvpByEvent.has(eventId)) rsvpByEvent.set(eventId, rsvpYesCount(eventId));
      return rsvpByEvent.get(eventId) as Promise<number>;
    };

    await Promise.all(
      snap.docs.map(async (doc) => {
        const eventId = doc.get("eventId");
        if (!isKnownEvent(eventId) || hidden.includes(eventId)) return;
        try {
          if (doc.get("status") === "open") {
            await refreshPoll(doc.id, eventId, await rsvpFor(eventId));
            return;
          }
          if (nowMs < eventStartMs(overlaySnap, eventId)) return;
          const rsvpYes = await rsvpFor(eventId);
          const tallyRef = db.collection("pollTallies").doc(doc.id);
          const poolRef = db.collection("pollPools").doc(eventId);
          await db.runTransaction(async (tx) => {
            const [poll, tally, pool] = await Promise.all([
              tx.get(doc.ref),
              tx.get(tallyRef),
              tx.get(poolRef),
            ]);
            if (poll.get("status") !== "scheduled") return;
            openPollInTx(
              tx,
              doc.ref,
              tallyRef,
              tally,
              eventId,
              rsvpYes,
              (pool.get("walkIns") as number | undefined) ?? 0,
              parsePollSettings(poll.get("settings"))
            );
          });
        } catch (error) {
          logger.error("sweepPolls: poll failed", { pollId: doc.id, error });
        }
      })
    );
  }
);

type SongStatus = "queued" | "playing" | "played" | "removed";

/*
 * Song identity. DUPLICATED VERBATIM in src/lib/music/songKey.ts — Cloud
 * Functions can't import from src/, same pattern as `normaliseDietary`. Keep
 * the two in sync. The server always computes keys itself; it never trusts
 * one sent by the client.
 */

/** Fold case and Latin diacritics only — Indic combining marks are meaningful and must survive. */
function songFold(s: string): string {
  return s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/** Punctuation to spaces, whitespace collapsed. \p{M} kept so Devanagari/Odia/Kannada vowel signs survive. */
function songSquash(s: string): string {
  return s
    .replace(/[^\p{L}\p{N}\p{M}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Title-ish text: drops "(From "Film")" / "[Remix]" segments, a trailing
 * " - Trending Version" style suffix and any "feat./ft." clause.
 */
function normaliseSongText(s: string): string {
  let t = songFold(s);
  t = t.replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
  t = t.replace(/\s[-–—]\s.*$/, " ");
  t = t.replace(/\s(?:feat|ft)\b.*$/, " ");
  return songSquash(t);
}

/** First credited artist only: "A, B & C" and "A feat. B" both become "A". */
function songFirstArtist(artist: string): string {
  const t = songFold(artist);
  const first = t.split(/\s*,\s*|\s*&\s*|\s+x\s+|\s+feat\b|\s+ft\b|\s+and\s+/)[0] ?? "";
  return songSquash(first.replace(/\([^)]*\)|\[[^\]]*\]/g, " "));
}

/** "title|first artist", both normalised. The identity of a specific recording. */
function songKey(title: string, artist: string): string {
  return `${normaliseSongText(title)}|${songFirstArtist(artist ?? "")}`;
}

/** The title alone, spaces removed too, so "Mr. Brightside" and "mr brightside" meet. */
function songTitleKey(title: string): string {
  return normaliseSongText(title).replace(/\s+/g, "");
}

/**
 * Queue doc ids are deterministic, so "does this song already exist?" is a
 * single doc read inside the transaction rather than a query, and two guests
 * requesting the same song at the same instant land on the same doc.
 *
 * Two kinds of id share one shape (`<event>_<24 hex>`):
 *   - the TITLE id, hash(title key): the first request for a title claims it,
 *     matched or not. Unmatched requests always land here.
 *   - the TRACK id, hash(songKey): only used for a matched song whose title
 *     is already claimed by a *different* artist (two songs, same name).
 * songKey always contains "|", a title key never does, so they can't collide.
 */
function songDocId(eventId: string, key: string): string {
  const digest = createHash("sha256").update(key).digest("hex");
  return `${eventId}_${digest.slice(0, 24)}`;
}

const MAX_ALBUM_LEN = 160;

/** Artwork is hot-linked from Apple's CDN only; anything else is dropped, not rejected. */
function cleanArtworkUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 500) {
    return null;
  }
  try {
    const u = new URL(value);
    if (u.protocol !== "https:") return null;
    if (!u.hostname.endsWith(".mzstatic.com")) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * Whether the song queue for this event takes requests and votes right now:
 * until 30 minutes before the event's real, overlay-adjusted start, then
 * closed — guests should be dancing, not on their phones. Staff can reopen it
 * with config/live.songRequestsOverride (the "lift cutoff" toggle), which
 * keeps every event's queue open regardless of the clock.
 * Times are never taken from the client.
 */
function songQueueOpen(
  overlaySnap: FirebaseFirestore.DocumentSnapshot,
  eventId: string,
  nowMs: number
): boolean {
  if (overlaySnap.get("songRequestsOverride") === true) return true;
  const startsAtMs = Date.parse(
    (overlaySnap.get(`events.${eventId}.startsAt`) as string | undefined) ??
      EVENT_START_TIMES[eventId].startsAt
  );
  return nowMs < startsAtMs - SONG_REQUEST_CUTOFF_MS;
}

/**
 * Shared by submitSongRequest and setSongVote. Any signed-in, non-anonymous
 * account may use the queue — no RSVP needed, so walk-ins who sign in through
 * the venue QR (/join) can request and vote (owner's call, 2026-12-07). The
 * event must be real, not hidden, and its queue not switched off on the
 * dashboard (songQueueOffEventIds).
 */
async function assertCanUseSongQueue(
  auth: { token: { firebase?: { sign_in_provider?: string } } } | undefined,
  eventId: unknown
) {
  if (auth?.token.firebase?.sign_in_provider === "anonymous") {
    throw new HttpsError("unauthenticated", "Sign in before using the song queue.");
  }
  assert(
    typeof eventId === "string" &&
      Object.prototype.hasOwnProperty.call(EVENT_START_TIMES, eventId),
    "eventId is not a recognised event"
  );

  const overlaySnap = await db.collection("config").doc("live").get();
  const hidden = effectiveHiddenIds(overlaySnap.get("hiddenEventIds"));
  assert(!hidden.includes(eventId), "eventId is not a recognised event");
  const queueOff = overlaySnap.get("songQueueOffEventIds");
  if (Array.isArray(queueOff) && queueOff.includes(eventId)) {
    throw new HttpsError("failed-precondition", "There's no song queue for this event.");
  }

  return { eventId: eventId as string, overlaySnap };
}

/**
 * Add a song to an event's public queue (`songQueue`), or merge into the
 * existing entry for the same song. Every request is also logged privately in
 * `songRequests` with who asked and their note, for staff — the public queue
 * carries no uid and no note.
 *
 * The phone may first match the request to a real iTunes track (metadata
 * only: trackId, album, artwork). Which entry a request joins:
 *   matched  → the entry already holding this exact track (title + first
 *              artist), else the title's entry if it's unmatched or has the
 *              same artist (and it gains the track's details), else a new
 *              entry of its own.
 *   typed    → the entry for that exact track if the typed artist matches
 *              one, otherwise the title's entry, new or existing. A typed
 *              artist is too unreliable to split a song off on its own.
 * So "kesariya" typed and "Kesariya / Arijit Singh" picked from search end
 * up as one song, but two different songs that share a name stay apart.
 *
 * No per-guest limits (owner's call, 2026-12-07): a guest may add any number
 * of songs, and asking for the same song again counts again — requestCount
 * goes up and staff get another log entry. That never touches votes (one per
 * song per guest, setSongVote) or the order (votes, then first asked).
 * Requesting does not cast a vote; voting is setSongVote.
 */
export const submitSongRequest = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in before requesting a song.");
    }
    rejectPhotographer(request.auth);
    await rejectDjIfGuestOff(request.auth);

    const { eventId: rawEventId, title, artist, note, trackId, album, artworkUrl } =
      (request.data ?? {}) as {
        eventId?: unknown;
        title?: unknown;
        artist?: unknown;
        note?: unknown;
        trackId?: unknown;
        album?: unknown;
        artworkUrl?: unknown;
      };
    const { eventId, overlaySnap } = await assertCanUseSongQueue(request.auth, rawEventId);

    assert(
      songQueueOpen(overlaySnap, eventId, Date.now()),
      "Song requests for this event are closed right now."
    );

    assert(
      eventId === SONG_REQUEST_EVENT_ID,
      "Song requests are only open for the Sangeet."
    );

    const cleanTitle = cleanString(title, MAX_SONG_LEN, "title");
    const cleanArtist = optionalString(artist, MAX_ARTIST_LEN, "artist");
    const cleanNote = optionalString(note, MAX_NOTE_LEN, "note");
    const cleanAlbum = optionalString(album, MAX_ALBUM_LEN, "album");
    assert(
      trackId === undefined ||
        trackId === null ||
        (typeof trackId === "number" && Number.isSafeInteger(trackId) && trackId > 0),
      "trackId must be a positive integer"
    );
    const cleanTrackId = typeof trackId === "number" ? trackId : null;
    const matched = cleanTrackId !== null;
    // A track without an artist isn't a usable match; treat it as typed.
    const track = matched && cleanArtist
      ? {
          trackId: cleanTrackId,
          album: cleanAlbum,
          artworkUrl: cleanArtworkUrl(artworkUrl),
        }
      : null;

    const titleKey = songTitleKey(cleanTitle);
    assert(titleKey.length > 0, "title must contain at least one letter or number");
    const key = cleanArtist ? songKey(cleanTitle, cleanArtist) : null;

    const titleRef = db.collection("songQueue").doc(songDocId(eventId, titleKey));
    const trackRef = key ? db.collection("songQueue").doc(songDocId(eventId, key)) : null;

    const result = await db.runTransaction(async (tx) => {
      const [titleSnap, trackSnap] = await Promise.all([
        tx.get(titleRef),
        trackRef ? tx.get(trackRef) : Promise.resolve(null),
      ]);

      // Pick the entry this request joins (see the doc comment above).
      let target: FirebaseFirestore.DocumentReference;
      let existing: FirebaseFirestore.DocumentSnapshot | null;
      if (trackSnap?.exists) {
        target = trackRef!;
        existing = trackSnap;
      } else if (!titleSnap.exists) {
        target = titleRef;
        existing = null;
      } else {
        const entryKey = titleSnap.get("songKey") as string | null | undefined;
        const entryArtist = titleSnap.get("artist") as string | null | undefined;
        const sameSong =
          !track || // typed: the title is all we trust, as before matching existed
          entryKey === key ||
          (!entryKey && (!entryArtist || songKey(cleanTitle, entryArtist) === key));
        if (sameSong) {
          target = titleRef;
          existing = titleSnap;
        } else {
          target = trackRef!;
          existing = null;
        }
      }

      if (existing) {
        const status = existing.get("status") as SongStatus;
        if (status === "played" || status === "playing") {
          throw new HttpsError("failed-precondition", "That song has already been played.");
        }
        if (status === "removed") {
          throw new HttpsError("failed-precondition", "That song can't be requested.");
        }
      }

      const logRef = db.collection("songRequests").doc();

      if (existing) {
        const update: Record<string, unknown> = {
          requestCount: FieldValue.increment(1),
        };
        if (track && !existing.get("trackId")) {
          // First real match upgrades a typed entry: the track's own title,
          // artist and artwork replace whatever was typed.
          update.title = cleanTitle;
          update.artist = cleanArtist;
          update.songKey = key;
          update.trackId = track.trackId;
          update.album = track.album;
          update.artworkUrl = track.artworkUrl;
        } else if (cleanArtist && !existing.get("artist")) {
          // First guest to name the artist fills it in for everyone.
          update.artist = cleanArtist;
        }
        tx.update(target, update);
      } else {
        tx.create(target, {
          eventId,
          title: cleanTitle,
          artist: cleanArtist,
          // Only a matched entry pins a specific recording; a typed one stays
          // open for the first match to claim it.
          songKey: track ? key : null,
          trackId: track?.trackId ?? null,
          album: track?.album ?? null,
          artworkUrl: track?.artworkUrl ?? null,
          votes: 0,
          requestCount: 1,
          status: "queued" satisfies SongStatus,
          createdAt: FieldValue.serverTimestamp(),
        });
      }

      tx.create(logRef, {
        eventId,
        ownerUid: uid,
        title: cleanTitle,
        artist: cleanArtist,
        note: cleanNote,
        trackId: track?.trackId ?? null,
        matched: track !== null,
        queueId: target.id,
        createdAt: FieldValue.serverTimestamp(),
      });

      return { queueId: target.id, logId: logRef.id, merged: existing !== null };
    });

    return { ok: true, id: result.logId, queueId: result.queueId, merged: result.merged };
  }
);

/**
 * Upvote a song, or take the upvote back. One vote per song per guest, and
 * no cap on how many songs a guest votes for — so mashing the arrow can only
 * ever toggle the same single vote.
 *
 * A vote is its own doc, songVotes/{songId}_{uid}, the same compound-id
 * pattern pollVotes uses: the doc existing IS the vote. The vote doc and the
 * song's `votes` counter change in one transaction, so they can't drift apart
 * even when the same guest's taps race each other.
 *
 * Idempotent: `voted: true` when you've already voted (or `false` when you
 * haven't) is a no-op, not an error, so a double-tap can't fail or
 * double-count. Voting obeys the same open/closed window as requesting.
 */
export const setSongVote = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) {
      throw new HttpsError("unauthenticated", "Sign in before voting.");
    }
    await rejectDjIfGuestOff(request.auth);

    const { songId, voted } = (request.data ?? {}) as {
      songId?: unknown;
      voted?: unknown;
    };
    assert(
      typeof songId === "string" && /^[a-z]+_[0-9a-f]{24}$/.test(songId),
      "songId is not recognised"
    );
    assert(typeof voted === "boolean", "voted must be true or false");

    // The event comes from the song's own doc, never from the client.
    const songRef = db.collection("songQueue").doc(songId as string);
    const preSnap = await songRef.get();
    if (!preSnap.exists) {
      throw new HttpsError("not-found", "That song isn't in the queue.");
    }
    const { eventId, overlaySnap } = await assertCanUseSongQueue(
      request.auth,
      preSnap.get("eventId")
    );
    assert(
      songQueueOpen(overlaySnap, eventId, Date.now()),
      "Voting for this event is closed right now."
    );

    const voteRef = db.collection("songVotes").doc(`${songId}_${uid}`);

    await db.runTransaction(async (tx) => {
      const [songSnap, voteSnap] = await Promise.all([
        tx.get(songRef),
        tx.get(voteRef),
      ]);
      if (!songSnap.exists) {
        throw new HttpsError("not-found", "That song isn't in the queue.");
      }
      if (voted === voteSnap.exists) return; // already in the state asked for

      if (songSnap.get("status") !== "queued") {
        throw new HttpsError("failed-precondition", "That song isn't open for votes any more.");
      }

      if (voted) {
        tx.create(voteRef, {
          songId,
          eventId,
          ownerUid: uid,
          createdAt: FieldValue.serverTimestamp(),
        });
        tx.update(songRef, { votes: FieldValue.increment(1) });
      } else {
        tx.delete(voteRef);
        tx.update(songRef, { votes: FieldValue.increment(-1) });
      }
    });

    return { ok: true, voted };
  }
);

const SONG_STATUSES: readonly SongStatus[] = ["queued", "playing", "played", "removed"];

/**
 * DJ controls: move a queued song to playing / played / removed, or put it
 * back in the queue. DJ and up (`runSongQueue` in roles.ts — keep in sync).
 *
 * Only one song per event is "playing" at a time: starting a song marks
 * whatever was playing in that event as played, in the same transaction, so
 * guests never see two "now playing" songs.
 *
 * Votes are left as they were. A song put back in the queue keeps its count,
 * and votes on a played song simply stop mattering because the guest-facing
 * queue only lists `queued` songs.
 */
export const setSongStatus = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    if (!isDj(request.auth?.token.role)) {
      throw new HttpsError("permission-denied", "Only the DJ or staff can run the song queue.");
    }

    const { songId, status } = (request.data ?? {}) as {
      songId?: unknown;
      status?: unknown;
    };
    assert(
      typeof songId === "string" && /^[a-z]+_[0-9a-f]{24}$/.test(songId),
      "songId is not recognised"
    );
    assert(
      typeof status === "string" && (SONG_STATUSES as readonly string[]).includes(status),
      "status must be queued, playing, played or removed"
    );

    const songRef = db.collection("songQueue").doc(songId as string);

    await db.runTransaction(async (tx) => {
      const songSnap = await tx.get(songRef);
      if (!songSnap.exists) {
        throw new HttpsError("not-found", "That song isn't in the queue.");
      }
      const eventId = songSnap.get("eventId") as string;

      if (status === "playing") {
        const nowPlaying = await tx.get(
          db
            .collection("songQueue")
            .where("eventId", "==", eventId)
            .where("status", "==", "playing")
        );
        for (const doc of nowPlaying.docs) {
          if (doc.id !== songId) {
            tx.update(doc.ref, { status: "played", playedAt: FieldValue.serverTimestamp() });
          }
        }
      }

      const update: Record<string, unknown> = {
        status,
        statusUpdatedAt: FieldValue.serverTimestamp(),
        statusUpdatedBy: request.auth?.uid ?? null,
      };
      if (status === "played") update.playedAt = FieldValue.serverTimestamp();
      tx.update(songRef, update);
    });

    return { ok: true };
  }
);

/* -------------------------------------------------------------------------
 * The runtime overlay — config/live.
 * ---------------------------------------------------------------------- */

const MAX_SCHEDULE_KEYS = 40;
const MAX_CONTACTS = 20;

/**
 * Writes the couple's runtime edits to `config/live`.
 *
 * This is the answer to "the Haldi moved to 11 — do we redeploy?". Event and
 * meal times and the emergency contact list live in one Firestore document that
 * the app merges over its compiled-in config on every render, so a change here
 * is live inside a minute with no build, no deploy and no repo access.
 *
 * Two capabilities, checked per section rather than once at the top, because
 * they genuinely differ: moving a ceremony is the couple's call (it reshapes
 * every guest's schedule and, through mealsForEvents, which meals they see),
 * while a coordinator is exactly the person who should be able to correct the
 * hotel's front-desk number at 11pm. A coordinator sending both sections gets
 * the contacts written and the times refused — as one error, before anything is
 * written, so a partial success is impossible.
 *
 * Firestore rules deny every client write to this document, so this callable is
 * the only way in. That is not belt-and-braces: an inverted start/end pair does
 * not fail anywhere downstream, it silently empties a guest's meal list, and a
 * check that only exists in a dashboard form is a check a `curl` skips.
 *
 * Sending `null` for an event or schedule entry clears that override and lets
 * the value compiled into the build show through again — the "put it back how
 * it was" affordance, which matters more than it sounds when someone has just
 * mistyped a time an hour before an event.
 */
export const updateWeddingLive = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const rank = rankOf(request.auth?.token.role);
    assertSignedInStaff(rank);

    const {
      events,
      schedule,
      emergencyContacts,
      songRequestsOverride,
      songQueueOffEventIds,
      hiddenEventIds,
      mealsHidden,
      stream,
      chatOpen,
      galleryOpen,
      photoUploadsCloseAt,
      photographerGalleryUrl,
      faceSearchEnabled,
      downloadsEnabled,
      originalDownloads,
      galleryKeepUntil,
      chatAnonymousOff,
      pollWalkInsAtJoinOff,
      venueRsvpCheckOff,
      djGuestFeatures,
    } = (request.data ?? {}) as {
      events?: unknown;
      schedule?: unknown;
      emergencyContacts?: unknown;
      songRequestsOverride?: unknown;
      songQueueOffEventIds?: unknown;
      hiddenEventIds?: unknown;
      mealsHidden?: unknown;
      stream?: unknown;
      chatOpen?: unknown;
      galleryOpen?: unknown;
      photoUploadsCloseAt?: unknown;
      photographerGalleryUrl?: unknown;
      faceSearchEnabled?: unknown;
      downloadsEnabled?: unknown;
      originalDownloads?: unknown;
      galleryKeepUntil?: unknown;
      chatAnonymousOff?: unknown;
      pollWalkInsAtJoinOff?: unknown;
      venueRsvpCheckOff?: unknown;
      djGuestFeatures?: unknown;
    };

    const touchesTimes = events !== undefined || schedule !== undefined;
    const touchesContacts = emergencyContacts !== undefined;
    const touchesSongOverride = songRequestsOverride !== undefined;
    const touchesSongQueueOff = songQueueOffEventIds !== undefined;
    const touchesHidden = hiddenEventIds !== undefined;
    const touchesMeals = mealsHidden !== undefined;
    const touchesStream = stream !== undefined;
    const touchesChatOpen = chatOpen !== undefined;
    const touchesGallery =
      galleryOpen !== undefined ||
      photoUploadsCloseAt !== undefined ||
      photographerGalleryUrl !== undefined ||
      faceSearchEnabled !== undefined ||
      downloadsEnabled !== undefined ||
      originalDownloads !== undefined ||
      galleryKeepUntil !== undefined;
    const touchesChatAnonymous = chatAnonymousOff !== undefined;
    const touchesPollVoters =
      pollWalkInsAtJoinOff !== undefined || venueRsvpCheckOff !== undefined;
    const touchesDjGuest = djGuestFeatures !== undefined;
    assert(
      touchesTimes ||
        touchesContacts ||
        touchesSongOverride ||
        touchesHidden ||
        touchesMeals ||
        touchesStream ||
        touchesChatOpen ||
        touchesGallery ||
        touchesSongQueueOff ||
        touchesChatAnonymous ||
        touchesPollVoters ||
        touchesDjGuest,
      "Nothing to update."
    );

    // Stream and chat gating: couple (3), like the schedule. Keep in sync
    // with CAPABILITIES in src/lib/auth/roles.ts.
    if ((touchesStream || touchesChatOpen) && rank < RANK.couple) {
      throw new HttpsError(
        "permission-denied",
        "Only the couple can change the live stream or chat."
      );
    }

    // manageGallery = couple (3). Keep in sync with CAPABILITIES in
    // src/lib/auth/roles.ts.
    if (touchesGallery && rank < RANK.couple) {
      throw new HttpsError(
        "permission-denied",
        "Only the couple can change the gallery settings."
      );
    }

    // managePollVoters = admin. Keep in sync with CAPABILITIES in
    // src/lib/auth/roles.ts.
    if (touchesPollVoters && rank < RANK.admin) {
      throw new HttpsError(
        "permission-denied",
        "Only an admin can change how poll voters are counted."
      );
    }

    // editSchedule = couple (3). Keep in sync with CAPABILITIES in
    // src/lib/auth/roles.ts.
    if ((touchesTimes || touchesHidden || touchesMeals) && rank < RANK.couple) {
      throw new HttpsError(
        "permission-denied",
        "Only the couple can change the schedule."
      );
    }

    // overrideSongDeadline = couple (3). Keep in sync with CAPABILITIES in
    // src/lib/auth/roles.ts.
    if (touchesSongOverride && rank < RANK.couple) {
      throw new HttpsError(
        "permission-denied",
        "Only the couple or an admin can change the song-request cutoff."
      );
    }

    // toggleSongQueue = couple (it also covers djGuestFeatures). Keep in sync
    // with CAPABILITIES in src/lib/auth/roles.ts.
    if ((touchesSongQueueOff || touchesDjGuest) && rank < RANK.couple) {
      throw new HttpsError(
        "permission-denied",
        "Only the couple or an admin can change the DJ's settings."
      );
    }

    const update: Record<string, unknown> = {
      updatedAt: new Date().toISOString(),
      updatedBy: request.auth?.uid ?? null,
    };

    /*
     * Nested maps, NOT dotted keys.
     *
     * `set(…, {merge: true})` reads a string key as a field *name*, dots and
     * all — so `update["events.haldi"] = …` writes a top-level field literally
     * called "events.haldi" and the reader's `overlay.events` stays undefined.
     * It looks right in the console and silently overrides nothing. Only
     * `update()` reads dots as a path, and `update()` throws when the document
     * doesn't exist, which it doesn't until the first save.
     *
     * `merge: true` merges maps recursively, so writing `{events: {haldi: …}}`
     * still leaves `events.mehendi` alone — two people editing different rows
     * don't clobber each other, which was the point of the dotted keys anyway.
     *
     * One exception, and it bites: an EMPTY map is a leaf in the merge mask, so
     * `{schedule: {}}` replaces the whole section with nothing rather than
     * merging nothing into it. A caller sending an empty section is saying "no
     * changes here", never "delete every override" — clearing one is per-id, by
     * sending `null` for that id. Hence the length checks before assigning.
     */
    const eventPatch: Record<string, unknown> = {};
    const schedulePatch: Record<string, unknown> = {};

    if (events !== undefined) {
      assertPlainObject(events, "events");
      for (const [id, patch] of Object.entries(events as Record<string, unknown>)) {
        assert(
          (EVENT_IDS as readonly string[]).includes(id),
          `"${id}" is not an event`
        );

        if (patch === null) {
          eventPatch[id] = FieldValue.delete();
          continue;
        }

        assertPlainObject(patch, `events.${id}`);
        const { startsAt, endsAt } = patch as Record<string, unknown>;

        /*
         * Both ends are required together. A patch carrying only a new start
         * would be merged over a stale end, and the pair — not either field —
         * is what mealsForEvents reads.
         */
        const from = parseInstant(startsAt, `events.${id}.startsAt`);
        const to = parseInstant(endsAt, `events.${id}.endsAt`);
        assert(
          Date.parse(to) >= Date.parse(from),
          `${id} would end before it starts`
        );

        eventPatch[id] = { startsAt: from, endsAt: to };
      }
      if (Object.keys(eventPatch).length > 0) update.events = eventPatch;
    }

    if (schedule !== undefined) {
      assertPlainObject(schedule, "schedule");
      const entries = Object.entries(schedule as Record<string, unknown>);
      assert(
        entries.length <= MAX_SCHEDULE_KEYS,
        `No more than ${MAX_SCHEDULE_KEYS} schedule entries`
      );

      /*
       * Schedule ids are NOT validated against a list, unlike event ids. The
       * ids live in the config literal and Functions is a separate package that
       * cannot import from ../src — duplicating them here is the seam described
       * in Core_and_Studio.md, and duplicating one more list to enforce a
       * constraint that costs nothing to leave open isn't worth it: applyOverlay
       * maps over the literal's own items, so an id it doesn't recognise is
       * ignored rather than rendered. The key cap is what stops the document
       * being used as free storage.
       */
      for (const [id, patch] of entries) {
        assert(id.length > 0 && id.length <= 64, "schedule id is out of range");
        // These become map keys, so the character set is Firestore's problem as
        // well as ours: a leading `__` or a stray dot is a write error rather
        // than a rejected argument, which surfaces as a 500 instead of a
        // message. Config ids are slugs; hold callers to that.
        assert(/^[a-z0-9][a-z0-9_-]*$/i.test(id), `"${id}" is not a schedule id`);

        if (patch === null) {
          schedulePatch[id] = FieldValue.delete();
          continue;
        }

        assertPlainObject(patch, `schedule.${id}`);
        schedulePatch[id] = {
          startsAt: parseInstant(
            (patch as Record<string, unknown>).startsAt,
            `schedule.${id}.startsAt`
          ),
        };
      }
      if (Object.keys(schedulePatch).length > 0) update.schedule = schedulePatch;
    }

    if (emergencyContacts !== undefined) {
      assert(
        Array.isArray(emergencyContacts),
        "emergencyContacts must be an array"
      );
      const list = emergencyContacts as unknown[];
      assert(
        list.length <= MAX_CONTACTS,
        `No more than ${MAX_CONTACTS} emergency contacts`
      );

      // Replaced wholesale rather than merged. The dashboard edits the list as
      // a list — reordering and deletion are ordinary operations on it, and
      // neither survives a key-by-key merge.
      update.emergencyContacts = list.map((entry, i) => {
        assertPlainObject(entry, `emergencyContacts[${i}]`);
        const contact = entry as Record<string, unknown>;
        return {
          id: cleanString(contact.id, 64, `emergencyContacts[${i}].id`),
          name: cleanString(contact.name, MAX_NAME_LEN, `emergencyContacts[${i}].name`),
          role: cleanString(contact.role, MAX_NAME_LEN, `emergencyContacts[${i}].role`),
          phone: cleanString(contact.phone, 32, `emergencyContacts[${i}].phone`),
        };
      });
    }

    if (touchesSongOverride) {
      assert(
        typeof songRequestsOverride === "boolean",
        "songRequestsOverride must be a boolean"
      );
      update.songRequestsOverride = songRequestsOverride;
    }

    // Whether a DJ account also gets guest features (the DJ is often a guest).
    if (touchesDjGuest) {
      assert(typeof djGuestFeatures === "boolean", "djGuestFeatures must be a boolean");
      update.djGuestFeatures = djGuestFeatures;
    }

    /*
     * Events whose song queue is switched OFF — absent or `[]` means every
     * event has one. Stored as the off-list, not an on-list, so a new event
     * (or a config/live that predates this field) gets a queue by default.
     * Replaced whole on every save, like hiddenEventIds.
     */
    if (touchesSongQueueOff) {
      assert(Array.isArray(songQueueOffEventIds), "songQueueOffEventIds must be a list");
      const ids = songQueueOffEventIds as unknown[];
      assert(ids.length <= EVENT_IDS.length, "Too many events");
      for (const id of ids) {
        assert(
          typeof id === "string" && (EVENT_IDS as readonly string[]).includes(id),
          "songQueueOffEventIds contains an unknown event"
        );
      }
      update.songQueueOffEventIds = [...new Set(ids as string[])];
    }

    /*
     * Switches anonymous posting in the group chat off (or back on). Absent or
     * `false` means guests may post as "Anonymous". moderateChat = coordinator,
     * which assertSignedInStaff above already requires: the people who moderate
     * the room decide whether it allows anonymous posts.
     */
    if (touchesChatAnonymous) {
      assert(typeof chatAnonymousOff === "boolean", "chatAnonymousOff must be true or false");
      update.chatAnonymousOff = chatAnonymousOff;
    }

    /*
     * Poll voter counting (see "Live polls"). Both default on when absent:
     *   pollWalkInsAtJoinOff — `true` counts a walk-in only once they open the
     *     polls page, not as soon as they sign in at the venue QR.
     *   venueRsvpCheckOff    — `true` stops asking Google sign-ins at the
     *     venue whether they already RSVP'd by phone.
     */
    if (pollWalkInsAtJoinOff !== undefined) {
      assert(typeof pollWalkInsAtJoinOff === "boolean", "pollWalkInsAtJoinOff must be true or false");
      update.pollWalkInsAtJoinOff = pollWalkInsAtJoinOff;
    }
    if (venueRsvpCheckOff !== undefined) {
      assert(typeof venueRsvpCheckOff === "boolean", "venueRsvpCheckOff must be true or false");
      update.venueRsvpCheckOff = venueRsvpCheckOff;
    }

    /*
     * Which ceremonies guests are not shown — for an event the couple aren't
     * sure will happen. Replaced whole on every save, like the contacts, so
     * there is no merge-mask question to get wrong: `[]` un-hides everything.
     * Hiding touches no reply; a guest's stored attendance for the event
     * survives, and un-hiding brings it back exactly as it was.
     */
    if (touchesHidden) {
      assert(Array.isArray(hiddenEventIds), "hiddenEventIds must be a list");
      const ids = hiddenEventIds as unknown[];
      assert(ids.length <= EVENT_IDS.length, "Too many hidden events");
      for (const id of ids) {
        assert(
          typeof id === "string" &&
            (EVENT_IDS as readonly string[]).includes(id),
          "hiddenEventIds contains an unknown event"
        );
      }
      update.hiddenEventIds = [...new Set(ids as string[])];
    }

    // Meals hidden from guests: a flat boolean, so neither merge-mask trap
    // applies. Staff still see them (the dashboard reads includeHidden).
    if (touchesMeals) {
      assert(typeof mealsHidden === "boolean", "mealsHidden must be true or false");
      update.mealsHidden = mealsHidden;
    }

    /*
     * The ceremony's live stream. `null` removes the field outright
     * (FieldValue.delete) rather than storing a null, so "no stream" is the
     * absence of the key. The event is fixed to the wedding: remote guests
     * watch the ceremony, nothing else.
     */
    if (touchesStream) {
      if (stream === null) {
        update.stream = FieldValue.delete();
      } else {
        assertPlainObject(stream, "stream");
        const videoId = (stream as Record<string, unknown>).videoId;
        assert(
          typeof videoId === "string" && /^[A-Za-z0-9_-]{11}$/.test(videoId),
          "stream.videoId must be an 11-character YouTube video id"
        );
        update.stream = { videoId, event: "wedding" };
      }
    }

    if (touchesChatOpen) {
      assert(typeof chatOpen === "boolean", "chatOpen must be a boolean");
      update.chatOpen = chatOpen;
    }

    /*
     * The single gallery's three runtime settings (docs/Single_Gallery_Plan.md).
     * Flat scalars, so none of the merge-mask traps above apply. `null` on the
     * two optional ones clears the override: the close date falls back to
     * DEFAULT_PHOTO_UPLOADS_CLOSE_AT, the photographer link disappears.
     */
    if (galleryOpen !== undefined) {
      assert(typeof galleryOpen === "boolean", "galleryOpen must be a boolean");
      update.galleryOpen = galleryOpen;
    }
    if (faceSearchEnabled !== undefined) {
      assert(
        typeof faceSearchEnabled === "boolean",
        "faceSearchEnabled must be a boolean"
      );
      update.faceSearchEnabled = faceSearchEnabled;
    }
    // Gallery downloads (docs/face-search/Gallery_Extras.md). Read with these
    // defaults by getGalleryDownload and src/content/overlay.ts: downloads on,
    // full size off.
    if (downloadsEnabled !== undefined) {
      assert(typeof downloadsEnabled === "boolean", "downloadsEnabled must be a boolean");
      update.downloadsEnabled = downloadsEnabled;
    }
    if (originalDownloads !== undefined) {
      assert(typeof originalDownloads === "boolean", "originalDownloads must be a boolean");
      update.originalDownloads = originalDownloads;
    }
    // How long the gallery stays online: a 3-month base, extended for a fee.
    // Admin only — the couple can't extend their own hosting. `null` returns
    // to the compiled date.
    if (galleryKeepUntil !== undefined) {
      if (rank < RANK.admin) {
        throw new HttpsError("permission-denied", "Only an admin can change how long photos are kept.");
      }
      if (galleryKeepUntil === null) {
        update.galleryKeepUntil = FieldValue.delete();
      } else {
        assert(
          typeof galleryKeepUntil === "string" &&
            /^\d{4}-\d{2}-\d{2}$/.test(galleryKeepUntil) &&
            !Number.isNaN(Date.parse(`${galleryKeepUntil}T00:00:00+05:30`)),
          "galleryKeepUntil must be a date, YYYY-MM-DD"
        );
        update.galleryKeepUntil = galleryKeepUntil;
      }
    }
    if (photoUploadsCloseAt !== undefined) {
      update.photoUploadsCloseAt =
        photoUploadsCloseAt === null
          ? FieldValue.delete()
          : parseInstant(photoUploadsCloseAt, "photoUploadsCloseAt");
    }
    if (photographerGalleryUrl !== undefined) {
      update.photographerGalleryUrl =
        photographerGalleryUrl === null || photographerGalleryUrl === ""
          ? FieldValue.delete()
          : parseHttpsUrl(photographerGalleryUrl, "photographerGalleryUrl");
    }

    await db.collection("config").doc("live").set(update, { merge: true });

    logger.info("wedding live config updated", {
      uid: request.auth?.uid,
      sections: Object.keys(update).filter(
        (k) => k !== "updatedAt" && k !== "updatedBy"
      ),
    });

    return { ok: true, updatedAt: update.updatedAt };
  }
);

/**
 * The read half of `updateWeddingLive`: `config/live` as plain JSON, for the
 * Next server to merge over the compiled literal (src/lib/wedding/live.ts).
 *
 * WHY THIS EXISTS. The Next server used to read the document straight off the
 * Firestore REST API, unauthenticated — the rules make it a public `get`. That
 * worked against the emulator and silently failed in production: with App Check
 * enforced on Firestore, a request carrying no App Check token is refused with a
 * 403 whatever the rules say, and a server has no browser to mint one. live.ts
 * swallows read failures by design, so every dashboard edit saved, and every
 * guest kept seeing the compiled times.
 *
 * The Admin SDK sits outside App Check, so reading here and handing the result
 * back over HTTP restores the intended access level — exactly the public `get`
 * the rules already grant — without putting a service-account key on Vercel.
 *
 * Deliberately an `onRequest`, not a callable: the caller is `fetch` inside a
 * server component, which is what lets Next cache it (one call a minute for
 * every guest, not one per render). There is no App Check here for the same
 * reason there was none on the REST read — the server can't present a token —
 * and nothing in the response is not already on every guest's screen.
 *
 * Read-only, GET-only, a fixed document, and the fields `applyOverlay` reads
 * and nothing else. A null body means "no overlay yet", the ordinary case
 * before the couple's first edit, and live.ts treats it that way.
 */
export const getWeddingLive = onRequest(
  { region: REGION, maxInstances: 5, memory: "256MiB", invoker: "public" },
  async (req, res) => {
    if (req.method !== "GET") {
      res.set("Allow", "GET").status(405).send("Method Not Allowed");
      return;
    }

    try {
      const snap = await db.collection("config").doc("live").get();
      // Next caches this server-side (live.ts); nothing in between should.
      res.set("Cache-Control", "no-store");
      // "No overlay" is a 200 with a null body, not a 404. Next's fetch cache
      // only ever stores a 200, so a 404 can't replace a cached overlay: once
      // the document had existed, deleting it would leave every guest route
      // serving its last contents indefinitely.
      if (!snap.exists) {
        res.status(200).json(null);
        return;
      }

      const data = snap.data() ?? {};
      res.status(200).json({
        events: data.events,
        schedule: data.schedule,
        emergencyContacts: data.emergencyContacts,
        songRequestsOverride: data.songRequestsOverride,
        songQueueOffEventIds: data.songQueueOffEventIds,
        hiddenEventIds: data.hiddenEventIds,
        mealsHidden: data.mealsHidden,
        stream: data.stream,
        chatOpen: data.chatOpen,
        galleryOpen: data.galleryOpen,
        photoUploadsCloseAt: data.photoUploadsCloseAt,
        photographerGalleryUrl: data.photographerGalleryUrl,
        faceSearchEnabled: data.faceSearchEnabled,
        downloadsEnabled: data.downloadsEnabled,
        originalDownloads: data.originalDownloads,
        galleryKeepUntil: data.galleryKeepUntil,
        chatAnonymousOff: data.chatAnonymousOff,
        pollWalkInsAtJoinOff: data.pollWalkInsAtJoinOff,
        venueRsvpCheckOff: data.venueRsvpCheckOff,
        djGuestFeatures: data.djGuestFeatures,
        updatedAt: data.updatedAt,
        updatedBy: data.updatedBy,
      });
    } catch (error) {
      logger.error("config/live read failed", error);
      res.status(500).json({ error: "unavailable" });
    }
  }
);

function assertSignedInStaff(rank: number): void {
  if (rank < RANK.coordinator) {
    throw new HttpsError(
      "permission-denied",
      "You need a staff account to change this."
    );
  }
}

function assertPlainObject(value: unknown, field: string): void {
  assert(
    typeof value === "object" && value !== null && !Array.isArray(value),
    `${field} must be an object`
  );
}

/* -------------------------------------------------------------------------
 * The single wedding gallery — docs/Single_Gallery_Plan.md.
 *
 * One gallery for the whole weekend instead of per-event albums. Guests upload
 * originals to `gallery/{ownerUid}/{photoId}`; `processGalleryPhoto` reads the
 * capture time, makes the display and thumbnail copies and writes
 * `galleryPhotos/{photoId}`. Which event a photo belongs to is never stored —
 * the client derives it from `capturedAt` and the live event times
 * (src/lib/gallery/sections.ts), so a moved ceremony takes its photos with it,
 * unless staff named one on approval (`eventOverride`).
 *
 * A clear camera time can show a photo automatically. Staff can place
 * waiting photos and hide shown ones.
 * ---------------------------------------------------------------------- */

/**
 * A Storage trigger must run in a region compatible with the bucket's own
 * location, which is not necessarily asia-south1 like the callables. CHECK the
 * production bucket's location before deploying; the emulator doesn't care.
 */
const GALLERY_TRIGGER_REGION = REGION;

/**
 * Uploads after this are refused, unless `config/live.photoUploadsCloseAt`
 * says otherwise. Mirrors `photos.uploadsCloseAt` in
 * src/content/wedding.config.ts — Functions can't import it, so change both.
 */
const DEFAULT_PHOTO_UPLOADS_CLOSE_AT = "2027-01-15T23:59:59+05:30";

// Per-uploader count and file sizes are editable: see readPhotoLimits
// (config/photoLimits). The guest size can't exceed storage.rules' 25 MB.

const GALLERY_ORIGINAL = /^gallery\/([^/]+)\/([A-Za-z0-9_-]{8,64})$/;

/** Sharp on a phone, a 1080p projector, and a TV across a room. */
const GALLERY_DISPLAY_EDGE = 2048;
const GALLERY_THUMB_EDGE = 480;

/**
 * Runs once per uploaded original. Writes `galleryPhotos/{photoId}`, which is
 * what every screen reads; nothing lists the bucket.
 *
 * Order matters: the cheap refusals (closed, too large, over the per-uploader
 * cap) run before the 25 MB download. A refused upload has its original
 * deleted and its doc marked `rejected`, so the guest's "My uploads" can say
 * why rather than spin forever.
 *
 * Re-delivery is safe: a doc that has left `processing` is never redone. The
 * storage rules allow `create` only, so a photoId can't be overwritten with
 * new bytes; a client retry uses a fresh photoId and, if the first attempt had
 * in fact landed, the sha256 check below catches the second copy.
 */
export const processGalleryPhoto = onObjectFinalized(
  {
    region: GALLERY_TRIGGER_REGION,
    memory: "2GiB",
    cpu: 1,
    // A 48 MP decode is a few hundred MB; four at once stays well inside 2 GiB.
    concurrency: 4,
    maxInstances: 10,
    timeoutSeconds: 120,
  },
  async (event) => {
    const object = event.data;
    const name = object.name ?? "";
    const match = GALLERY_ORIGINAL.exec(name);
    if (!match) return;
    const [, ownerUid, photoId] = match;
    // An official photographer's original, published by the relay after a
    // human approved its preview (cameraRelay.ts). Null for every guest.
    const official = await officialUploadFor(ownerUid, photoId);
    const credit = await creditFor(ownerUid, official);

    const bucket = getStorage().bucket(object.bucket);
    const file = bucket.file(name);
    const ref = db.collection("galleryPhotos").doc(photoId);

    const existing = await ref.get();
    if (existing.exists) {
      if (existing.get("ownerUid") !== ownerUid) {
        // The photoId is the doc id, so two uploaders can't share one. The
        // first keeps it; the newcomer's bytes are refused.
        logger.warn("gallery photoId collision", { photoId, ownerUid });
        await file.delete().catch(() => {});
        return;
      }
      if (existing.get("status") !== "processing") return;
    }

    const uploadedAt = Timestamp.fromDate(
      object.timeCreated ? new Date(object.timeCreated) : new Date()
    );
    const base = {
      ownerUid,
      originalPath: name,
      contentType: object.contentType ?? null,
      bytes: Number(object.size) || null,
      uploadedAt,
      sourceGeneration: String(object.generation ?? ""),
      source: official ? "official" : "guest",
      ...(official ? { photographer: official.photographer } : {}),
      ...(credit ? { credit } : {}),
    };

    const reject = async (reason: "closed" | "limit" | "too-large") => {
      await file.delete().catch(() => {});
      await ref.set({
        ...base,
        status: "rejected",
        rejectedReason: reason,
        visible: false,
        slideshow: false,
        processedAt: FieldValue.serverTimestamp(),
      });
      logger.info("gallery upload refused", { photoId, ownerUid, reason });
    };

    const live = (await db.collection("config").doc("live").get()).data() ?? {};
    const closeAt = Date.parse(
      typeof live.photoUploadsCloseAt === "string"
        ? live.photoUploadsCloseAt
        : DEFAULT_PHOTO_UPLOADS_CLOSE_AT
    );
    // The close date and per-uploader cap are for open guest uploads; an
    // official shot was approved by a person and may arrive days later.
    if (!official && Number.isFinite(closeAt) && Date.now() > closeAt) return reject("closed");
    const limits = await readPhotoLimits();
    const maxBytes = (official ? limits.maxOfficialMb : limits.maxOriginalMb) * 1024 * 1024;
    if (Number(object.size) > maxBytes) return reject("too-large");

    if (!official) {
      const prior = await db
        .collection("galleryPhotos")
        .where("ownerUid", "==", ownerUid)
        .count()
        .get();
      // `existing` (a crashed earlier run) is already counted in `prior`.
      const others = prior.data().count - (existing.exists ? 1 : 0);
      if (others >= limits.maxPerUploader) return reject("limit");
    }

    await ref.set({ ...base, status: "processing", visible: false, slideshow: false });

    const [buffer] = await file.download();

    // reviveValues: false keeps "YYYY:MM:DD HH:MM:SS" as written; see
    // galleryExif.ts for why a revived Date would be wrong here.
    const tags = await parseExif(buffer, {
      pick: [...CAPTURE_TAGS],
      reviveValues: false,
      translateValues: false,
    }).catch(() => null);
    const capture = captureFromExif(tags);

    const sha256 = createHash("sha256").update(buffer).digest("hex");
    const twins = await db
      .collection("galleryPhotos")
      .where("sha256", "==", sha256)
      .limit(5)
      .get();
    const twin = twins.docs.find(
      (doc) => doc.id !== photoId && doc.get("status") !== "rejected"
    );

    let derived: {
      displayPath: string;
      thumbPath: string;
      displayUrl: string;
      thumbUrl: string;
      width: number;
      height: number;
    } | null = null;
    try {
      // `rotate()` with no angle applies the EXIF orientation, so the copies
      // stand upright with no metadata left to say otherwise. Sharp writes no
      // metadata unless asked, so GPS and the rest stay in the original only.
      const display = await sharp(buffer, { failOn: "none" })
        .rotate()
        .resize({
          width: GALLERY_DISPLAY_EDGE,
          height: GALLERY_DISPLAY_EDGE,
          fit: "inside",
          withoutEnlargement: true,
        })
        .jpeg({ quality: 85, mozjpeg: true })
        .toBuffer({ resolveWithObject: true });
      // From the display copy, not the original: one full decode per photo.
      const thumb = await sharp(display.data)
        .resize({
          width: GALLERY_THUMB_EDGE,
          height: GALLERY_THUMB_EDGE,
          fit: "inside",
          withoutEnlargement: true,
        })
        .jpeg({ quality: 75, mozjpeg: true })
        .toBuffer();

      const displayPath = `gallery-derived/${photoId}/display.jpg`;
      const thumbPath = `gallery-derived/${photoId}/thumb.jpg`;
      const [displayUrl, thumbUrl] = await Promise.all([
        saveDerivedCopy(bucket, displayPath, display.data),
        saveDerivedCopy(bucket, thumbPath, thumb),
      ]);
      derived = {
        displayPath,
        thumbPath,
        displayUrl,
        thumbUrl,
        width: display.info.width,
        height: display.info.height,
      };
    } catch (error) {
      // Most likely HEIC, which the sharp build on Cloud Functions can't
      // decode. The original is kept for the couple, and the capture time
      // above was still read (exifr handles HEIC).
      logger.warn("gallery preview failed", {
        photoId,
        contentType: object.contentType,
        error: String(error),
      });
    }

    // Match all windows first so a hidden event still counts in an overlap.
    const matchId =
      !official?.retracted && derived && !twin
        ? eventAt(capture.capturedAt, liveWindows(live, EVENT_START_TIMES))
        : null;
    const autoEvent = effectiveHiddenIds(live.hiddenEventIds).includes(matchId) ? null : matchId;

    await ref.set({
      ...base,
      status: derived ? "ready" : "failed",
      capturedAt: capture.capturedAt ? Timestamp.fromDate(capture.capturedAt) : null,
      capturedAtOffset: capture.offsetSource,
      camera: capture.camera,
      sha256,
      duplicateOf: twin?.id ?? null,
      visible: autoEvent !== null,
      ...(autoEvent !== null
        ? { moderatedAt: FieldValue.serverTimestamp(), moderatedBy: official ? "review" : "auto" }
        : {}),
      eventOverride: null,
      slideshow: false,
      displayPath: derived?.displayPath ?? null,
      thumbPath: derived?.thumbPath ?? null,
      displayUrl: derived?.displayUrl ?? null,
      thumbUrl: derived?.thumbUrl ?? null,
      width: derived?.width ?? null,
      height: derived?.height ?? null,
      processedAt: FieldValue.serverTimestamp(),
    });
  }
);

const GALLERY_ACTIONS = ["approve", "hide", "star", "unstar", "delete"] as const;
type GalleryAction = (typeof GALLERY_ACTIONS)[number];

/**
 * The photographer lane can hide shown photos. All other changes need
 * manageGallery (couple and up).
 */
export const moderateGalleryPhoto = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const role = request.auth?.token.role;
    const rank = rankOf(role);
    const canHide = isPhotographer(role) || rank >= RANK.coordinator;
    if (rank < RANK.couple && !(canHide && request.data?.action === "hide")) {
      throw new HttpsError(
        "permission-denied",
        "Only the couple can change the gallery."
      );
    }

    const { photoId, action, eventId } = (request.data ?? {}) as {
      photoId?: unknown;
      action?: unknown;
      eventId?: unknown;
    };
    assert(
      typeof photoId === "string" && GALLERY_PHOTO_ID.test(photoId),
      "photoId is not valid"
    );
    assert(
      eventId === undefined ||
        eventId === null ||
        (typeof eventId === "string" &&
          (EVENT_IDS as readonly string[]).includes(eventId)),
      "eventId is not a recognised event"
    );
    assert(
      typeof action === "string" &&
        (GALLERY_ACTIONS as readonly string[]).includes(action),
      "action is not valid"
    );

    const ref = db.collection("galleryPhotos").doc(photoId as string);
    const snap = await ref.get();
    if (!snap.exists) {
      throw new HttpsError("not-found", "That photo no longer exists.");
    }
    const photo = snap.data() ?? {};
    const bucket = getStorage().bucket();
    const audit = {
      moderatedAt: FieldValue.serverTimestamp(),
      moderatedBy: request.auth?.uid ?? null,
    };

    switch (action as GalleryAction) {
      case "hide": {
        if (rank < RANK.couple && photo.visible !== true) {
          throw new HttpsError("failed-precondition", "This photo is not shown.");
        }
        const [displayUrl, thumbUrl] = await Promise.all([
          rotateDownloadToken(bucket, photo.displayPath),
          rotateDownloadToken(bucket, photo.thumbPath),
        ]);
        await ref.update({
          visible: false,
          slideshow: false,
          ...(displayUrl ? { displayUrl } : {}),
          ...(thumbUrl ? { thumbUrl } : {}),
          ...audit,
        });
        break;
      }
      case "approve": {
        // Guests see an approved photo only under an event, never under
        // Uncategorized. So approval needs one: the event staff name now,
        // one named earlier, or the one the camera's own time places it in.
        assert(photo.status === "ready", "Only a processed photo can be approved.");
        assert(
          !photo.duplicateOf,
          "That photo is marked as a duplicate. Hide it, or clear the duplicate mark first."
        );
        const live = (await db.collection("config").doc("live").get()).data() ?? {};
        const captured =
          photo.capturedAt instanceof Timestamp ? photo.capturedAt.toDate() : null;
        const named =
          typeof eventId === "string"
            ? eventId
            : typeof photo.eventOverride === "string"
              ? photo.eventOverride
              : null;
        const placed = named ?? eventAt(captured, liveWindows(live, EVENT_START_TIMES));
        assert(
          placed !== null,
          "Pick the event this photo is from before approving it."
        );
        await ref.update({
          visible: true,
          ...(typeof eventId === "string" ? { eventOverride: eventId } : {}),
          ...audit,
        });
        break;
      }
      case "star":
        assert(
          photo.status === "ready" && photo.visible === true,
          "Show the photo before adding it to the slideshow."
        );
        await ref.update({ slideshow: true, ...audit });
        break;
      case "unstar":
        await ref.update({ slideshow: false, ...audit });
        break;
      case "delete":
        await Promise.all(
          [photo.originalPath, photo.displayPath, photo.thumbPath]
            .filter((path): path is string => typeof path === "string" && path !== "")
            .map((path) => bucket.file(path).delete().catch(() => {}))
        );
        await ref.delete();
        break;
    }

    logger.info("gallery photo moderated", {
      uid: request.auth?.uid,
      photoId,
      action,
    });
    return { ok: true, photoId, action };
  }
);

/**
 * A link to one untouched original — full resolution, EXIF and all, which is
 * why it is never stored where guests can read it. Couple and admin by rank; a
 * coordinator only with a live `staffPhotoAccess` grant.
 */
export const getGalleryOriginal = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const rank = rankOf(request.auth?.token.role);
    if (rank < RANK.coordinator) {
      throw new HttpsError(
        "permission-denied",
        "You need a staff account to view photos."
      );
    }
    if (rank < RANK.couple && !(await hasPhotoAccess(rosterIdentity(request.auth)))) {
      throw new HttpsError(
        "permission-denied",
        "You don't have access to guests' photos."
      );
    }

    const { photoId } = (request.data ?? {}) as { photoId?: unknown };
    assert(
      typeof photoId === "string" && GALLERY_PHOTO_ID.test(photoId),
      "photoId is not valid"
    );
    const snap = await db.collection("galleryPhotos").doc(photoId as string).get();
    const path = snap.get("originalPath");
    if (!snap.exists || typeof path !== "string" || snap.get("status") === "rejected") {
      throw new HttpsError("not-found", "That photo no longer exists.");
    }

    const bucket = getStorage().bucket();
    const file = bucket.file(path);
    const [metadata] = await file.getMetadata().catch(() => [null]);
    if (!metadata) {
      throw new HttpsError("not-found", "That photo no longer exists.");
    }
    let token = metadata.metadata?.firebaseStorageDownloadTokens
      ?.toString()
      .split(",")[0];
    if (!token) {
      token = randomUUID();
      await file.setMetadata({ metadata: { firebaseStorageDownloadTokens: token } });
    }
    return { url: storageTokenUrl(bucket.name, path, token) };
  }
);
export * from "./faceSearch";
export * from "./galleryRetention";

export * from "./galleryExtras";

export * from "./cameraRelay";
export * from "./relayKeys";
export * from "./photographerInvites";

export * from "./galleryCredits";

export * from "./notifications";
