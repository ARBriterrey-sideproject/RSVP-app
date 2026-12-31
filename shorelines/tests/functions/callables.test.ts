import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  adminAuth,
  adminDb,
  callFunction,
  decodeJwtPayload,
  deleteExistingUser,
  forgedToken,
  freshUid,
} from "./env";

/**
 * Hostile-case coverage for functions/src/index.ts. Every case here is a
 * client the real app never ships — a forged role, a claimed tier, a private
 * event nobody named them for — because the rules deny these writes outright
 * and the callable is the only thing left standing between "the UI would never
 * send this" and "so nothing checks for it".
 *
 * Private events have no equivalent of the tier-stripping cases below, and
 * that absence is the design: they never travel in an RSVP payload at all, so
 * there is nothing for a lying client to claim. The reveal happens on the
 * server, in getMyPrivateEvents, off the caller's own document.
 */

async function cleanupUid(uid: string) {
  await adminDb().collection("rsvps").doc(uid).delete().catch(() => {});
}

async function cleanupPrivateEvents() {
  const docs = await adminDb().collection("privateEvents").get();
  await Promise.all(docs.docs.map((doc) => doc.ref.delete().catch(() => {})));
}

const createdAuthUids: string[] = [];
afterEach(async () => {
  while (createdAuthUids.length) {
    const uid = createdAuthUids.pop()!;
    await adminAuth()
      .deleteUser(uid)
      .catch(() => {});
  }
});

describe("submitRsvp", () => {
  it("refuses an unauthenticated caller", async () => {
    const res = await callFunction("submitRsvp", { tier: "full", party: [], perEventAttendance: {} });
    expect(res.status).toBe(401);
    expect(res.error?.status).toBe("UNAUTHENTICATED");
  });

  it("creates a document from a first submission and stores exactly the claimed tier", async () => {
    const uid = freshUid("guest");
    const res = await callFunction(
      "submitRsvp",
      {
        tier: "reception_only",
        party: [{ name: "Asha", ageGroup: "adult", dietary: "vegetarian" }],
        perEventAttendance: { reception: true },
      },
      forgedToken(uid)
    );
    expect(res.status).toBe(200);
    expect((res.result as { tier: string }).tier).toBe("reception_only");
    expect((res.result as { created: boolean }).created).toBe(true);

    const doc = await adminDb().collection("rsvps").doc(uid).get();
    expect(doc.get("tier")).toBe("reception_only");
    await cleanupUid(uid);
  });

  it("ignores a client trying to change tier on a returning submission", async () => {
    const uid = freshUid("guest");
    await callFunction(
      "submitRsvp",
      {
        tier: "reception_only",
        party: [{ name: "Asha", ageGroup: "adult", dietary: "vegetarian" }],
        perEventAttendance: { reception: true },
      },
      forgedToken(uid)
    );

    const res = await callFunction(
      "submitRsvp",
      {
        tier: "full",
        party: [{ name: "Asha", ageGroup: "adult", dietary: "vegetarian" }],
        perEventAttendance: { reception: true, wedding: true },
      },
      forgedToken(uid)
    );
    expect(res.status).toBe(200);
    expect((res.result as { tier: string }).tier).toBe("reception_only");

    const doc = await adminDb().collection("rsvps").doc(uid).get();
    expect(doc.get("tier")).toBe("reception_only");
    await cleanupUid(uid);
  });

  it("rejects a party over the soft cap", async () => {
    const uid = freshUid("guest");
    const party = Array.from({ length: 16 }, (_, i) => ({
      name: `Guest ${i}`,
      ageGroup: "adult",
      dietary: "vegetarian",
    }));
    const res = await callFunction(
      "submitRsvp",
      { tier: "full", party, perEventAttendance: { wedding: true } },
      forgedToken(uid)
    );
    expect(res.status).toBe(400);
    expect(res.error?.status).toBe("INVALID_ARGUMENT");
  });

  it("rejects a dietary id the client invented", async () => {
    const uid = freshUid("guest");
    const res = await callFunction(
      "submitRsvp",
      {
        tier: "full",
        party: [{ name: "Asha", ageGroup: "adult", dietary: "jain" }],
        perEventAttendance: { wedding: true },
      },
      forgedToken(uid)
    );
    expect(res.status).toBe(400);
    expect(res.error?.status).toBe("INVALID_ARGUMENT");
  });

  it("rejects a tier the client invented", async () => {
    const uid = freshUid("guest");
    const res = await callFunction(
      "submitRsvp",
      {
        tier: "vip_backstage",
        party: [{ name: "Asha", ageGroup: "adult", dietary: "vegetarian" }],
        perEventAttendance: {},
      },
      forgedToken(uid)
    );
    expect(res.status).toBe(400);
  });

  it("mirrors only names/ageGroup/partySize/attendance into invites/{shareCode} — never phone, travel or notes", async () => {
    const uid = freshUid("guest");
    const res = await callFunction(
      "submitRsvp",
      {
        tier: "full",
        party: [{ name: "Asha", ageGroup: "adult", dietary: "vegetarian" }],
        perEventAttendance: { wedding: true },
        phone: "+919876500000",
        notes: "vegetarian, allergic to peanuts",
        travel: { mode: "airplane", serviceNumber: "6E123", wantsPickup: true },
      },
      forgedToken(uid)
    );
    const { shareCode } = res.result as { shareCode: string };
    const invite = await adminDb().collection("invites").doc(shareCode).get();
    const data = invite.data()!;
    expect(data.party).toEqual([{ name: "Asha", ageGroup: "adult" }]);
    // The family page needs the tier to render inside the guest tab bar.
    expect(data.tier).toBe("full");
    // The whole mirror, by key — a new field here is world-readable via the QR.
    expect(Object.keys(data).sort()).toEqual(
      ["ownerUid", "party", "partySize", "perEventAttendance", "tier", "updatedAt"].sort()
    );
    expect(data).not.toHaveProperty("verifiedPhone");
    expect(data).not.toHaveProperty("recoveryCode");
    expect(data).not.toHaveProperty("submittedByPhone");
    expect(data).not.toHaveProperty("notes");
    expect(data).not.toHaveProperty("travel");

    await cleanupUid(uid);
    await adminDb().collection("invites").doc(shareCode).delete().catch(() => {});
  });
});

describe("submitRsvp wantsUpdates", () => {
  const party = [{ name: "Asha", ageGroup: "adult", dietary: "vegetarian" }];

  async function submitAndRead(
    attendance: Record<string, boolean>,
    extra: Record<string, unknown>
  ) {
    const uid = freshUid("guest");
    const res = await callFunction(
      "submitRsvp",
      { tier: "full", party, perEventAttendance: attendance, ...extra },
      forgedToken(uid)
    );
    const { shareCode } = res.result as { shareCode: string };
    const rsvp = (await adminDb().collection("rsvps").doc(uid).get()).data()!;
    const invite = (await adminDb().collection("invites").doc(shareCode).get()).data()!;
    await cleanupUid(uid);
    await adminDb().collection("invites").doc(shareCode).delete().catch(() => {});
    return { rsvp, invite };
  }

  it("stores true for a declined reply that asks for updates", async () => {
    const { rsvp } = await submitAndRead({ wedding: false }, { wantsUpdates: true });
    expect(rsvp.wantsUpdates).toBe(true);
  });

  it("stores false for an attending reply even if the client claims true", async () => {
    const { rsvp } = await submitAndRead({ wedding: true }, { wantsUpdates: true });
    expect(rsvp.wantsUpdates).toBe(false);
  });

  it("defaults to false when omitted", async () => {
    const { rsvp } = await submitAndRead({ wedding: false }, {});
    expect(rsvp.wantsUpdates).toBe(false);
  });

  it("never mirrors wantsUpdates into the public invite", async () => {
    const { invite } = await submitAndRead({ wedding: false }, { wantsUpdates: true });
    expect(invite).not.toHaveProperty("wantsUpdates");
  });
});

describe("recoverRsvp", () => {
  it("exchanges a valid recovery code for a custom token minted for the right uid", async () => {
    const uid = freshUid("guest");
    await callFunction(
      "submitRsvp",
      {
        tier: "full",
        party: [{ name: "Asha", ageGroup: "adult", dietary: "vegetarian" }],
        perEventAttendance: { wedding: true },
      },
      forgedToken(uid)
    );
    const doc = await adminDb().collection("rsvps").doc(uid).get();
    const recoveryCode = doc.get("recoveryCode") as string;

    const res = await callFunction<{ token: string }>("recoverRsvp", { code: recoveryCode });
    expect(res.status).toBe(200);
    const payload = decodeJwtPayload(res.result!.token);
    expect(payload.uid).toBe(uid);

    await cleanupUid(uid);
  });

  it("refuses an unknown recovery code", async () => {
    const res = await callFunction("recoverRsvp", { code: "not-a-real-code-00000000" });
    expect(res.status).toBe(404);
    expect(res.error?.status).toBe("NOT_FOUND");
  });
});

/**
 * Private events. The security question these answer is not "can a guest write
 * one" — the rules already deny every client write — but "can a guest who was
 * never named for one still get it back". Everything hangs off
 * `invitedPrivateEventIds` on the *caller's own* RSVP document, so the tests
 * that matter are the ones where a caller asks for something that isn't listed
 * there.
 */
const COUPLE = () => forgedToken(freshUid("staff"), { role: "couple" });
const COORDINATOR = () => forgedToken(freshUid("staff"), { role: "coordinator" });

/** A valid payload; individual tests override the field they're probing. */
function eventPayload(overrides: Record<string, unknown> = {}) {
  return {
    name: "Late dinner on the terrace",
    startsAt: "2026-12-29T22:00:00+05:30",
    endsAt: "2026-12-29T23:30:00+05:30",
    venue: "The old lighthouse",
    ...overrides,
  };
}

async function createEvent(overrides: Record<string, unknown> = {}): Promise<string> {
  const res = await callFunction<{ id: string }>(
    "savePrivateEvent",
    eventPayload(overrides),
    COUPLE()
  );
  expect(res.status).toBe(200);
  return res.result!.id;
}

describe("savePrivateEvent", () => {
  afterEach(cleanupPrivateEvents);

  it("refuses a coordinator — a coordinator arranging cars has no business knowing it exists", async () => {
    const res = await callFunction("savePrivateEvent", eventPayload(), COORDINATOR());
    expect(res.status).toBe(403);
    expect(res.error?.status).toBe("PERMISSION_DENIED");
  });

  it("refuses an unauthenticated caller", async () => {
    const res = await callFunction("savePrivateEvent", eventPayload());
    expect(res.status).toBe(403);
  });

  it("creates one for the couple, and edits it in place when given its id", async () => {
    const id = await createEvent();

    const edit = await callFunction<{ id: string }>(
      "savePrivateEvent",
      eventPayload({ id, name: "Late dinner, moved indoors" }),
      COUPLE()
    );
    expect(edit.status).toBe(200);
    expect(edit.result?.id).toBe(id);

    const docs = await adminDb().collection("privateEvents").get();
    expect(docs.size).toBe(1);
    expect(docs.docs[0].get("name")).toBe("Late dinner, moved indoors");
  });

  it("rejects a window that ends before it starts", async () => {
    const res = await callFunction(
      "savePrivateEvent",
      eventPayload({
        startsAt: "2026-12-29T23:30:00+05:30",
        endsAt: "2026-12-29T22:00:00+05:30",
      }),
      COUPLE()
    );
    expect(res.status).toBe(400);
    expect(res.error?.status).toBe("INVALID_ARGUMENT");
    // Asserted on the message, not just the code: half the payload's fields are
    // validated with the same code, so a typo'd field name would otherwise give
    // a green test for entirely the wrong reason.
    expect(res.error?.message).toContain("end time");
  });

  it("refuses an edit naming an event that no longer exists", async () => {
    const res = await callFunction(
      "savePrivateEvent",
      eventPayload({ id: "never-existed" }),
      COUPLE()
    );
    expect(res.status).toBe(400);
    expect(res.error?.message).toContain("no longer exists");
  });

  it("enforces the 20-event cap on creation but still allows edits at the cap", async () => {
    // Seeded straight in rather than through 20 round trips — the cap check
    // counts documents, and how they got there isn't what's under test.
    const batch = adminDb().batch();
    for (let i = 0; i < 20; i += 1) {
      batch.set(adminDb().collection("privateEvents").doc(`seeded-${i}`), {
        name: `Seeded ${i}`,
        startsAt: "2026-12-29T22:00:00+05:30",
        endsAt: "2026-12-29T23:00:00+05:30",
      });
    }
    await batch.commit();

    const created = await callFunction("savePrivateEvent", eventPayload(), COUPLE());
    expect(created.status).toBe(400);
    expect(created.error?.message).toContain("at most 20");

    const edited = await callFunction(
      "savePrivateEvent",
      eventPayload({ id: "seeded-0", name: "Still editable" }),
      COUPLE()
    );
    expect(edited.status).toBe(200);
  });
});

