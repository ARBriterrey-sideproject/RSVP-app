/**
 * Staff roles — the couple and whoever they let behind the dashboard.
 *
 * Entirely separate from guests. A guest's identity is a phone number with no
 * claim on it at all; staff sign in with an email account carrying a `role`
 * custom claim. Nothing here ever applies to a guest.
 *
 * Bride and groom share one role on purpose. There is no capability one should
 * have and the other shouldn't, so splitting them would mean two identical rows
 * that can silently drift apart. They get separate *accounts* — that's what
 * gives an audit trail — but the same role.
 *
 * ── STAFF RANKS ── the same table lives in FOUR places that change together:
 * this file, RANK/STAFF_ROLES in functions/src/index.ts, and roleRank() in
 * firestore.rules and storage.rules (rules can't import TypeScript).
 *
 *   coordinator  2   ┐
 *   couple       3   ├ the ladder: each rank holds everything below it
 *   admin        4   ┘
 *
 *   dj               a lane, not a rung: the song queue and the DJ display,
 *                    nothing about guests. It ranks 0 on the ladder; a
 *                    capability it holds is written `lane("dj")`, which reads
 *                    "dj, or coordinator and up".
 *
 * The DJ may also be a guest (a friend from the list helping out), so whether
 * a DJ account keeps guest features — RSVP, chat, polls, song requests — is a
 * couple/admin toggle (`djGuestFeatures` in config/live), not part of the role.
 *
 * Code compares symbolic ranks (RANK.couple), never numbers.
 */

export const STAFF_ROLES = ["dj", "coordinator", "couple", "admin"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

/**
 * The ladder nests rather than overlaps: everything a coordinator may do, the
 * couple may do. That keeps most checks to a single `>=` comparison instead of
 * a matrix, and it matches the real hierarchy — nobody hires a coordinator who
 * is trusted with things the bride isn't.
 *
 * Lane roles sit beside the ladder rather than at its foot, so a lane role
 * gets exactly its lane and never inherits anything added at "the lowest rank"
 * later on.
 */
const RANK = {
  coordinator: 2,
  couple: 3,
  admin: 4,
} as const;

type LaneRole = Exclude<StaffRole, keyof typeof RANK>;

function rankOf(role: StaffRole | null): number {
  return role !== null && role in RANK ? RANK[role as keyof typeof RANK] : 0;
}

/** A lane capability: that lane role, or coordinator and up. */
function lane(role: LaneRole) {
  return { lane: role, orRank: RANK.coordinator } as const;
}

type Requirement = number | ReturnType<typeof lane>;

/**
 * Capabilities, each pinned to the lowest rank that holds it. Components ask
 * `can(role, "managePrivateEvents")` rather than comparing roles themselves, so
 * moving a capability between roles is a one-line edit here.
 */
const CAPABILITIES = {
  /** The response list and the headcount/dietary aggregates. */
  viewResponses: RANK.coordinator,
  /** Phone numbers, arrival times, pickup requests — needed to arrange cars. */
  viewContactDetails: RANK.coordinator,
  /** The three tier links, for pasting into WhatsApp. */
  copyInviteLinks: RANK.coordinator,
  editEmergencyContacts: RANK.coordinator,

  /**
   * Deliberately above coordinator: `memories/` is a private one-way inbox to
   * the couple, not a staff feed.
   */
  viewMemories: RANK.couple,
  /**
   * Creating a private event and naming who may see it. The couple's invitation
   * to extend, not logistics — a coordinator arranging cars has no business
   * knowing a gathering exists, let alone adding themselves to it.
   */
  managePrivateEvents: RANK.couple,
  flagResponse: RANK.couple,
  editSchedule: RANK.couple,
  /**
   * Access to the invite is open by design, so junk replies are expected. The
   * couple clearing one at 11pm shouldn't depend on reaching a developer.
   * Coordinators are excluded because there is no undo and the guest is never
   * told — a mistaken delete just loses a real family's reply.
   */
  deleteResponse: RANK.couple,

  /**
   * The Staff access panel. The couple decide requests for the roles below
   * them (coordinator, dj) so a helper on the day doesn't wait on the admin;
   * couple and admin access stay with an admin, so a phished couple account
   * still can't mint more admins. `grantableRoles` holds that line in the UI
   * and decideStaffAccess holds it on the server.
   */
  manageStaff: RANK.couple,

  /** Flag/delete group chat messages, and read+answer concierge threads. */
  moderateChat: RANK.coordinator,
  /** The song-request queue, guests' notes and the DJ display. */
  viewSongRequests: lane("dj"),
  /** Past the 30-minute cutoff, for every event. The couple's call, like the playlist. */
  overrideSongDeadline: RANK.couple,
  /**
   * DJ controls: mark a song playing / played / removed, or put it back.
   * The DJ's whole job, so it is the DJ's lane (coordinator and up hold it
   * too). Mirrors the check in `setSongStatus`.
   */
  runSongQueue: lane("dj"),
  /**
   * Switch an event's song queue on or off for guests, and whether a DJ
   * account keeps guest features. Couple rank. Mirrors the
   * `songQueueOffEventIds` / `djGuestFeatures` checks in `updateWeddingLive`.
   */
  toggleSongQueue: RANK.couple,
  /** Poll authoring writes `polls/` directly — the couple's call, like the guest list itself. */
  managePolls: RANK.couple,
  /** Per-event shared/private toggle and browsing/deleting uploaded photos. */
  manageAlbums: RANK.admin,
} as const satisfies Record<string, Requirement>;

export type Capability = keyof typeof CAPABILITIES;

/** `null` means signed in but unrostered — no capabilities at all. */
export function can(role: StaffRole | null, capability: Capability): boolean {
  if (role === null) return false;
  const need: Requirement = CAPABILITIES[capability];
  if (typeof need === "number") return rankOf(role) >= need;
  return role === need.lane || rankOf(role) >= need.orRank;
}

/**
 * The roles a staff member may hand out from the Staff access panel: anything
 * strictly below their own ladder rank (lane roles count as 0), and everything
 * for an admin. Mirrors decideStaffAccess, which also refuses to change a row
 * already approved at or above the caller.
 */
export function grantableRoles(role: StaffRole | null): StaffRole[] {
  const own = rankOf(role);
  if (own >= RANK.admin) return [...STAFF_ROLES];
  return STAFF_ROLES.filter((r) => rankOf(r) < own);
}

export function isStaffRole(value: unknown): value is StaffRole {
  return (
    typeof value === "string" && (STAFF_ROLES as readonly string[]).includes(value)
  );
}

/** How a role is named to the person holding it. */
export const ROLE_COPY: Record<StaffRole, { label: string; description: string }> =
  {
    admin: {
      label: "Administrator",
      description: "Full access, including staff accounts.",
    },
    couple: {
      label: "The couple",
      description: "Everything about your wedding and your guests.",
    },
    coordinator: {
      label: "Coordinator",
      description: "Guest numbers, travel and logistics.",
    },
    dj: {
      label: "DJ",
      description: "The song queue and the DJ display. Nothing about guests.",
    },
  };