describe("setPrivateEventInvite", () => {
  afterEach(cleanupPrivateEvents);

  it("refuses a coordinator", async () => {
    const id = await createEvent();
    const guestUid = freshUid("guest");
    await adminDb().collection("rsvps").doc(guestUid).set({ tier: "full" });

    const res = await callFunction(
      "setPrivateEventInvite",
      { eventId: id, ownerUid: guestUid, invited: true },
      COORDINATOR()
    );
    expect(res.status).toBe(403);

    await cleanupUid(guestUid);
  });

  it("names a guest and takes them off again", async () => {
    const id = await createEvent();
    const guestUid = freshUid("guest");
    await adminDb().collection("rsvps").doc(guestUid).set({ tier: "full" });

    const invite = await callFunction(
      "setPrivateEventInvite",
      { eventId: id, ownerUid: guestUid, invited: true },
      COUPLE()
    );
    expect(invite.status).toBe(200);
    let doc = await adminDb().collection("rsvps").doc(guestUid).get();
    expect(doc.get("invitedPrivateEventIds")).toEqual([id]);

    const revoke = await callFunction(
      "setPrivateEventInvite",
      { eventId: id, ownerUid: guestUid, invited: false },
      COUPLE()
    );
    expect(revoke.status).toBe(200);
    doc = await adminDb().collection("rsvps").doc(guestUid).get();
    expect(doc.get("invitedPrivateEventIds")).toEqual([]);

    await cleanupUid(guestUid);
  });

  it("refuses an event or a guest that doesn't exist", async () => {
    const id = await createEvent();
    const guestUid = freshUid("guest");
    await adminDb().collection("rsvps").doc(guestUid).set({ tier: "full" });

    const noEvent = await callFunction(
      "setPrivateEventInvite",
      { eventId: "never-existed", ownerUid: guestUid, invited: true },
      COUPLE()
    );
    expect(noEvent.status).toBe(400);
    expect(noEvent.error?.message).toContain("no longer exists");

    const noGuest = await callFunction(
      "setPrivateEventInvite",
      { eventId: id, ownerUid: freshUid("never-replied"), invited: true },
      COUPLE()
    );
    expect(noGuest.status).toBe(400);
    expect(noGuest.error?.message).toContain("not replied");

    await cleanupUid(guestUid);
  });
});

describe("deletePrivateEvent", () => {
  afterEach(cleanupPrivateEvents);

  it("refuses a coordinator", async () => {
    const id = await createEvent();
    const res = await callFunction("deletePrivateEvent", { id }, COORDINATOR());
    expect(res.status).toBe(403);
  });

  it("removes the event and strips the id off every guest who was named for it", async () => {
    const id = await createEvent();
    const uids = [freshUid("guest"), freshUid("guest")];
    for (const uid of uids) {
      await adminDb().collection("rsvps").doc(uid).set({ tier: "full" });
      await callFunction(
        "setPrivateEventInvite",
        { eventId: id, ownerUid: uid, invited: true },
        COUPLE()
      );
    }

    const res = await callFunction<{ revoked: number }>(
      "deletePrivateEvent",
      { id },
      COUPLE()
    );
    expect(res.status).toBe(200);
    expect(res.result?.revoked).toBe(2);

    expect((await adminDb().collection("privateEvents").doc(id).get()).exists).toBe(false);
    for (const uid of uids) {
      const doc = await adminDb().collection("rsvps").doc(uid).get();
      expect(doc.get("invitedPrivateEventIds")).toEqual([]);
      await cleanupUid(uid);
    }
  });
});

describe("getMyPrivateEvents", () => {
  afterEach(cleanupPrivateEvents);

  it("refuses an unauthenticated caller", async () => {
    const res = await callFunction("getMyPrivateEvents", {});
    expect(res.status).toBe(401);
    expect(res.error?.status).toBe("UNAUTHENTICATED");
  });

  it("returns only the events this caller was named for, never the others", async () => {
    const mine = await createEvent({ name: "Mine" });
    await createEvent({ name: "Not mine" });

    const uid = freshUid("guest");
    await adminDb().collection("rsvps").doc(uid).set({ tier: "full" });
    await callFunction(
      "setPrivateEventInvite",
      { eventId: mine, ownerUid: uid, invited: true },
      COUPLE()
    );

    const res = await callFunction<{ events: { id: string; name: string }[] }>(
      "getMyPrivateEvents",
      {},
      forgedToken(uid)
    );
    expect(res.status).toBe(200);
    expect(res.result?.events.map((e) => e.name)).toEqual(["Mine"]);

    await cleanupUid(uid);
  });

  it("gives a guest who was never named — and one who never replied — an empty list, not an error", async () => {
    await createEvent();

    const replied = freshUid("guest");
    await adminDb().collection("rsvps").doc(replied).set({ tier: "full" });
    const named = await callFunction<{ events: unknown[] }>(
      "getMyPrivateEvents",
      {},
      forgedToken(replied)
    );
    expect(named.status).toBe(200);
    expect(named.result?.events).toEqual([]);

    const stranger = await callFunction<{ events: unknown[] }>(
      "getMyPrivateEvents",
      {},
      forgedToken(freshUid("never-replied"))
    );
    expect(stranger.status).toBe(200);
    expect(stranger.result?.events).toEqual([]);

    await cleanupUid(replied);
  });

  it("ignores an id left on a guest document whose event has since been deleted", async () => {
    const uid = freshUid("guest");
    await adminDb()
      .collection("rsvps")
      .doc(uid)
      .set({ tier: "full", invitedPrivateEventIds: ["deleted-long-ago"] });

    const res = await callFunction<{ events: unknown[] }>(
      "getMyPrivateEvents",
      {},
      forgedToken(uid)
    );
    expect(res.status).toBe(200);
    expect(res.result?.events).toEqual([]);

    await cleanupUid(uid);
  });
});

describe("flagResponse / deleteResponse", () => {
  it("refuses a coordinator on both", async () => {
    const targetUid = freshUid("guest");
    await adminDb().collection("rsvps").doc(targetUid).set({ tier: "full" });
    const coordinatorToken = forgedToken(freshUid("staff"), { role: "coordinator" });

    const flag = await callFunction("flagResponse", { ownerUid: targetUid, flagged: true }, coordinatorToken);
    expect(flag.status).toBe(403);

    const del = await callFunction("deleteResponse", { ownerUid: targetUid }, coordinatorToken);
    expect(del.status).toBe(403);

    await cleanupUid(targetUid);
  });

  it("lets the couple flag a reply, and delete removes both the rsvp and its invite mirror", async () => {
    const uid = freshUid("guest");
    const submit = await callFunction(
      "submitRsvp",
      {
        tier: "full",
        party: [{ name: "Asha", ageGroup: "adult", dietary: "vegetarian" }],
        perEventAttendance: { wedding: true },
      },
      forgedToken(uid)
    );
    const { shareCode } = submit.result as { shareCode: string };
    const coupleToken = forgedToken(freshUid("staff"), { role: "couple" });

    const flag = await callFunction("flagResponse", { ownerUid: uid, flagged: true }, coupleToken);
    expect(flag.status).toBe(200);
    expect((await adminDb().collection("rsvps").doc(uid).get()).get("flagged")).toBe(true);

    const del = await callFunction("deleteResponse", { ownerUid: uid }, coupleToken);
    expect(del.status).toBe(200);
    expect((await adminDb().collection("rsvps").doc(uid).get()).exists).toBe(false);
    expect((await adminDb().collection("invites").doc(shareCode).get()).exists).toBe(false);
  });
});

describe("syncRole", () => {
  it("downgrades a forged admin claim to whatever the roster actually says for that email", async () => {
    // coordinator@example.com is listed as "coordinator" in functions/.env.local's
    // STAFF_ROSTER. setCustomUserClaims needs a real Auth-emulator uid, so this
    // seeds one rather than forging an unregistered uid (see env.ts's note).
    await deleteExistingUser({ email: "coordinator@example.com" });
    const user = await adminAuth().createUser({
      email: "coordinator@example.com",
      emailVerified: true,
      password: "not-used-goes-through-forged-token",
    });
    createdAuthUids.push(user.uid);

    const res = await callFunction<{ role: string | null; changed: boolean }>(
      "syncRole",
      {},
      forgedToken(user.uid, {
        email: "coordinator@example.com",
        email_verified: true,
        role: "admin", // the forged, self-granted claim
      })
    );
    expect(res.status).toBe(200);
    expect(res.result?.role).toBe("coordinator");
    expect(res.result?.changed).toBe(true);

    const record = await adminAuth().getUser(user.uid);
    expect(record.customClaims?.role).toBe("coordinator");
  });

  it("wipes a forged admin claim entirely for an address that isn't on the roster", async () => {
    await deleteExistingUser({ email: "not-on-any-roster@example.com" });
    const user = await adminAuth().createUser({
      email: "not-on-any-roster@example.com",
      emailVerified: true,
      password: "not-used-goes-through-forged-token",
    });
    createdAuthUids.push(user.uid);

    const res = await callFunction<{ role: string | null; changed: boolean }>(
      "syncRole",
      {},
      forgedToken(user.uid, {
        email: "not-on-any-roster@example.com",
        email_verified: true,
        role: "admin",
      })
    );
    expect(res.status).toBe(200);
    expect(res.result?.role).toBeNull();

    const record = await adminAuth().getUser(user.uid);
    expect(record.customClaims?.role ?? null).toBeNull();
  });

  it("refuses a rostered address that hasn't verified its email", async () => {
    await deleteExistingUser({ email: "coordinator@example.com" });
    const user = await adminAuth().createUser({
      email: "coordinator@example.com",
      emailVerified: false,
      password: "not-used-goes-through-forged-token",
    });
    createdAuthUids.push(user.uid);

    const res = await callFunction(
      "syncRole",
      {},
      forgedToken(user.uid, { email: "coordinator@example.com", email_verified: false })
    );
    expect(res.status).toBe(400);
    expect(res.error?.status).toBe("FAILED_PRECONDITION");

    const record = await adminAuth().getUser(user.uid);
    expect(record.customClaims?.role ?? null).toBeNull();
  });

  it("checks the phone roster before the email branch, and needs no email-verified equivalent", async () => {
    await deleteExistingUser({ phoneNumber: "+919876543210" });
    const user = await adminAuth().createUser({
      phoneNumber: "+919876543210", // listed as "admin" in STAFF_PHONE_ROSTER
    });
    createdAuthUids.push(user.uid);

    const res = await callFunction<{ role: string | null }>(
      "syncRole",
      {},
      forgedToken(user.uid, { phone_number: "+919876543210", role: "coordinator" })
    );
    expect(res.status).toBe(200);
    expect(res.result?.role).toBe("admin");
  });
});

describe("getStaffRoster", () => {
  it("refuses anyone below couple", async () => {
    for (const role of ["coordinator", "photographer", "dj"]) {
      const res = await callFunction("getStaffRoster", {}, forgedToken(freshUid("staff"), { role }));
      expect(res.status).toBe(403);
    }
  });

  it("lets the couple read it, since they decide requests below their rank", async () => {
    const res = await callFunction("getStaffRoster", {}, forgedToken(freshUid("staff"), { role: "couple" }));
    expect(res.status).toBe(200);
  });

  it("lets the couple read it", async () => {
    const res = await callFunction("getStaffRoster", {}, forgedToken(freshUid("staff"), { role: "couple" }));
    expect(res.status).toBe(200);
  });

  it("returns both rosters for an admin", async () => {
    const res = await callFunction<{ email: unknown[]; phone: unknown[] }>(
      "getStaffRoster",
      {},
      forgedToken(freshUid("staff"), { role: "admin" })
    );
    expect(res.status).toBe(200);
    expect(res.result?.email.length).toBeGreaterThan(0);
    expect(res.result?.phone.length).toBeGreaterThan(0);
  });
});

describe("requestStaffAccess / decideStaffAccess", () => {
  const REQUESTER = "wants-in@example.com";
  const IDENTITY = `email:${REQUESTER}`;

  async function cleanupAccess() {
    const docs = await adminDb().collection("staffAccess").get();
    await Promise.all(docs.docs.map((doc) => doc.ref.delete().catch(() => {})));
  }
  afterEach(cleanupAccess);

  async function seedRequester(emailVerified = true) {
    await deleteExistingUser({ email: REQUESTER });
    const user = await adminAuth().createUser({
      email: REQUESTER,
      emailVerified,
      password: "not-used-goes-through-forged-token",
    });
    createdAuthUids.push(user.uid);
    return user;
  }

  it("refuses to queue a request from an unverified address", async () => {
    const user = await seedRequester(false);
    const res = await callFunction(
      "requestStaffAccess",
      {},
      forgedToken(user.uid, { email: REQUESTER, email_verified: false })
    );
    expect(res.status).toBe(400);
    expect(res.error?.status).toBe("FAILED_PRECONDITION");

    const doc = await adminDb().collection("staffAccess").doc(IDENTITY).get();
    expect(doc.exists).toBe(false);
  });

  it("queues a pending request that grants nothing on its own", async () => {
    const user = await seedRequester();
    const res = await callFunction<{ status: string }>(
      "requestStaffAccess",
      {},
      forgedToken(user.uid, { email: REQUESTER, email_verified: true })
    );
    expect(res.status).toBe(200);
    expect(res.result?.status).toBe("pending");

    // The row exists, but syncRole still hands back no role — pending is not
    // a lesser role, it is the absence of one.
    const synced = await callFunction<{ role: string | null; access: string | null }>(
      "syncRole",
      {},
      forgedToken(user.uid, { email: REQUESTER, email_verified: true })
    );
    expect(synced.result?.role).toBeNull();
    expect(synced.result?.access).toBe("pending");
    expect((await adminAuth().getUser(user.uid)).customClaims?.role ?? null).toBeNull();
  });

  it("refuses a decision from anyone below couple", async () => {
    const user = await seedRequester();
    await callFunction("requestStaffAccess", {}, forgedToken(user.uid, { email: REQUESTER, email_verified: true }));

    for (const role of ["coordinator", "photographer", "dj"]) {
      const res = await callFunction(
        "decideStaffAccess",
        { identity: IDENTITY, role: "coordinator" },
        forgedToken(freshUid("staff"), { role })
      );
      expect(res.status).toBe(403);
    }

    const doc = await adminDb().collection("staffAccess").doc(IDENTITY).get();
    expect(doc.get("status")).toBe("pending");
  });

  it("lets the couple grant coordinator, photographer and DJ, but never couple or admin", async () => {
    const user = await seedRequester();
    await callFunction("requestStaffAccess", {}, forgedToken(user.uid, { email: REQUESTER, email_verified: true }));
    const couple = forgedToken(freshUid("couple"), { role: "couple", email: "bride@example.com" });

    for (const role of ["couple", "admin"]) {
      const res = await callFunction("decideStaffAccess", { identity: IDENTITY, role }, couple);
      expect(res.status).toBe(403);
    }
    expect((await adminDb().collection("staffAccess").doc(IDENTITY).get()).get("status")).toBe("pending");

    const ok = await callFunction("decideStaffAccess", { identity: IDENTITY, role: "coordinator" }, couple);
    expect(ok.status).toBe(200);
    expect((await adminAuth().getUser(user.uid)).customClaims?.role).toBe("coordinator");

    const photog = await callFunction(
      "decideStaffAccess",
      { identity: IDENTITY, role: "photographer", cameras: ["photog1"] },
      couple
    );
    expect(photog.status).toBe(200);
    expect((await adminAuth().getUser(user.uid)).customClaims?.role).toBe("photographer");

    const dj = await callFunction("decideStaffAccess", { identity: IDENTITY, role: "dj" }, couple);
    expect(dj.status).toBe(200);
    expect((await adminAuth().getUser(user.uid)).customClaims?.role).toBe("dj");
  });

  it("refuses the couple demoting or revoking a row approved at couple or admin", async () => {
    const user = await seedRequester();
    await callFunction("requestStaffAccess", {}, forgedToken(user.uid, { email: REQUESTER, email_verified: true }));
    const admin = forgedToken(freshUid("admin"), { role: "admin", email: "someone-else@example.com" });
    expect((await callFunction("decideStaffAccess", { identity: IDENTITY, role: "admin" }, admin)).status).toBe(200);

    const couple = forgedToken(freshUid("couple"), { role: "couple", email: "bride@example.com" });
    for (const role of [null, "coordinator"]) {
      const res = await callFunction("decideStaffAccess", { identity: IDENTITY, role }, couple);
      expect(res.status).toBe(403);
    }
    expect((await adminAuth().getUser(user.uid)).customClaims?.role).toBe("admin");
  });

  it("grants the approved role on the requester's next sync, and revokes it again", async () => {
    const user = await seedRequester();
    await callFunction("requestStaffAccess", {}, forgedToken(user.uid, { email: REQUESTER, email_verified: true }));

    const approve = await callFunction<{ applied: boolean }>(
      "decideStaffAccess",
      { identity: IDENTITY, role: "coordinator" },
      forgedToken(freshUid("admin"), { role: "admin", email: "someone-else@example.com" })
    );
    expect(approve.status).toBe(200);
    expect(approve.result?.applied).toBe(true);
    expect((await adminAuth().getUser(user.uid)).customClaims?.role).toBe("coordinator");

    const synced = await callFunction<{ role: string | null; access: string | null }>(
      "syncRole",
      {},
      forgedToken(user.uid, { email: REQUESTER, email_verified: true })
    );
    expect(synced.result?.role).toBe("coordinator");
    expect(synced.result?.access).toBe("approved");

    // Revoking is the same endpoint with a null role, and it must actually
    // strip the claim rather than leave a stale one in the token.
    const revoke = await callFunction(
      "decideStaffAccess",
      { identity: IDENTITY, role: null },
      forgedToken(freshUid("admin"), { role: "admin", email: "someone-else@example.com" })
    );
    expect(revoke.status).toBe(200);
    expect((await adminAuth().getUser(user.uid)).customClaims?.role ?? null).toBeNull();

    const after = await callFunction<{ role: string | null; access: string | null }>(
      "syncRole",
      {},
      forgedToken(user.uid, { email: REQUESTER, email_verified: true })
    );
    expect(after.result?.role).toBeNull();
    expect(after.result?.access).toBe("denied");
  });

  it("refuses to approve an identity the env roster already pins", async () => {
    // A row here would be written and then never read — syncRole returns on
    // the roster hit — so a refusal beats a decision that silently does nothing.
    const res = await callFunction(
      "decideStaffAccess",
      { identity: "email:coordinator@example.com", role: "admin" },
      forgedToken(freshUid("admin"), { role: "admin", email: "someone-else@example.com" })
    );
    expect(res.status).toBe(400);
    expect(res.error?.status).toBe("FAILED_PRECONDITION");
  });

  it("refuses an admin deciding their own access", async () => {
    const user = await seedRequester();
    await callFunction("requestStaffAccess", {}, forgedToken(user.uid, { email: REQUESTER, email_verified: true }));

    const res = await callFunction(
      "decideStaffAccess",
      { identity: IDENTITY, role: "admin" },
      forgedToken(user.uid, { role: "admin", email: REQUESTER, email_verified: true })
    );
    expect(res.status).toBe(400);
    expect(res.error?.status).toBe("FAILED_PRECONDITION");
  });

  it("rejects a malformed identity rather than creating a row for it", async () => {
    const res = await callFunction(
      "decideStaffAccess",
      { identity: "wants-in@example.com", role: "coordinator" },
      forgedToken(freshUid("admin"), { role: "admin", email: "someone-else@example.com" })
    );
    expect(res.status).toBe(400);
    expect(res.error?.status).toBe("INVALID_ARGUMENT");
  });

  it("refuses a role the roster vocabulary doesn't contain", async () => {
    const user = await seedRequester();
    await callFunction("requestStaffAccess", {}, forgedToken(user.uid, { email: REQUESTER, email_verified: true }));

    const res = await callFunction(
      "decideStaffAccess",
      { identity: IDENTITY, role: "superadmin" },
      forgedToken(freshUid("admin"), { role: "admin", email: "someone-else@example.com" })
    );
    expect(res.status).toBe(400);
    expect(res.error?.status).toBe("INVALID_ARGUMENT");
  });

  it("never lets the collection outrank the env roster", async () => {
    // Even if a row for a rostered address somehow exists — a bad migration,
    // a direct Admin SDK write — syncRole must still answer with the roster.
    await deleteExistingUser({ email: "coordinator@example.com" });
    const user = await adminAuth().createUser({
      email: "coordinator@example.com",
      emailVerified: true,
      password: "not-used-goes-through-forged-token",
    });
    createdAuthUids.push(user.uid);
    await adminDb().collection("staffAccess").doc("email:coordinator@example.com").set({
      kind: "email",
      value: "coordinator@example.com",
      status: "approved",
      role: "admin",
    });

    const res = await callFunction<{ role: string | null }>(
      "syncRole",
      {},
      forgedToken(user.uid, { email: "coordinator@example.com", email_verified: true })
    );
    expect(res.result?.role).toBe("coordinator");
  });
});

describe("updateWeddingLive", () => {
  afterEach(async () => {
    await adminDb().collection("config").doc("live").delete().catch(() => {});
  });

  it("refuses a signed-out or unrostered caller entirely", async () => {
    // assertSignedInStaff only distinguishes "below coordinator rank", so a
    // missing auth header and a signed-in-but-unrostered caller both come
    // back permission-denied — there's no separate unauthenticated branch here.
    const noAuth = await callFunction("updateWeddingLive", { emergencyContacts: [] });
    expect(noAuth.status).toBe(403);

    const noRole = await callFunction("updateWeddingLive", { emergencyContacts: [] }, forgedToken(freshUid("staff")));
    expect(noRole.status).toBe(403);
  });

  it("lets a coordinator edit emergency contacts but refuses the same coordinator changing times", async () => {
    const coordinatorToken = forgedToken(freshUid("staff"), { role: "coordinator" });

    const contacts = await callFunction(
      "updateWeddingLive",
      {
        emergencyContacts: [
          { id: "front-desk", name: "Hotel Front Desk", role: "Venue", phone: "+911234567890" },
        ],
      },
      coordinatorToken
    );
    expect(contacts.status).toBe(200);

    const times = await callFunction(
      "updateWeddingLive",
      { events: { wedding: { startsAt: "2026-12-29T11:28:00+05:30", endsAt: "2026-12-29T13:00:00+05:30" } } },
      coordinatorToken
    );
    expect(times.status).toBe(403);
  });

  it("lets the couple lift the song-request cutoff, and refuses a coordinator", async () => {
    const coordinator = await callFunction(
      "updateWeddingLive",
      { songRequestsOverride: true },
      forgedToken(freshUid("staff"), { role: "coordinator" })
    );
    expect(coordinator.status).toBe(403);

    const couple = await callFunction(
      "updateWeddingLive",
      { songRequestsOverride: true },
      forgedToken(freshUid("staff"), { role: "couple" })
    );
    expect(couple.status).toBe(200);
    const live = await adminDb().collection("config").doc("live").get();
    expect(live.get("songRequestsOverride")).toBe(true);
  });

  it("lets the couple change times but rejects an end before the start", async () => {
    const coupleToken = forgedToken(freshUid("staff"), { role: "couple" });

    const ok = await callFunction(
      "updateWeddingLive",
      { events: { wedding: { startsAt: "2026-12-29T11:28:00+05:30", endsAt: "2026-12-29T13:00:00+05:30" } } },
      coupleToken
    );
    expect(ok.status).toBe(200);

    const inverted = await callFunction(
      "updateWeddingLive",
      { events: { wedding: { startsAt: "2026-12-29T13:00:00+05:30", endsAt: "2026-12-29T11:28:00+05:30" } } },
      coupleToken
    );
    expect(inverted.status).toBe(400);
  });

  it("merges one event's override without disturbing another's (nested-map merge, not a dotted-key overwrite)", async () => {
    const coupleToken = forgedToken(freshUid("staff"), { role: "couple" });

    await callFunction(
      "updateWeddingLive",
      { events: { wedding: { startsAt: "2026-12-29T11:28:00+05:30", endsAt: "2026-12-29T13:00:00+05:30" } } },
      coupleToken
    );
    await callFunction(
      "updateWeddingLive",
      { events: { haldi: { startsAt: "2026-12-28T10:00:00+05:30", endsAt: "2026-12-28T12:00:00+05:30" } } },
      coupleToken
    );

    const doc = await adminDb().collection("config").doc("live").get();
    expect(doc.get("events.wedding.startsAt")).toBe("2026-12-29T11:28:00+05:30");
    expect(doc.get("events.haldi.startsAt")).toBe("2026-12-28T10:00:00+05:30");
  });
});

describe("updateWeddingLive mealsHidden", () => {
  const liveDoc = () => adminDb().collection("config").doc("live");

  afterEach(async () => {
    await liveDoc().delete().catch(() => {});
  });

  it("lets the couple hide and show the meals, and getWeddingLive returns it", async () => {
    const couple = forgedToken(freshUid("staff"), { role: "couple" });
    const hide = await callFunction("updateWeddingLive", { mealsHidden: true }, couple);
    expect(hide.status).toBe(200);
    expect((await liveDoc().get()).get("mealsHidden")).toBe(true);

    const res = await fetch(`http://127.0.0.1:5001/demo-shorelines/asia-south1/getWeddingLive`);
    expect((await res.json()).mealsHidden).toBe(true);

    const show = await callFunction("updateWeddingLive", { mealsHidden: false }, couple);
    expect(show.status).toBe(200);
    expect((await liveDoc().get()).get("mealsHidden")).toBe(false);
  });

  it("refuses a coordinator, a DJ and a guest, and a non-boolean", async () => {
    for (const claims of [{ role: "coordinator" }, { role: "dj" }, {}]) {
      const res = await callFunction(
        "updateWeddingLive",
        { mealsHidden: true },
        forgedToken(freshUid("staff"), claims)
      );
      expect(res.status).toBe(403);
    }
    const bad = await callFunction(
      "updateWeddingLive",
      { mealsHidden: "yes" },
      forgedToken(freshUid("staff"), { role: "couple" })
    );
    expect(bad.status).toBe(400);
    expect((await liveDoc().get()).exists).toBe(false);
  });
});

describe("updateWeddingLive stream/chatOpen", () => {
  const VIDEO_ID = "dQw4w9WgXcQ";
  const liveDoc = () => adminDb().collection("config").doc("live");

  afterEach(async () => {
    await liveDoc().delete().catch(() => {});
  });

  it("lets the couple set the stream, stamped with the wedding event", async () => {
    const res = await callFunction(
      "updateWeddingLive",
      { stream: { videoId: VIDEO_ID } },
      forgedToken(freshUid("staff"), { role: "couple" })
    );
    expect(res.status).toBe(200);
    const doc = await liveDoc().get();
    expect(doc.get("stream.videoId")).toBe(VIDEO_ID);
    expect(doc.get("stream.event")).toBe("wedding");
  });

  it("refuses a coordinator setting the stream", async () => {
    const res = await callFunction(
      "updateWeddingLive",
      { stream: { videoId: VIDEO_ID } },
      forgedToken(freshUid("staff"), { role: "coordinator" })
    );
    expect(res.status).toBe(403);
  });

  it("rejects a malformed video id", async () => {
    const token = forgedToken(freshUid("staff"), { role: "couple" });
    for (const videoId of ["short", "has space!!!"]) {
      const res = await callFunction("updateWeddingLive", { stream: { videoId } }, token);
      expect(res.status).toBe(400);
    }
  });

  it("takes a Facebook live, and each kind replaces the other", async () => {
    const token = forgedToken(freshUid("staff"), { role: "couple" });
    const facebookUrl = "https://www.facebook.com/facebook/videos/10153231379946729/";
    await callFunction("updateWeddingLive", { stream: { videoId: VIDEO_ID } }, token);

    const res = await callFunction(
      "updateWeddingLive",
      { stream: { facebookUrl: "https://m.facebook.com/facebook/videos/10153231379946729/?ref=x" } },
      token
    );
    expect(res.status).toBe(200);
    expect((await liveDoc().get()).get("stream")).toEqual({ facebookUrl, event: "wedding" });

    await callFunction("updateWeddingLive", { stream: { videoId: VIDEO_ID } }, token);
    expect((await liveDoc().get()).get("stream")).toEqual({ videoId: VIDEO_ID, event: "wedding" });
  });

  it("rejects a Facebook address that isn't a video", async () => {
    const token = forgedToken(freshUid("staff"), { role: "couple" });
    for (const facebookUrl of [
      "https://www.facebook.com/some.profile",
      "https://example.com/facebook/videos/10153231379946729/",
      42,
    ]) {
      const res = await callFunction("updateWeddingLive", { stream: { facebookUrl } }, token);
      expect(res.status).toBe(400);
    }
  });

  it("clears the stream with null, removing the field", async () => {
    const token = forgedToken(freshUid("staff"), { role: "couple" });
    await callFunction("updateWeddingLive", { stream: { videoId: VIDEO_ID } }, token);
    const res = await callFunction("updateWeddingLive", { stream: null }, token);
    expect(res.status).toBe(200);
    const doc = await liveDoc().get();
    expect(doc.exists).toBe(true);
    expect(doc.data()).not.toHaveProperty("stream");
  });

  it("lets the couple set chatOpen but refuses a coordinator", async () => {
    const ok = await callFunction(
      "updateWeddingLive",
      { chatOpen: false },
      forgedToken(freshUid("staff"), { role: "couple" })
    );
    expect(ok.status).toBe(200);
    expect((await liveDoc().get()).get("chatOpen")).toBe(false);

    const denied = await callFunction(
      "updateWeddingLive",
      { chatOpen: true },
      forgedToken(freshUid("staff"), { role: "coordinator" })
    );
    expect(denied.status).toBe(403);
  });

  it("rejects a non-boolean chatOpen", async () => {
    const res = await callFunction(
      "updateWeddingLive",
      { chatOpen: "no" },
      forgedToken(freshUid("staff"), { role: "couple" })
    );
    expect(res.status).toBe(400);
  });

  it("getWeddingLive returns stream and chatOpen (the whitelist)", async () => {
    await liveDoc().set({ stream: { videoId: VIDEO_ID, event: "wedding" }, chatOpen: false });
    const res = await fetch(
      `http://127.0.0.1:5001/demo-shorelines/asia-south1/getWeddingLive`
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.stream).toEqual({ videoId: VIDEO_ID, event: "wedding" });
    expect(body.chatOpen).toBe(false);
  });
});

describe("sendChatMessage / moderateChatMessage — filter, verify, hide, kill switch", () => {
  const liveDoc = () => adminDb().collection("config").doc("live");
  const groupMessages = () =>
    adminDb().collection("chats").doc("group").collection("messages");

  // A guest who went through the phone gate. The forged token carries the
  // same `phone_number` claim a real phone-auth ID token does.
  const verifiedGuest = (uid: string) =>
    forgedToken(uid, { phone_number: "+919800000001" });
  // A guest holding only the anonymous session /polls or /photos hands out.
  const anonymousGuest = (uid: string) =>
    forgedToken(uid, { firebase: { sign_in_provider: "anonymous", identities: {} } });

  // isValidRoomId only accepts dm_[A-Za-z0-9]+ — real Firebase uids are
  // alphanumeric, freshUid's are not.
  const dmUid = () => freshUid("guest").replace(/[^A-Za-z0-9]/g, "");

  afterEach(async () => {
    await liveDoc().delete().catch(() => {});
  });

  it("writes a group message with hidden: false and reportCount 0, no reporter uids", async () => {
    const res = await callFunction<{ id: string }>(
      "sendChatMessage",
      { roomId: "group", text: "So happy for you both!" },
      verifiedGuest(freshUid("guest"))
    );
    expect(res.status).toBe(200);
    const doc = await groupMessages().doc(res.result!.id).get();
    expect(doc.get("hidden")).toBe(false);
    expect(doc.get("reportCount")).toBe(0);
    expect(doc.get("reportedBy")).toBeUndefined();
  });

  it("lets an anonymous guest post in the group room (no guest sign-in since 29 Dec)", async () => {
    const res = await callFunction(
      "sendChatMessage",
      { roomId: "group", text: "hello" },
      anonymousGuest(freshUid("guest"))
    );
    expect(res.status).toBe(200);
  });

  it("lets an anonymous guest still use their own concierge thread", async () => {
    const uid = dmUid();
    const res = await callFunction(
      "sendChatMessage",
      { roomId: `dm_${uid}`, text: "where do I park?" },
      anonymousGuest(uid)
    );
    expect(res.status).toBe(200);
  });

  it("rejects a profane group message with profanity", async () => {
    const res = await callFunction(
      "sendChatMessage",
      { roomId: "group", text: "what the f u c k" },
      verifiedGuest(freshUid("guest"))
    );
    expect(res.status).toBe(400);
    expect(res.error?.status).toBe("INVALID_ARGUMENT");
    expect(res.error?.message).toBe("profanity");
  });

  // The dashboard used to send the account's email when it had no display
  // name, and every guest read it beside the message.
  it.each([
    "coordinator@example.com",
    "Priya <coordinator@example.com>",
    "+91 98000 00002",
    "9800000002",
    `${"long".repeat(30)}@example.com`,
  ])("never stores contact details as a staff name: %s", async (name) => {
    const res = await callFunction<{ id: string }>(
      "sendChatMessage",
      { roomId: "group", text: "Buses leave at four", name },
      forgedToken(freshUid("staff"), {
        role: "coordinator",
        email: "coordinator@example.com",
      })
    );
    expect(res.status).toBe(200);
    const doc = await groupMessages().doc(res.result!.id).get();
    expect(doc.get("name")).toBe("Wedding team");
    expect(doc.get("authorRole")).toBe("staff");
  });

  it("keeps a real staff display name", async () => {
    const res = await callFunction<{ id: string }>(
      "sendChatMessage",
      { roomId: "group", text: "Buses leave at four", name: "Priya" },
      forgedToken(freshUid("staff"), { role: "coordinator" })
    );
    expect(res.status).toBe(200);
    const doc = await groupMessages().doc(res.result!.id).get();
    expect(doc.get("name")).toBe("Priya");
  });

  // A coordinator with no display name and no RSVP has no name to send.
  it.each([undefined, null, "", "   "])(
    "posts a staff message with no name (%j) as Wedding team",
    async (name) => {
      const res = await callFunction<{ id: string }>(
        "sendChatMessage",
        { roomId: "group", text: "Buses leave at four", name },
        forgedToken(freshUid("staff"), { role: "coordinator" })
      );
      expect(res.status).toBe(200);
      const doc = await groupMessages().doc(res.result!.id).get();
      expect(doc.get("name")).toBe("Wedding team");
    }
  );

  it("falls back to Guest when the display name trips the filter", async () => {
    const res = await callFunction<{ id: string }>(
      "sendChatMessage",
      { roomId: "group", text: "hello", name: "Sule" },
      verifiedGuest(freshUid("guest"))
    );
    expect(res.status).toBe(200);
    const doc = await groupMessages().doc(res.result!.id).get();
    expect(doc.get("name")).toBe("Guest");
    expect(doc.get("text")).toBe("hello");
  });

  it("checks length before profanity", async () => {
    const res = await callFunction(
      "sendChatMessage",
      { roomId: "group", text: "x".repeat(501) },
      verifiedGuest(freshUid("guest"))
    );
    expect(res.status).toBe(400);
    expect(res.error?.message).not.toBe("profanity");
  });

  it("exempts the concierge thread from the filter", async () => {
    const uid = dmUid();
    const res = await callFunction(
      "sendChatMessage",
      { roomId: `dm_${uid}`, text: "my shit flight got cancelled" },
      verifiedGuest(uid)
    );
    expect(res.status).toBe(200);
  });

  it("exempts staff from the filter and the verify check", async () => {
    const res = await callFunction(
      "sendChatMessage",
      { roomId: "group", text: "Holy shit, what a sangeet", name: "Amruta" },
      forgedToken(freshUid("staff"), { role: "couple" })
    );
    expect(res.status).toBe(200);
  });

  it("refuses a group message with chat_closed when chatOpen is false", async () => {
    await liveDoc().set({ chatOpen: false });
    const res = await callFunction(
      "sendChatMessage",
      { roomId: "group", text: "hello" },
      verifiedGuest(freshUid("guest"))
    );
    expect(res.status).toBe(400);
    expect(res.error?.status).toBe("FAILED_PRECONDITION");
    expect(res.error?.message).toBe("chat_closed");
  });

  it("keeps the concierge thread open when chatOpen is false", async () => {
    await liveDoc().set({ chatOpen: false });
    const uid = dmUid();
    const res = await callFunction(
      "sendChatMessage",
      { roomId: `dm_${uid}`, text: "is the shuttle running?" },
      verifiedGuest(uid)
    );
    expect(res.status).toBe(200);
  });

  it("treats an absent chatOpen as open", async () => {
    await liveDoc().set({ hiddenEventIds: [] });
    const res = await callFunction(
      "sendChatMessage",
      { roomId: "group", text: "hello" },
      verifiedGuest(freshUid("guest"))
    );
    expect(res.status).toBe(200);
  });

  it("lets a coordinator hide and then unhide a message", async () => {
    const sent = await callFunction<{ id: string }>(
      "sendChatMessage",
      { roomId: "group", text: "hide me" },
      verifiedGuest(freshUid("guest"))
    );
    const id = sent.result!.id;
    const coordinator = forgedToken(freshUid("staff"), { role: "coordinator" });

    const hide = await callFunction(
      "moderateChatMessage",
      { roomId: "group", messageId: id, action: "hide" },
      coordinator
    );
    expect(hide.status).toBe(200);
    expect((await groupMessages().doc(id).get()).get("hidden")).toBe(true);

    const unhide = await callFunction(
      "moderateChatMessage",
      { roomId: "group", messageId: id, action: "unhide" },
      coordinator
    );
    expect(unhide.status).toBe(200);
    expect((await groupMessages().doc(id).get()).get("hidden")).toBe(false);
  });

  it("refuses hide from a guest", async () => {
    const sent = await callFunction<{ id: string }>(
      "sendChatMessage",
      { roomId: "group", text: "leave me be" },
      verifiedGuest(freshUid("guest"))
    );
    const res = await callFunction(
      "moderateChatMessage",
      { roomId: "group", messageId: sent.result!.id, action: "hide" },
      verifiedGuest(freshUid("guest"))
    );
    expect(res.status).toBe(403);
  });
});

describe("reportChatMessage — guest reports hide a message at two", () => {
  const groupMessages = () =>
    adminDb().collection("chats").doc("group").collection("messages");
  const verified = (uid: string, phone = "+919800000001") =>
    forgedToken(uid, { phone_number: phone });

  const post = async () => {
    const sent = await callFunction<{ id: string }>(
      "sendChatMessage",
      { roomId: "group", text: "report me" },
      verified(freshUid("author"))
    );
    return sent.result!.id;
  };

  it("leaves a once-reported message visible", async () => {
    const id = await post();
    const reporter = freshUid("rep");
    const res = await callFunction(
      "reportChatMessage",
      { roomId: "group", messageId: id },
      verified(reporter)
    );
    expect(res.status).toBe(200);
    const doc = await groupMessages().doc(id).get();
    expect(doc.get("hidden")).toBe(false);
    expect(doc.get("reportCount")).toBe(1);
    expect(doc.get("reportedBy")).toBeUndefined();
    const rep = await adminDb().collection("chatReports").doc(id).get();
    expect(rep.get("uids")).toEqual([reporter]);
  });

  it("hides the message once a second distinct guest reports it", async () => {
    const id = await post();
    await callFunction("reportChatMessage", { roomId: "group", messageId: id }, verified(freshUid("rep")));
    await callFunction("reportChatMessage", { roomId: "group", messageId: id }, verified(freshUid("rep")));
    const doc = await groupMessages().doc(id).get();
    expect(doc.get("hidden")).toBe(true);
    expect(doc.get("reportCount")).toBe(2);
    const rep = await adminDb().collection("chatReports").doc(id).get();
    expect(rep.get("uids")).toHaveLength(2);
  });

  it("counts the same reporter once", async () => {
    const id = await post();
    const token = verified(freshUid("rep"));
    await callFunction("reportChatMessage", { roomId: "group", messageId: id }, token);
    const again = await callFunction("reportChatMessage", { roomId: "group", messageId: id }, token);
    expect(again.status).toBe(200);
    const doc = await groupMessages().doc(id).get();
    expect(doc.get("reportCount")).toBe(1);
    expect(doc.get("hidden")).toBe(false);
  });

  it("refuses a report on a staff message", async () => {
    const sent = await callFunction<{ id: string }>(
      "sendChatMessage",
      { roomId: "group", text: "Shuttle leaves in 10", name: "Coordinator" },
      COORDINATOR()
    );
    expect(sent.status).toBe(200);
    const res = await callFunction(
      "reportChatMessage",
      { roomId: "group", messageId: sent.result!.id },
      verified(freshUid("rep"))
    );
    expect(res.status).toBe(400);
    expect(res.error?.status).toBe("INVALID_ARGUMENT");
  });

  it("takes a report from an anonymous caller", async () => {
    const id = await post();
    const res = await callFunction(
      "reportChatMessage",
      { roomId: "group", messageId: id },
      forgedToken(freshUid("anon"), { firebase: { sign_in_provider: "anonymous", identities: {} } })
    );
    expect(res.status).toBe(200);
  });

  it("refuses reporting your own message", async () => {
    const author = freshUid("author");
    const sent = await callFunction<{ id: string }>(
      "sendChatMessage",
      { roomId: "group", text: "mine" },
      verified(author)
    );
    const res = await callFunction(
      "reportChatMessage",
      { roomId: "group", messageId: sent.result!.id },
      verified(author)
    );
    expect(res.status).toBe(400);
    expect(res.error?.status).toBe("INVALID_ARGUMENT");
  });

  it("refuses a DM room", async () => {
    const res = await callFunction(
      "reportChatMessage",
      { roomId: "dm_abc123", messageId: "x" },
      verified(freshUid("rep"))
    );
    expect(res.status).toBe(400);
    expect(res.error?.status).toBe("INVALID_ARGUMENT");
  });

  it("returns NOT_FOUND for an unknown message", async () => {
    const res = await callFunction(
      "reportChatMessage",
      { roomId: "group", messageId: "does-not-exist" },
      verified(freshUid("rep"))
    );
    expect(res.status).toBe(404);
    expect(res.error?.status).toBe("NOT_FOUND");
  });
});

describe("song queue: submitSongRequest + setSongVote", () => {
  async function seedGuest(attending: Record<string, boolean> = { sangeet: true }) {
    const uid = freshUid("guest");
    await adminDb().collection("rsvps").doc(uid).set({ perEventAttendance: attending });
    return { uid, token: forgedToken(uid) };
  }

  async function request(token: string, title: string, artist?: string) {
    const res = await callFunction<{ queueId: string; merged: boolean }>(
      "submitSongRequest",
      { eventId: "sangeet", title, artist },
      token
    );
    expect(res.status).toBe(200);
    return res.result!;
  }

  afterEach(async () => {
    for (const name of ["songQueue", "songRequests", "songVotes", "rsvps"]) {
      const docs = await adminDb().collection(name).get();
      await Promise.all(docs.docs.map((d) => d.ref.delete().catch(() => {})));
    }
  });

  it("merges requests by title, ignoring case, spacing, punctuation and artist", async () => {
    const a = await seedGuest();
    const b = await seedGuest();

    const first = await request(a.token, "Mr. Brightside");
    const second = await request(b.token, "  mr brightside ", "The Killers");
    expect(first.merged).toBe(false);
    expect(second.merged).toBe(true);
    expect(second.queueId).toBe(first.queueId);

    const song = await adminDb().collection("songQueue").doc(first.queueId).get();
    expect(song.get("requestCount")).toBe(2);
    expect(song.get("artist")).toBe("The Killers"); // first named artist fills in
    expect(song.get("votes")).toBe(0); // requesting is not voting
    expect(song.get("ownerUid")).toBeUndefined(); // public doc carries no uid

    const log = await adminDb().collection("songRequests").get();
    expect(log.size).toBe(2); // every request is still logged for staff
  });

  it("lets any session request and vote with no RSVP, anonymous included", async () => {
    const walkIn = freshUid("guest"); // no rsvps doc at all
    const token = forgedToken(walkIn);
    const { queueId } = await request(token, "walk in");
    expect((await callFunction("setSongVote", { songId: queueId, voted: true }, token)).status).toBe(200);

    const anon = forgedToken(freshUid("guest"), {
      firebase: { sign_in_provider: "anonymous", identities: {} },
    });
    const res = await callFunction("submitSongRequest", { eventId: "sangeet", title: "x" }, anon);
    expect(res.status).toBe(200);
    const vote = await callFunction("setSongVote", { songId: queueId, voted: true }, anon);
    expect(vote.status).toBe(200);
  });

  async function requestTrack(
    token: string,
    title: string,
    artist: string,
    trackId: number,
    extra: Record<string, unknown> = {}
  ) {
    const res = await callFunction<{ queueId: string; merged: boolean }>(
      "submitSongRequest",
      { eventId: "sangeet", title, artist, trackId, ...extra },
      token
    );
    expect(res.status).toBe(200);
    return res.result!;
  }

  it("upgrades a typed request when someone picks the real track, and merges both ways", async () => {
    const a = await seedGuest();
    const b = await seedGuest();
    const c = await seedGuest();

    const typed = await request(a.token, "kesariya");
    const matched = await requestTrack(b.token, 'Kesariya (From "Brahmastra")', "Arijit Singh, Pritam", 1, {
      album: "Brahmastra",
      artworkUrl: "https://is1-ssl.mzstatic.com/image/thumb/x/200x200bb.jpg",
    });
    expect(matched.queueId).toBe(typed.queueId);
    expect(matched.merged).toBe(true);

    const song = await adminDb().collection("songQueue").doc(typed.queueId).get();
    expect(song.get("trackId")).toBe(1);
    expect(song.get("artist")).toBe("Arijit Singh, Pritam");
    expect(song.get("artworkUrl")).toContain("mzstatic.com");
    expect(song.get("requestCount")).toBe(2);

    // A later typed request for the same title still lands on it.
    const typedAgain = await request(c.token, "Kesariya!");
    expect(typedAgain.queueId).toBe(typed.queueId);
  });

  it("keeps two different songs with the same name apart once both are matched", async () => {
    const a = await seedGuest();
    const b = await seedGuest();
    const c = await seedGuest();

    const first = await requestTrack(a.token, "Tum Hi Ho", "Arijit Singh", 10);
    const other = await requestTrack(b.token, "Tum Hi Ho", "Someone Else", 20);
    expect(other.queueId).not.toBe(first.queueId);
    expect(other.merged).toBe(false);

    // Another listing of the second recording finds its own entry.
    const sameAsOther = await requestTrack(c.token, "Tum Hi Ho (Reprise Edit)", "Someone Else & Friend", 21);
    expect(sameAsOther.queueId).toBe(other.queueId);
  });

  it("counts a guest's repeat request again, without adding a vote, and drops artwork that isn't Apple's", async () => {
    const g = await seedGuest();
    const first = await requestTrack(g.token, "Once", "Band", 5, {
      artworkUrl: "https://evil.example.com/x.jpg",
    });
    const again = await request(g.token, "once");
    expect(again.queueId).toBe(first.queueId);
    expect(again.merged).toBe(true);

    const song = await adminDb().collection("songQueue").doc(first.queueId).get();
    expect(song.get("requestCount")).toBe(2);
    expect(song.get("votes")).toBe(0);
    const log = await adminDb().collection("songRequests").where("ownerUid", "==", g.uid).get();
    expect(log.size).toBe(2);
    expect(song.get("artworkUrl")).toBeNull();
  });

  it("puts no limit on how many different songs one guest adds", async () => {
    const g = await seedGuest();
    for (let i = 0; i < 12; i++) await request(g.token, `many song ${i}`);
    expect((await adminDb().collection("songRequests").where("ownerUid", "==", g.uid).get()).size).toBe(12);
  });

  it("allows one vote per song, with no cap across songs, and toggles back off", async () => {
    const g = await seedGuest();
    const ids: string[] = [];
    for (const title of ["one", "two", "three", "four", "five"]) {
      ids.push((await request(g.token, title)).queueId);
    }

    // No 3-vote cap any more: a guest can upvote every song.
    for (const id of ids) {
      const res = await callFunction("setSongVote", { songId: id, voted: true }, g.token);
      expect(res.status).toBe(200);
    }

    // Button-mash the same song: idempotent, still one vote.
    const again = await callFunction("setSongVote", { songId: ids[0], voted: true }, g.token);
    expect(again.status).toBe(200);
    expect((await adminDb().collection("songQueue").doc(ids[0]).get()).get("votes")).toBe(1);

    const back = await callFunction("setSongVote", { songId: ids[0], voted: false }, g.token);
    expect(back.status).toBe(200);
    expect((await adminDb().collection("songQueue").doc(ids[0]).get()).get("votes")).toBe(0);
    expect((await adminDb().collection("songVotes").doc(`${ids[0]}_${g.uid}`).get()).exists).toBe(false);
  });

  it("counts one vote per guest per song under concurrent taps", async () => {
    const a = await seedGuest();
    const b = await seedGuest();
    const { queueId } = await request(a.token, "race");

    await Promise.all([
      ...Array.from({ length: 5 }, () => callFunction("setSongVote", { songId: queueId, voted: true }, a.token)),
      ...Array.from({ length: 5 }, () => callFunction("setSongVote", { songId: queueId, voted: true }, b.token)),
    ]);

    expect((await adminDb().collection("songQueue").doc(queueId).get()).get("votes")).toBe(2);
  });

  it("closes requests and votes 30 minutes before the event unless staff lift the cutoff", async () => {
    const g = await seedGuest();
    const { queueId } = await request(g.token, "before cutoff");

    // Pull the Sangeet's start to 20 minutes from now: inside the cutoff.
    const soon = new Date(Date.now() + 20 * 60 * 1000).toISOString();
    await adminDb().collection("config").doc("live").set({ events: { sangeet: { startsAt: soon } } });

    const closedRequest = await callFunction("submitSongRequest", { eventId: "sangeet", title: "late" }, g.token);
    expect(closedRequest.status).toBe(400);
    const closedVote = await callFunction("setSongVote", { songId: queueId, voted: true }, g.token);
    expect(closedVote.status).toBe(400);

    await adminDb().collection("config").doc("live").set({ songRequestsOverride: true }, { merge: true });
    expect((await callFunction("setSongVote", { songId: queueId, voted: true }, g.token)).status).toBe(200);
    expect((await callFunction("submitSongRequest", { eventId: "sangeet", title: "late" }, g.token)).status).toBe(200);

    await adminDb().collection("config").doc("live").delete();
  });

  it("refuses a vote on, or a re-request of, a song that's been played", async () => {
    const g = await seedGuest();
    const { queueId } = await request(g.token, "played one");
    await adminDb().collection("songQueue").doc(queueId).update({ status: "played" });

    const vote = await callFunction("setSongVote", { songId: queueId, voted: true }, g.token);
    expect(vote.status).toBe(400);
    expect(vote.error?.status).toBe("FAILED_PRECONDITION");

    const again = await callFunction("submitSongRequest", { eventId: "sangeet", title: "Played One" }, g.token);
    expect(again.status).toBe(400);
    expect(again.error?.status).toBe("FAILED_PRECONDITION");
  });

  it("lets the DJ and anyone above run the DJ controls, but never a guest", async () => {
    const g = await seedGuest();
    const { queueId } = await request(g.token, "dj only");

    const guest = await callFunction("setSongStatus", { songId: queueId, status: "playing" }, g.token);
    expect(guest.status).toBe(403);

    const dj = await callFunction(
      "setSongStatus",
      { songId: queueId, status: "playing" },
      forgedToken(freshUid("staff"), { role: "dj" })
    );
    expect(dj.status).toBe(200);
    expect((await adminDb().collection("songQueue").doc(queueId).get()).get("status")).toBe("playing");

    // Roles nest, so a coordinator inherits the DJ's controls.
    const coordinator = await callFunction(
      "setSongStatus",
      { songId: queueId, status: "played" },
      forgedToken(freshUid("staff"), { role: "coordinator" })
    );
    expect(coordinator.status).toBe(200);
  });

  it("keeps one song playing per event: starting a new one marks the old one played", async () => {
    const g = await seedGuest();
    const adminToken = forgedToken(freshUid("staff"), { role: "admin" });
    const first = (await request(g.token, "first dance")).queueId;
    const second = (await request(g.token, "second dance")).queueId;

    await callFunction("setSongStatus", { songId: first, status: "playing" }, adminToken);
    await callFunction("setSongStatus", { songId: second, status: "playing" }, adminToken);

    const [a, b] = await Promise.all([
      adminDb().collection("songQueue").doc(first).get(),
      adminDb().collection("songQueue").doc(second).get(),
    ]);
    expect(a.get("status")).toBe("played");
    expect(a.get("playedAt")).toBeDefined();
    expect(b.get("status")).toBe("playing");

    // Removing and restoring round-trips back into the queue.
    await callFunction("setSongStatus", { songId: second, status: "removed" }, adminToken);
    const restore = await callFunction("setSongStatus", { songId: second, status: "queued" }, adminToken);
    expect(restore.status).toBe(200);
    expect((await adminDb().collection("songQueue").doc(second).get()).get("status")).toBe("queued");

    const bad = await callFunction("setSongStatus", { songId: second, status: "skipped" }, adminToken);
    expect(bad.status).toBe(400);
  });

  it("refuses requests and votes for an event whose queue the couple switched off", async () => {
    const g = await seedGuest({ reception: true, sangeet: true });
    const { queueId } = await request(g.token, "switched off");
    const adminToken = forgedToken(freshUid("staff"), { role: "couple" });

    const coordinator = await callFunction(
      "updateWeddingLive",
      { songQueueOffEventIds: ["sangeet"] },
      forgedToken(freshUid("staff"), { role: "coordinator" })
    );
    expect(coordinator.status).toBe(403);

    const off = await callFunction("updateWeddingLive", { songQueueOffEventIds: ["sangeet"] }, adminToken);
    expect(off.status).toBe(200);

    const req = await callFunction("submitSongRequest", { eventId: "sangeet", title: "nope" }, g.token);
    expect(req.status).toBe(400);
    expect(req.error?.status).toBe("FAILED_PRECONDITION");
    const vote = await callFunction("setSongVote", { songId: queueId, voted: true }, g.token);
    expect(vote.status).toBe(400);

    // No other event ever takes requests: the Sangeet is the only DJ night.
    const reception = await callFunction("submitSongRequest", { eventId: "reception", title: "still off" }, g.token);
    expect(reception.status).toBe(400);
    expect(reception.error?.status).toBe("INVALID_ARGUMENT");

    // And switching it back on restores the Sangeet queue.
    await callFunction("updateWeddingLive", { songQueueOffEventIds: [] }, adminToken);
    expect((await callFunction("setSongVote", { songId: queueId, voted: true }, g.token)).status).toBe(200);

    const bogus = await callFunction("updateWeddingLive", { songQueueOffEventIds: ["afterparty"] }, adminToken);
    expect(bogus.status).toBe(400);

    await adminDb().collection("config").doc("live").delete();
  });
});

/*
 * The DJ is a lane at rank 0, below every staff rung. Every staff callable
 * checks RANK.coordinator or higher, so a DJ token must bounce off all of
 * them. The cases are deliberately the ones that would leak guests' data or
 * change what guests see if a check ever compared against a literal `>= 0`.
 */
describe("the dj role — song controls only", () => {
  const djToken = () => forgedToken(freshUid("dj"), { role: "dj" });

  afterEach(async () => {
    await adminDb().collection("config").doc("live").delete().catch(() => {});
  });

  it.each([
    ["savePrivateEvent", { name: "Family dinner" }],
    ["setPrivateEventInvite", { eventId: "x", ownerUid: "y", invited: true }],
    ["deletePrivateEvent", { id: "x" }],
    ["flagResponse", { ownerUid: "x", flagged: true }],
    ["deleteResponse", { ownerUid: "x" }],
    ["getStaffRoster", {}],
    ["decideStaffAccess", { identity: "email:x@example.com", role: "admin" }],
    ["setStaffPhotoAccess", { kind: "email", value: "x@example.com", allowed: true }],
    ["moderateChatMessage", { roomId: "group", messageId: "m1", action: "delete" }],
  ])("is refused %s", async (name, data) => {
    const res = await callFunction(name, data, djToken());
    expect(res.status).toBe(403);
  });

  it("is refused every updateWeddingLive field — contacts, times, the cutoff and the queue switch", async () => {
    for (const data of [
      { emergencyContacts: [] },
      { events: { wedding: { startsAt: "2026-12-29T11:28:00+05:30", endsAt: "2026-12-29T13:00:00+05:30" } } },
      { songRequestsOverride: true },
      { songQueueOffEventIds: ["reception"] },
      { djGuestFeatures: false },
    ]) {
      const res = await callFunction("updateWeddingLive", data, djToken());
      expect(res.status).toBe(403);
    }
    expect((await adminDb().collection("config").doc("live").get()).exists).toBe(false);
  });

  it("keeps guest features until the couple switch djGuestFeatures off", async () => {
    const uid = freshUid("dj");
    const token = forgedToken(uid, { role: "dj" });
    await adminDb().collection("rsvps").doc(uid).set({ ownerUid: uid, perEventAttendance: { reception: true } });

    // Absent means on.
    expect((await callFunction("getMyPrivateEvents", {}, token)).status).toBe(200);

    const coordinator = await callFunction(
      "updateWeddingLive",
      { djGuestFeatures: false },
      forgedToken(freshUid("staff"), { role: "coordinator" })
    );
    expect(coordinator.status).toBe(403);

    const off = await callFunction(
      "updateWeddingLive",
      { djGuestFeatures: false },
      forgedToken(freshUid("staff"), { role: "couple" })
    );
    expect(off.status).toBe(200);

    for (const [name, data] of [
      ["getMyPrivateEvents", {}],
      ["submitSongRequest", { eventId: "reception", title: "staff only now" }],
      ["castVote", { pollId: "p1", optionId: "a" }],
    ] as const) {
      const res = await callFunction(name, data, token);
      expect(res.status).toBe(403);
    }

    // The DJ's own lane is untouched by the switch.
    const lane = await callFunction("setSongStatus", { songId: "missing", status: "playing" }, token);
    expect(lane.status).not.toBe(403);

    const on = await callFunction(
      "updateWeddingLive",
      { djGuestFeatures: true },
      forgedToken(freshUid("staff"), { role: "admin" })
    );
    expect(on.status).toBe(200);
    expect((await callFunction("getMyPrivateEvents", {}, token)).status).toBe(200);

    await adminDb().collection("rsvps").doc(uid).delete();
  });

  it("rejects a non-boolean djGuestFeatures", async () => {
    const res = await callFunction(
      "updateWeddingLive",
      { djGuestFeatures: "no" },
      forgedToken(freshUid("staff"), { role: "admin" })
    );
    expect(res.status).toBe(400);
  });
});

describe("sendChatMessage — anonymous posts", () => {
  // Group-room posting needs a verified number, anonymous or not, so the
  // token carries the same phone_number claim a phone-auth ID token does.
  const PHONE_GUEST = (uid: string) =>
    forgedToken(uid, {
      phone_number: "+919800000002",
      firebase: { sign_in_provider: "phone", identities: {} },
    });
  const db = () => adminDb();

  afterEach(async () => {
    await db().collection("config").doc("live").delete().catch(() => {});
    for (const name of ["chatAnonAuthors"]) {
      const docs = await db().collection(name).get();
      await Promise.all(docs.docs.map((d) => d.ref.delete()));
    }
    const msgs = await db().collection("chats").doc("group").collection("messages").get();
    await Promise.all(msgs.docs.map((d) => d.ref.delete()));
  });

  it("hides the sender from the post and records them for staff", async () => {
    const uid = freshUid("anon");
    const res = await callFunction<{ id: string }>(
      "sendChatMessage",
      { roomId: "group", text: "congrats!", name: "Asha", anonymous: true },
      PHONE_GUEST(uid)
    );
    expect(res.status).toBe(200);
    const id = res.result!.id;

    const post = await db().collection("chats").doc("group").collection("messages").doc(id).get();
    expect(post.get("ownerUid")).toBeNull();
    expect(post.get("name")).toBe("Anonymous");
    expect(post.get("anonymous")).toBe(true);
    // Born visible and unreported, so guests' hidden==false query sees it and
    // the report/hide flow covers it like any other guest post.
    expect(post.get("hidden")).toBe(false);
    expect(post.get("reportCount")).toBe(0);
    expect(JSON.stringify(post.data())).not.toContain(uid);
    expect(JSON.stringify(post.data())).not.toContain("Asha");

    const author = await db().collection("chatAnonAuthors").doc(id).get();
    expect(author.get("ownerUid")).toBe(uid);
    expect(author.get("name")).toBe("Asha");
    expect(author.get("roomId")).toBe("group");
  });

  it("uses the message id the client picked, and never overwrites one", async () => {
    const messageId = "AbCdEfGhIjKlMnOpQrSt";
    const first = await callFunction<{ id: string }>(
      "sendChatMessage",
      { roomId: "group", text: "one", anonymous: true, messageId },
      PHONE_GUEST(freshUid("anon"))
    );
    expect(first.result?.id).toBe(messageId);

    const second = await callFunction(
      "sendChatMessage",
      { roomId: "group", text: "two", messageId },
      PHONE_GUEST(freshUid("anon"))
    );
    expect(second.error?.status).toBe("ALREADY_EXISTS");
    const post = await db().collection("chats").doc("group").collection("messages").doc(messageId).get();
    expect(post.get("text")).toBe("one");

    const badId = await callFunction(
      "sendChatMessage",
      { roomId: "group", text: "x", messageId: "../../config/live" },
      PHONE_GUEST(freshUid("anon"))
    );
    expect(badId.status).toBe(400);
  });

  it("refuses anonymous posts in a concierge thread or from staff, but takes one from an anonymous session", async () => {
    const uid = `anonDm${Date.now()}`;
    const dm = await callFunction(
      "sendChatMessage",
      { roomId: `dm_${uid}`, text: "hi", anonymous: true },
      PHONE_GUEST(uid)
    );
    expect(dm.status).toBe(400);
    expect(dm.error?.message).toMatch(/group room only/);

    const staff = await callFunction(
      "sendChatMessage",
      { roomId: "group", text: "hi", name: "Coordinator", anonymous: true },
      forgedToken(freshUid("staff"), { role: "coordinator" })
    );
    expect(staff.status).toBe(400);

    const throwaway = await callFunction(
      "sendChatMessage",
      { roomId: "group", text: "hi", anonymous: true },
      forgedToken(freshUid("anon"), { firebase: { sign_in_provider: "anonymous", identities: {} } })
    );
    // Guests stopped signing in on 29 Dec 2026: an anonymous session may post.
    expect(throwaway.status).toBe(200);
  });

  it("refuses anonymous posts once a coordinator switches them off, but still takes named ones", async () => {
    const off = await callFunction(
      "updateWeddingLive",
      { chatAnonymousOff: true },
      forgedToken(freshUid("staff"), { role: "coordinator" })
    );
    expect(off.status).toBe(200);

    const anon = await callFunction(
      "sendChatMessage",
      { roomId: "group", text: "hi", anonymous: true },
      PHONE_GUEST(freshUid("anon"))
    );
    expect(anon.status).toBe(400);
    expect(anon.error?.status).toBe("FAILED_PRECONDITION");
    expect(anon.error?.message).toBe("anonymous_off");

    const named = await callFunction(
      "sendChatMessage",
      { roomId: "group", text: "hi", name: "Asha" },
      PHONE_GUEST(freshUid("anon"))
    );
    expect(named.status).toBe(200);
  });

  it("lets only coordinators and up flip the switch, and only to true or false", async () => {
    const dj = await callFunction(
      "updateWeddingLive",
      { chatAnonymousOff: true },
      forgedToken(freshUid("staff"), { role: "dj" })
    );
    expect(dj.status).toBe(403);

    const junk = await callFunction(
      "updateWeddingLive",
      { chatAnonymousOff: "yes" },
      forgedToken(freshUid("staff"), { role: "admin" })
    );
    expect(junk.status).toBe(400);
  });

  it("deletes the author record along with the post", async () => {
    const res = await callFunction<{ id: string }>(
      "sendChatMessage",
      { roomId: "group", text: "oops", anonymous: true },
      PHONE_GUEST(freshUid("anon"))
    );
    const id = res.result!.id;
    const del = await callFunction(
      "moderateChatMessage",
      { roomId: "group", messageId: id, action: "delete" },
      forgedToken(freshUid("staff"), { role: "coordinator" })
    );
    expect(del.status).toBe(200);
    expect((await db().collection("chatAnonAuthors").doc(id).get()).exists).toBe(false);
  });
});

describe("live polls: castVote, joinPollPool, setPollState", () => {
  const PHONE = (uid: string) =>
    forgedToken(uid, { firebase: { sign_in_provider: "phone", identities: {} } });
  const ANON = (uid: string) =>
    forgedToken(uid, { firebase: { sign_in_provider: "anonymous", identities: {} } });
  const COORDINATOR = (uid: string) => forgedToken(uid, { role: "coordinator" });
  const db = () => adminDb();
  const OPTIONS = [
    { id: "a", label: "Bride" },
    { id: "b", label: "Groom" },
    { id: "c", label: "Both" },
  ];

  afterEach(async () => {
    for (const name of ["polls", "pollTallies", "pollVotes", "rsvps"]) {
      const docs = await db().collection(name).get();
      await Promise.all(docs.docs.map((d) => d.ref.delete()));
    }
    await db().recursiveDelete(db().collection("pollPools"));
  });

  /** Households who replied yes to the sangeet. */
  async function seedRsvps(n: number): Promise<string[]> {
    const uids = Array.from({ length: n }, () => freshUid("poll-guest"));
    await Promise.all(
      uids.map((uid) =>
        db().collection("rsvps").doc(uid).set({ perEventAttendance: { sangeet: true } })
      )
    );
    return uids;
  }

  async function seedOpenPoll(settings: Record<string, unknown>, rsvpYes: number) {
    const ref = db().collection("polls").doc();
    await ref.set({
      question: "Who said it first?",
      options: OPTIONS,
      eventId: "sangeet",
      settings,
      status: "scheduled",
      createdBy: "staff",
    });
    const coordinator = freshUid("coordinator");
    const opened = await callFunction("setPollState", { pollId: ref.id, action: "open" }, COORDINATOR(coordinator));
    expect(opened.status).toBe(200);
    const poll = await ref.get();
    expect(poll.get("status")).toBe("open");
    expect(poll.get("eligibleCount")).toBe(rsvpYes);
    return ref;
  }

  it("counts an RSVP'd guest's vote once, without revealing it on the poll", async () => {
    const [guest] = await seedRsvps(5);
    const poll = await seedOpenPoll({ lockMode: "off" }, 5);

    expect((await callFunction("castVote", { pollId: poll.id, optionId: "a" }, PHONE(guest))).status).toBe(200);
    const again = await callFunction("castVote", { pollId: poll.id, optionId: "b" }, PHONE(guest));
    expect(again.error?.status).toBe("ALREADY_EXISTS");

    const doc = await poll.get();
    expect(doc.get("voteCount")).toBe(1);
    expect(doc.get("status")).toBe("open");
    expect(JSON.stringify(doc.data())).not.toContain('"a":');
    const tally = await db().collection("pollTallies").doc(poll.id).get();
    expect(tally.get("counts")).toEqual({ a: 1 });
  });

  it("refuses a walk-in, anonymous or not, when the pool is RSVP-only", async () => {
    await seedRsvps(3);
    const poll = await seedOpenPoll({ voterPool: "rsvp" }, 3);

    const anon = await callFunction("castVote", { pollId: poll.id, optionId: "a" }, ANON(freshUid("anon")));
    expect(anon.error?.status).toBe("PERMISSION_DENIED");
    const walkIn = await callFunction("castVote", { pollId: poll.id, optionId: "a" }, PHONE(freshUid("walk-in")));
    expect(walkIn.error?.status).toBe("PERMISSION_DENIED");
  });

  it("grows the pool with walk-ins when it includes them", async () => {
    await seedRsvps(4);
    const poll = await seedOpenPoll({ voterPool: "everyone", lockMode: "off" }, 4);

    const walkIn = freshUid("walk-in");
    expect((await callFunction("joinPollPool", { eventId: "sangeet" }, PHONE(walkIn))).status).toBe(200);
    // Counted once, however often they open the page.
    await callFunction("joinPollPool", { eventId: "sangeet" }, PHONE(walkIn));
    expect((await poll.get()).get("eligibleCount")).toBe(5);

    expect((await callFunction("castVote", { pollId: poll.id, optionId: "b" }, PHONE(walkIn))).status).toBe(200);
    // An anonymous walk-in votes too (no guest sign-in since 29 Dec 2026).
    const anonWalkIn = freshUid("anon");
    expect((await callFunction("castVote", { pollId: poll.id, optionId: "a" }, ANON(anonWalkIn))).status).toBe(200);
    const second = freshUid("walk-in");
    expect((await callFunction("castVote", { pollId: poll.id, optionId: "b" }, PHONE(second))).status).toBe(200);
    const doc = await poll.get();
    expect(doc.get("eligibleCount")).toBe(7);
    expect(doc.get("voteCount")).toBe(3);
  });

  it("closes itself the moment the ranking is settled, and refuses later votes", async () => {
    const guests = await seedRsvps(6);
    const poll = await seedOpenPoll({ lockMode: "ranking" }, 6);
    // a a a b: 2 left; gaps 2 (a/b) and 1 (b/c), not settled.
    for (const [uid, option] of [
      [guests[0], "a"],
      [guests[1], "a"],
      [guests[2], "a"],
      [guests[3], "b"],
    ]) {
      await callFunction("castVote", { pollId: poll.id, optionId: option }, PHONE(uid));
    }
    expect((await poll.get()).get("status")).toBe("open");

    // a a a a b: 1 left; gaps 3 and 1, b/c could still tie.
    await callFunction("castVote", { pollId: poll.id, optionId: "a" }, PHONE(guests[4]));
    expect((await poll.get()).get("status")).toBe("open");

    // Last vote in: everyone has voted.
    await callFunction("castVote", { pollId: poll.id, optionId: "a" }, PHONE(guests[5]));
    const closed = await poll.get();
    expect(closed.get("status")).toBe("closed");
    expect(closed.get("closeReason")).toBe("everyone");
  });

  it("closes on the winner rule as soon as first place can't be caught", async () => {
    const guests = await seedRsvps(5);
    const poll = await seedOpenPoll({ lockMode: "winner" }, 5);
    // a a a: 2 left, lead of 3 over b.
    for (const uid of guests.slice(0, 3)) {
      await callFunction("castVote", { pollId: poll.id, optionId: "a" }, PHONE(uid));
    }
    const closed = await poll.get();
    expect(closed.get("status")).toBe("closed");
    expect(closed.get("closeReason")).toBe("locked");
    const late = await callFunction("castVote", { pollId: poll.id, optionId: "b" }, PHONE(guests[3]));
    expect(late.error?.status).toBe("FAILED_PRECONDITION");
  });

  it("closes at the turnout percentage", async () => {
    const guests = await seedRsvps(10);
    const poll = await seedOpenPoll({ lockMode: "off", closeAtPercent: 30 }, 10);
    await callFunction("castVote", { pollId: poll.id, optionId: "a" }, PHONE(guests[0]));
    await callFunction("castVote", { pollId: poll.id, optionId: "b" }, PHONE(guests[1]));
    expect((await poll.get()).get("status")).toBe("open");
    await callFunction("castVote", { pollId: poll.id, optionId: "c" }, PHONE(guests[2]));
    expect((await poll.get()).get("closeReason")).toBe("percent");
  });

  it("lets only staff open or close a poll", async () => {
    await seedRsvps(2);
    const poll = await seedOpenPoll({}, 2);
    const guest = await callFunction("setPollState", { pollId: poll.id, action: "close" }, PHONE(freshUid("guest")));
    expect(guest.error?.status).toBe("PERMISSION_DENIED");
    const dj = await callFunction(
      "setPollState",
      { pollId: poll.id, action: "close" },
      forgedToken(freshUid("dj"), { role: "dj" })
    );
    expect(dj.error?.status).toBe("PERMISSION_DENIED");

    expect(
      (await callFunction("setPollState", { pollId: poll.id, action: "close" }, COORDINATOR(freshUid("c")))).status
    ).toBe(200);
    const closed = await poll.get();
    expect(closed.get("status")).toBe("closed");
    expect(closed.get("closeReason")).toBe("staff");
  });
});

describe("guest poll suggestions: suggestPoll, decidePollSuggestion", () => {
  const PHONE = (uid: string) =>
    forgedToken(uid, { firebase: { sign_in_provider: "phone", identities: {} } });
  const ANON = (uid: string) =>
    forgedToken(uid, { firebase: { sign_in_provider: "anonymous", identities: {} } });
  const COORDINATOR = () => forgedToken(freshUid("staff"), { role: "coordinator" });
  const db = () => adminDb();
  const GOOD = { question: "Who dances first?", options: ["Bride", "Groom"], eventId: "sangeet" };

  // Keep the sangeet in the future whatever day the suite runs.
  beforeEach(async () => {
    await db().collection("config").doc("live").set({
      events: { sangeet: { startsAt: "2099-12-29T18:30:00+05:30", endsAt: "2099-12-29T21:30:00+05:30" } },
    });
  });

  afterEach(async () => {
    for (const name of ["pollSuggestions", "pollSuggesters", "polls", "rsvps"]) {
      const docs = await db().collection(name).get();
      await Promise.all(docs.docs.map((d) => d.ref.delete()));
    }
    await db().collection("config").doc("live").delete().catch(() => {});
  });

  it("files a signed-in guest's suggestion as pending, with their RSVP name for staff", async () => {
    const guest = freshUid("suggester");
    await db().collection("rsvps").doc(guest).set({ party: [{ name: "Asha Rao" }] });

    const res = await callFunction<{ id: string }>("suggestPoll", GOOD, PHONE(guest));
    expect(res.status).toBe(200);
    const doc = await db().collection("pollSuggestions").doc(res.result!.id).get();
    expect(doc.data()).toMatchObject({
      question: "Who dances first?",
      options: ["Bride", "Groom"],
      eventId: "sangeet",
      authorUid: guest,
      authorName: "Asha Rao",
      status: "pending",
    });
    // Nothing reaches the guest-facing polls without staff.
    expect((await db().collection("polls").get()).empty).toBe(true);
  });

  it("takes a suggestion from an anonymous session, but not from a signed-out caller", async () => {
    expect((await callFunction("suggestPoll", GOOD, ANON(freshUid("anon")))).status).toBe(200);
    expect((await callFunction("suggestPoll", GOOD)).status).toBe(401);
  });

  it("refuses too few, too many or repeated choices, an unknown event, and profanity", async () => {
    const token = PHONE(freshUid("suggester"));
    for (const data of [
      { ...GOOD, options: ["Only one"] },
      { ...GOOD, options: ["a", "b", "c", "d", "e"] },
      { ...GOOD, options: ["Bride", "bride"] },
      { ...GOOD, eventId: "speakeasy" },
      { ...GOOD, question: "x".repeat(201) },
    ]) {
      const res = await callFunction("suggestPoll", data, token);
      expect(res.error?.status).toBe("INVALID_ARGUMENT");
    }
    const rude = await callFunction("suggestPoll", { ...GOOD, options: ["Bride", "fuck"] }, token);
    expect(rude.error?.status).toBe("INVALID_ARGUMENT");
    expect(rude.error?.message).toBe("profanity");
    expect((await db().collection("pollSuggestions").get()).empty).toBe(true);
  });

  it("refuses a hidden event and one that has already ended", async () => {
    await db().collection("config").doc("live").set({
      hiddenEventIds: ["mehendi"],
      events: { haldi: { startsAt: "2020-01-01T09:00:00+05:30", endsAt: "2020-01-01T11:00:00+05:30" } },
    });
    const token = PHONE(freshUid("suggester"));
    const hidden = await callFunction("suggestPoll", { ...GOOD, eventId: "mehendi" }, token);
    expect(hidden.error?.message).toBe("event_hidden");
    const over = await callFunction("suggestPoll", { ...GOOD, eventId: "haldi" }, token);
    expect(over.error?.message).toBe("event_over");
  });

  it("slows a guest down between suggestions and caps how many they send", async () => {
    const guest = freshUid("suggester");
    expect((await callFunction("suggestPoll", GOOD, PHONE(guest))).status).toBe(200);
    const again = await callFunction("suggestPoll", GOOD, PHONE(guest));
    expect(again.error?.status).toBe("RESOURCE_EXHAUSTED");
    expect(again.error?.message).toBe("slow_down");

    const prolific = freshUid("suggester");
    await db().collection("pollSuggesters").doc(prolific).set({ count: 5 });
    const capped = await callFunction("suggestPoll", GOOD, PHONE(prolific));
    expect(capped.error?.message).toBe("limit");
  });

  it("lets staff add a suggestion as a scheduled poll, tidied, exactly once", async () => {
    const res = await callFunction<{ id: string }>("suggestPoll", GOOD, PHONE(freshUid("suggester")));
    const id = res.result!.id;

    const guestTry = await callFunction(
      "decidePollSuggestion",
      { id, decision: "approve" },
      PHONE(freshUid("guest"))
    );
    expect(guestTry.status).toBe(403);

    const approved = await callFunction<{ pollId: string }>(
      "decidePollSuggestion",
      { id, decision: "approve", question: "Who hits the dance floor first?", options: ["Amruta", "Shubham", "Both"] },
      COORDINATOR()
    );
    expect(approved.status).toBe(200);
    const poll = await db().collection("polls").doc(approved.result!.pollId).get();
    expect(poll.data()).toMatchObject({
      question: "Who hits the dance floor first?",
      options: [
        { id: "option-1", label: "Amruta" },
        { id: "option-2", label: "Shubham" },
        { id: "option-3", label: "Both" },
      ],
      eventId: "sangeet",
      status: "scheduled",
      settings: { voterPool: "rsvp", closeAfterMinutes: null, closeAtPercent: null, lockMode: "ranking" },
    });
    const suggestion = await db().collection("pollSuggestions").doc(id).get();
    expect(suggestion.get("status")).toBe("approved");
    expect(suggestion.get("pollId")).toBe(approved.result!.pollId);

    const twice = await callFunction("decidePollSuggestion", { id, decision: "decline" }, COORDINATOR());
    expect(twice.error?.status).toBe("FAILED_PRECONDITION");
    expect((await db().collection("polls").get()).size).toBe(1);
  });

  it("declines without writing a poll", async () => {
    const res = await callFunction<{ id: string }>("suggestPoll", GOOD, PHONE(freshUid("suggester")));
    const declined = await callFunction(
      "decidePollSuggestion",
      { id: res.result!.id, decision: "decline" },
      COORDINATOR()
    );
    expect(declined.status).toBe(200);
    const suggestion = await db().collection("pollSuggestions").doc(res.result!.id).get();
    expect(suggestion.get("status")).toBe("declined");
    expect((await db().collection("polls").get()).empty).toBe(true);
  });
});

describe("venue check-in: walk-ins counted at the QR, and the RSVP question", () => {
  const GOOGLE = (uid: string) =>
    forgedToken(uid, { firebase: { sign_in_provider: "google.com", identities: {} } });
  const PHONE = (uid: string) =>
    forgedToken(uid, {
      phone_number: "+919800000000",
      firebase: { sign_in_provider: "phone", identities: {} },
    });
  const db = () => adminDb();

  /** Make the sangeet "on now" at the venue, plus any live settings. */
  async function sangeetNow(extra: Record<string, unknown> = {}) {
    const now = Date.now();
    await db()
      .collection("config")
      .doc("live")
      .set({
        events: {
          sangeet: {
            startsAt: new Date(now - 30 * 60_000).toISOString(),
            endsAt: new Date(now + 2 * 60 * 60_000).toISOString(),
          },
        },
        ...extra,
      });
  }

  async function walkIns(eventId: string): Promise<number> {
    return ((await db().collection("pollPools").doc(eventId).get()).get("walkIns") as number) ?? 0;
  }

  afterEach(async () => {
    await db().collection("config").doc("live").delete().catch(() => {});
    for (const name of ["polls", "pollTallies", "pollVotes", "rsvps", "venueCheckIns"]) {
      const docs = await db().collection(name).get();
      await Promise.all(docs.docs.map((d) => d.ref.delete()));
    }
    await db().recursiveDelete(db().collection("pollPools"));
  });

  it("counts a phone walk-in for the event on now, once", async () => {
    await sangeetNow();
    const uid = freshUid("walk-in");
    const first = await callFunction<{ askRsvp: boolean; counted: string[] }>("venueCheckIn", {}, PHONE(uid));
    expect(first.result).toEqual({ askRsvp: false, counted: ["sangeet"] });
    await callFunction("venueCheckIn", {}, PHONE(uid));
    expect(await walkIns("sangeet")).toBe(1);
  });

  it("doesn't count at the QR when an admin set walk-ins to count at polls", async () => {
    await sangeetNow({ pollWalkInsAtJoinOff: true });
    const res = await callFunction<{ counted: string[] }>("venueCheckIn", {}, PHONE(freshUid("walk-in")));
    expect(res.result?.counted).toEqual([]);
    expect(await walkIns("sangeet")).toBe(0);
  });

  it("no longer asks a Google sign-in about its RSVP (the question's screen is gone)", async () => {
    await sangeetNow();
    const uid = freshUid("google");
    const asked = await callFunction<{ askRsvp: boolean }>("venueCheckIn", {}, GOOGLE(uid));
    expect(asked.result?.askRsvp).toBe(false);
    expect(await walkIns("sangeet")).toBe(1);

    const poll = db().collection("polls").doc();
    await poll.set({
      question: "?",
      options: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
      eventId: "sangeet",
      settings: { voterPool: "everyone" },
      status: "open",
    });
    expect((await callFunction("castVote", { pollId: poll.id, optionId: "a" }, GOOGLE(uid))).status).toBe(200);
  });

  it("checks in an anonymous session at the venue QR", async () => {
    await sangeetNow();
    const anon = forgedToken(freshUid("anon"), { firebase: { sign_in_provider: "anonymous", identities: {} } });
    const res = await callFunction<{ askRsvp: boolean; counted: string[] }>("venueCheckIn", {}, anon);
    expect(res.result).toEqual({ askRsvp: false, counted: ["sangeet"] });
    expect(await walkIns("sangeet")).toBe(1);
  });

  it("doesn't ask when an admin switched the RSVP question off", async () => {
    await sangeetNow({ venueRsvpCheckOff: true });
    const res = await callFunction<{ askRsvp: boolean }>("venueCheckIn", {}, GOOGLE(freshUid("google")));
    expect(res.result?.askRsvp).toBe(false);
    expect(await walkIns("sangeet")).toBe(1);
  });

  it("releaseWalkIn takes an account back out of the counts", async () => {
    await sangeetNow();
    const uid = freshUid("walk-in");
    await callFunction("venueCheckIn", {}, PHONE(uid));
    expect(await walkIns("sangeet")).toBe(1);
    const res = await callFunction<{ released: string[] }>("releaseWalkIn", {}, PHONE(uid));
    expect(res.result?.released).toEqual(["sangeet"]);
    expect(await walkIns("sangeet")).toBe(0);
  });

  it("lets only an admin change the two voter settings", async () => {
    const couple = await callFunction(
      "updateWeddingLive",
      { venueRsvpCheckOff: true },
      forgedToken(freshUid("couple"), { role: "couple" })
    );
    expect(couple.error?.status).toBe("PERMISSION_DENIED");
    const admin = await callFunction(
      "updateWeddingLive",
      { pollWalkInsAtJoinOff: true, venueRsvpCheckOff: true },
      forgedToken(freshUid("admin"), { role: "admin" })
    );
    expect(admin.status).toBe(200);
    const live = await db().collection("config").doc("live").get();
    expect(live.get("pollWalkInsAtJoinOff")).toBe(true);
    expect(live.get("venueRsvpCheckOff")).toBe(true);
    const bad = await callFunction(
      "updateWeddingLive",
      { venueRsvpCheckOff: "yes" },
      forgedToken(freshUid("admin"), { role: "admin" })
    );
    expect(bad.status).toBe(400);
  });
});

describe("submitSongRequest — Sangeet only", () => {
  const seed = async (uid: string) => {
    await adminDb()
      .collection("rsvps")
      .doc(uid)
      .set({ ownerUid: uid, perEventAttendance: { sangeet: true, wedding: true } });
    await adminDb().collection("config").doc("live").set({ songRequestsOverride: true }, { merge: true });
  };
  const clean = async (uid: string) => {
    await cleanupUid(uid);
    await adminDb().collection("config").doc("live").update({ songRequestsOverride: null }).catch(() => {});
    // The accepted request lands in the queue and the staff log; leave neither
    // behind for the queue tests' exact counts on a re-run.
    for (const name of ["songQueue", "songRequests"]) {
      const docs = await adminDb().collection(name).get();
      await Promise.all(docs.docs.map((d) => d.ref.delete().catch(() => {})));
    }
  };

  it("refuses a request for any other event, even one the guest attends", async () => {
    const uid = freshUid("song");
    await seed(uid);
    const res = await callFunction(
      "submitSongRequest",
      { eventId: "wedding", title: "Kala Chashma" },
      forgedToken(uid)
    );
    await clean(uid);
    expect(res.status).toBe(400);
    expect(res.error?.status).toBe("INVALID_ARGUMENT");
  });

  it("accepts a request for the Sangeet", async () => {
    const uid = freshUid("song");
    await seed(uid);
    const res = await callFunction(
      "submitSongRequest",
      { eventId: "sangeet", title: "Kala Chashma" },
      forgedToken(uid)
    );
    await clean(uid);
    expect(res.status).toBe(200);
  });
});
