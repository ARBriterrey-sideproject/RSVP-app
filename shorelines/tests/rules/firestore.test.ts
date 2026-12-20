import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import { assertFails, assertSucceeds, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { collection, collectionGroup, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, query, where, type Firestore } from "firebase/firestore";
import { makeFirestoreTestEnv } from "./env";

/**
 * firestore.rules, end to end. Every case here mirrors a comment in the rules
 * file itself — the goal is to catch the day someone "simplifies" a rule and
 * quietly reopens a write path that a Cloud Function is supposed to own.
 *
 * Seeding bypasses rules entirely (`withSecurityRulesDisabled`), since the
 * point is to test reads/writes against data that's already there, not to
 * test how it got there.
 */

let testEnv: RulesTestEnvironment;

beforeAll(async () => {
  testEnv = await makeFirestoreTestEnv();
});

afterAll(async () => {
  await testEnv.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
});

async function seed(fn: (db: Firestore) => Promise<void>) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    // @firebase/rules-unit-testing's own .d.ts types this as the legacy
    // compat Firestore, but at runtime it's the modular instance every
    // `collection`/`doc`/`setDoc` call in this file already assumes.
    await fn(ctx.firestore() as unknown as Firestore);
  });
}

describe("rsvps/{ownerUid}", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "rsvps", "guest-1"), {
        ownerUid: "guest-1",
        tier: "full",
        party: [{ name: "Guest One", ageGroup: "adult", dietary: "vegetarian" }],
      });
    });
  });

  it("lets a guest read their own document", async () => {
    const db = testEnv.authenticatedContext("guest-1").firestore();
    await assertSucceeds(getDoc(doc(db, "rsvps", "guest-1")));
  });

  it("refuses a guest reading someone else's document", async () => {
    const db = testEnv.authenticatedContext("guest-2").firestore();
    await assertFails(getDoc(doc(db, "rsvps", "guest-1")));
  });

  it("refuses an unauthenticated read", async () => {
    const db = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(db, "rsvps", "guest-1")));
  });

  it("lets any staff rank read any guest's document", async () => {
    const db = testEnv
      .authenticatedContext("coordinator-1", { role: "coordinator" })
      .firestore();
    await assertSucceeds(getDoc(doc(db, "rsvps", "guest-1")));
  });

  it("lets staff list the collection but refuses a guest listing it", async () => {
    const staffDb = testEnv
      .authenticatedContext("coordinator-1", { role: "coordinator" })
      .firestore();
    await assertSucceeds(getDocs(collection(staffDb, "rsvps")));

    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(getDocs(collection(guestDb, "rsvps")));
  });

  it("refuses every direct client write, including from an admin account", async () => {
    const ownerDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(
      updateDoc(doc(ownerDb, "rsvps", "guest-1"), { tier: "full" })
    );

    const adminDb = testEnv
      .authenticatedContext("admin-1", { role: "admin" })
      .firestore();
    await assertFails(
      updateDoc(doc(adminDb, "rsvps", "guest-1"), { flagged: true })
    );
    await assertFails(
      setDoc(doc(adminDb, "rsvps", "guest-2"), { ownerUid: "guest-2", tier: "full" })
    );
    await assertFails(deleteDoc(doc(adminDb, "rsvps", "guest-1")));
  });
});

describe("invites/{shareCode} — the public QR mirror", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "invites", "share1"), {
        ownerUid: "guest-1",
        tier: "full",
        party: [{ name: "Guest One", ageGroup: "adult" }],
      });
    });
  });

  it("is readable by anyone, signed in or not — the code is the credential", async () => {
    const anon = testEnv.unauthenticatedContext().firestore();
    await assertSucceeds(getDoc(doc(anon, "invites", "share1")));
  });

  it("cannot be listed, so codes can't be enumerated", async () => {
    const anon = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDocs(collection(anon, "invites")));
  });

  it("refuses every write, including from an admin", async () => {
    const adminDb = testEnv
      .authenticatedContext("admin-1", { role: "admin" })
      .firestore();
    await assertFails(
      updateDoc(doc(adminDb, "invites", "share1"), { tier: "reception_only" })
    );
  });
});

describe("config/live — the runtime overlay", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "config", "live"), { emergencyContacts: [] });
    });
  });

  it("is world-readable, even signed out", async () => {
    const anon = testEnv.unauthenticatedContext().firestore();
    await assertSucceeds(getDoc(doc(anon, "config", "live")));
  });

  it("cannot be written by anyone, admin included — updateWeddingLive is the only path", async () => {
    const adminDb = testEnv
      .authenticatedContext("admin-1", { role: "admin" })
      .firestore();
    await assertFails(
      updateDoc(doc(adminDb, "config", "live"), { emergencyContacts: [] })
    );

    const coupleDb = testEnv
      .authenticatedContext("couple-1", { role: "couple" })
      .firestore();
    await assertFails(
      setDoc(doc(coupleDb, "config", "live"), { emergencyContacts: [] })
    );
  });
});

describe("privateEvents/{eventId}", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "privateEvents", "e1"), {
        name: "Late dinner on the terrace",
        startsAt: "2026-12-29T22:00:00+05:30",
        endsAt: "2026-12-29T23:30:00+05:30",
      });
    });
  });

  it("is readable and listable by staff, down to a coordinator", async () => {
    const coordinatorDb = testEnv
      .authenticatedContext("coordinator-1", { role: "coordinator" })
      .firestore();
    await assertSucceeds(getDoc(doc(coordinatorDb, "privateEvents", "e1")));
    await assertSucceeds(getDocs(collection(coordinatorDb, "privateEvents")));
  });

  /**
   * The whole point of the collection. A guest never reads it — not even the
   * one who's been invited — because knowing an event exists is the thing
   * being kept private. getMyPrivateEvents is the only path in, and it reads
   * the guest's own document with the Admin SDK to decide what to hand back.
   */
  it("is invisible to a guest, invited or not, and to a signed-out visitor", async () => {
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(getDoc(doc(guestDb, "privateEvents", "e1")));
    await assertFails(getDocs(collection(guestDb, "privateEvents")));

    const anon = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(anon, "privateEvents", "e1")));
  });

  it("is never client-writable, admin included — the callables are the only path", async () => {
    const adminDb = testEnv
      .authenticatedContext("admin-1", { role: "admin" })
      .firestore();
    await assertFails(setDoc(doc(adminDb, "privateEvents", "e2"), { name: "New" }));
    await assertFails(updateDoc(doc(adminDb, "privateEvents", "e1"), { name: "Edited" }));
    await assertFails(deleteDoc(doc(adminDb, "privateEvents", "e1")));

    const coupleDb = testEnv
      .authenticatedContext("couple-1", { role: "couple" })
      .firestore();
    await assertFails(updateDoc(doc(coupleDb, "privateEvents", "e1"), { name: "Edited" }));

    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(setDoc(doc(guestDb, "privateEvents", "e3"), { name: "Mine now" }));
  });
});

describe("polls/{pollId} (v2)", () => {
  const draft = {
    question: "?",
    options: [],
    eventId: "sangeet",
    settings: {},
    status: "scheduled",
    createdBy: "coordinator-1",
  };

  it("is readable by any signed-in guest, not by a signed-out visitor", async () => {
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertSucceeds(getDoc(doc(guestDb, "polls", "p1")));

    const anon = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(anon, "polls", "p1")));
  });

  it("can be created by staff (coordinator and up) only as scheduled", async () => {
    const coordinatorDb = testEnv
      .authenticatedContext("coordinator-1", { role: "coordinator" })
      .firestore();
    await assertSucceeds(setDoc(doc(coordinatorDb, "polls", "p1"), draft));
    await assertFails(
      setDoc(doc(coordinatorDb, "polls", "p2"), { ...draft, status: "open" })
    );
    await assertFails(
      setDoc(doc(coordinatorDb, "polls", "p3"), { ...draft, voteCount: 99 })
    );

    const djDb = testEnv.authenticatedContext("dj-1", { role: "dj" }).firestore();
    await assertFails(setDoc(doc(djDb, "polls", "p4"), draft));
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(setDoc(doc(guestDb, "polls", "p5"), draft));
  });

  it("lets staff edit the authored fields but not status or counts", async () => {
    await seed((db) => setDoc(doc(db, "polls", "p1"), { ...draft, status: "open" }));
    const coordinatorDb = testEnv
      .authenticatedContext("coordinator-1", { role: "coordinator" })
      .firestore();
    await assertSucceeds(
      updateDoc(doc(coordinatorDb, "polls", "p1"), { settings: { lockMode: "winner" } })
    );
    await assertFails(updateDoc(doc(coordinatorDb, "polls", "p1"), { status: "closed" }));
    await assertFails(updateDoc(doc(coordinatorDb, "polls", "p1"), { voteCount: 3 }));
  });
});

describe("pollTallies/{pollId} (v2)", () => {
  it("stays hidden from guests until the poll closes; staff see it live", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "polls", "open-1"), { status: "open" });
      await setDoc(doc(db, "pollTallies", "open-1"), { total: 1 });
      await setDoc(doc(db, "polls", "closed-1"), { status: "closed" });
      await setDoc(doc(db, "pollTallies", "closed-1"), { total: 1 });
    });
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(getDoc(doc(guestDb, "pollTallies", "open-1")));
    await assertSucceeds(getDoc(doc(guestDb, "pollTallies", "closed-1")));
    await assertFails(setDoc(doc(guestDb, "pollTallies", "closed-1"), { total: 9 }));

    const coordinatorDb = testEnv
      .authenticatedContext("coordinator-1", { role: "coordinator" })
      .firestore();
    await assertSucceeds(getDoc(doc(coordinatorDb, "pollTallies", "open-1")));
  });
});

describe("pollVotes/{voteId} (v2)", () => {
  it("lets a guest read only their own vote, and never write one", async () => {
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertSucceeds(getDoc(doc(guestDb, "pollVotes", "p1_guest-1")));
    await assertFails(getDoc(doc(guestDb, "pollVotes", "p1_guest-2")));
    await assertFails(getDocs(query(collection(guestDb, "pollVotes"), where("pollId", "==", "p1"))));
    await assertFails(setDoc(doc(guestDb, "pollVotes", "p1_guest-1"), { pollId: "p1" }));
  });
});

describe("pollPools/{eventId} (v2)", () => {
  it("is staff-only to read and never client-writable", async () => {
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(getDoc(doc(guestDb, "pollPools", "sangeet")));
    await assertFails(getDoc(doc(guestDb, "pollPools", "sangeet", "members", "guest-1")));
    const coordinatorDb = testEnv
      .authenticatedContext("coordinator-1", { role: "coordinator" })
      .firestore();
    await assertSucceeds(getDoc(doc(coordinatorDb, "pollPools", "sangeet")));
    await assertFails(setDoc(doc(coordinatorDb, "pollPools", "sangeet"), { walkIns: 1 }));
  });
});

describe("venueCheckIns/{uid} (v2)", () => {
  it("is server-only, even for the guest it's about", async () => {
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(getDoc(doc(guestDb, "venueCheckIns", "guest-1")));
    await assertFails(setDoc(doc(guestDb, "venueCheckIns", "guest-1"), { rsvpCheck: "declined" }));
  });
});

describe("songRequests/{requestId} (v2)", () => {
  it("is readable by staff (coordinator included), not by a guest", async () => {
    const coordinatorDb = testEnv
      .authenticatedContext("coordinator-1", { role: "coordinator" })
      .firestore();
    await assertSucceeds(getDoc(doc(coordinatorDb, "songRequests", "r1")));

    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(getDoc(doc(guestDb, "songRequests", "r1")));
  });

  it("is never client-writable, even by staff", async () => {
    const coordinatorDb = testEnv
      .authenticatedContext("coordinator-1", { role: "coordinator" })
      .firestore();
    await assertFails(
      setDoc(doc(coordinatorDb, "songRequests", "r1"), { title: "x" })
    );
  });
});

describe("songQueue/{songId} — the public upvote queue", () => {
  it("is readable by any signed-in guest, not by a signed-out client", async () => {
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertSucceeds(getDoc(doc(guestDb, "songQueue", "reception_abc")));
    await assertSucceeds(getDocs(collection(guestDb, "songQueue")));

    const anonDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(anonDb, "songQueue", "reception_abc")));
  });

  it("is never client-writable, so nobody can set their own vote count", async () => {
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(setDoc(doc(guestDb, "songQueue", "reception_abc"), { votes: 999 }));
    const adminDb = testEnv.authenticatedContext("admin-1", { role: "admin" }).firestore();
    await assertFails(setDoc(doc(adminDb, "songQueue", "reception_abc"), { votes: 1 }));
  });
});

describe("songVotes/{songId}_{uid} — one doc per vote", () => {
  it("lets a guest read their own votes and no one else's", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "songVotes", "reception_aaa_guest-1"), { ownerUid: "guest-1", eventId: "reception", songId: "reception_aaa" });
      await setDoc(doc(db, "songVotes", "reception_aaa_guest-2"), { ownerUid: "guest-2", eventId: "reception", songId: "reception_aaa" });
    });
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertSucceeds(getDoc(doc(guestDb, "songVotes", "reception_aaa_guest-1")));
    await assertFails(getDoc(doc(guestDb, "songVotes", "reception_aaa_guest-2")));
    await assertSucceeds(
      getDocs(query(collection(guestDb, "songVotes"), where("ownerUid", "==", "guest-1")))
    );
    await assertFails(getDocs(collection(guestDb, "songVotes")));
    await assertFails(
      getDocs(query(collection(guestDb, "songVotes"), where("ownerUid", "==", "guest-2")))
    );
  });

  it("is never client-writable, so a guest can't forge a vote", async () => {
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(
      setDoc(doc(guestDb, "songVotes", "reception_aaa_guest-1"), { ownerUid: "guest-1", eventId: "reception", songId: "reception_aaa" })
    );
  });
});

describe("memories/{memoryId} — the couple's private inbox", () => {
  it("lets a signed-in guest create only under their own uid", async () => {
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertSucceeds(
      setDoc(doc(guestDb, "memories", "m1"), {
        ownerUid: "guest-1",
        type: "text",
        content: "congrats!",
      })
    );

    await assertFails(
      setDoc(doc(guestDb, "memories", "m2"), {
        ownerUid: "someone-else",
        type: "text",
        content: "spoofed",
      })
    );
  });

  it("is unreadable by the guest who wrote it and by a coordinator, but readable by the couple", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "memories", "m1"), {
        ownerUid: "guest-1",
        type: "text",
        content: "congrats!",
      });
    });

    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(getDoc(doc(guestDb, "memories", "m1")));

    const coordinatorDb = testEnv
      .authenticatedContext("coordinator-1", { role: "coordinator" })
      .firestore();
    await assertFails(getDoc(doc(coordinatorDb, "memories", "m1")));

    const coupleDb = testEnv
      .authenticatedContext("couple-1", { role: "couple" })
      .firestore();
    await assertSucceeds(getDoc(doc(coupleDb, "memories", "m1")));
  });

  it("can only be updated or deleted by the couple, not a coordinator", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "memories", "m1"), {
        ownerUid: "guest-1",
        type: "text",
        content: "congrats!",
      });
    });

    const coordinatorDb = testEnv
      .authenticatedContext("coordinator-1", { role: "coordinator" })
      .firestore();
    await assertFails(deleteDoc(doc(coordinatorDb, "memories", "m1")));

    const coupleDb = testEnv
      .authenticatedContext("couple-1", { role: "couple" })
      .firestore();
    await assertSucceeds(deleteDoc(doc(coupleDb, "memories", "m1")));
  });
});

describe("chats/{roomId}/messages — the group room and the concierge threads", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "chats", "group", "messages", "m1"), {
        authorUid: "guest-1",
        text: "hello everyone",
      });
      await setDoc(doc(db, "chats", "dm_guest-1", "messages", "m2"), {
        authorUid: "guest-1",
        text: "where do I park?",
      });
      await setDoc(doc(db, "chats", "dm_guest-2", "messages", "m3"), {
        authorUid: "guest-2",
        text: "any vegan options?",
      });
    });
  });

  it("opens the group room to anyone signed in but never to a stranger", async () => {
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertSucceeds(getDoc(doc(guestDb, "chats", "group", "messages", "m1")));

    const strangerDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(strangerDb, "chats", "group", "messages", "m1")));
  });

  it("keeps one guest out of another guest's concierge thread", async () => {
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertSucceeds(
      getDoc(doc(guestDb, "chats", "dm_guest-1", "messages", "m2"))
    );
    await assertFails(
      getDoc(doc(guestDb, "chats", "dm_guest-2", "messages", "m3"))
    );
  });

  it("never accepts a client write — sendChatMessage is the only path", async () => {
    const adminDb = testEnv
      .authenticatedContext("admin-1", { role: "admin" })
      .firestore();
    await assertFails(
      setDoc(doc(adminDb, "chats", "group", "messages", "m4"), { text: "x" })
    );
  });

  /*
   * The dashboard's Live chat panel reads every room at once with a
   * collectionGroup query (allChatMessagesQuery). That is NOT covered by the
   * nested chats/{roomId}/messages match — a group query is rooted at nothing,
   * so it needs its own /{path=**}/messages rule. Shipping without it renders
   * an empty panel and logs a permission-denied for 'list', which is quiet
   * enough to reach a demo; these two cases are what stops that recurring.
   */
  it("lets staff run the collection-group query the dashboard depends on", async () => {
    const coordinatorDb = testEnv
      .authenticatedContext("coordinator-1", { role: "coordinator" })
      .firestore();
    await assertSucceeds(getDocs(collectionGroup(coordinatorDb, "messages")));
  });

  it("refuses that same group query to a guest — it would hand over every DM", async () => {
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(getDocs(collectionGroup(guestDb, "messages")));
  });
});

describe("chatAnonAuthors/{messageId} — who sent each anonymous post", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "chatAnonAuthors", "m1"), {
        roomId: "group",
        ownerUid: "guest-1",
        name: "Asha",
      });
    });
  });

  it("is readable by coordinators and up, and by no guest — not even the author", async () => {
    const coordinatorDb = testEnv
      .authenticatedContext("coordinator-1", { role: "coordinator" })
      .firestore();
    await assertSucceeds(getDoc(doc(coordinatorDb, "chatAnonAuthors", "m1")));
    await assertSucceeds(getDocs(collection(coordinatorDb, "chatAnonAuthors")));

    const djDb = testEnv.authenticatedContext("dj-1", { role: "dj" }).firestore();
    await assertFails(getDoc(doc(djDb, "chatAnonAuthors", "m1")));

    const authorDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(getDoc(doc(authorDb, "chatAnonAuthors", "m1")));
    await assertFails(getDocs(collection(authorDb, "chatAnonAuthors")));
  });

  it("never accepts a client write", async () => {
    const adminDb = testEnv
      .authenticatedContext("admin-1", { role: "admin" })
      .firestore();
    await assertFails(
      setDoc(doc(adminDb, "chatAnonAuthors", "m2"), { ownerUid: "x" })
    );
  });
});

describe("aggregates/{docId}", () => {
  it("is readable by staff, not by a guest, and never client-writable", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "aggregates", "a1"), { count: 1 });
    });

    const coordinatorDb = testEnv
      .authenticatedContext("coordinator-1", { role: "coordinator" })
      .firestore();
    await assertSucceeds(getDoc(doc(coordinatorDb, "aggregates", "a1")));
    await assertFails(updateDoc(doc(coordinatorDb, "aggregates", "a1"), { count: 2 }));

    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(getDoc(doc(guestDb, "aggregates", "a1")));
  });
});

/*
 * The DJ ranks 1 — on the ladder, but below coordinator. Every rule that
 * shows guests' data uses isStaff() (rank >= 2), so the DJ gets the song
 * queue and nothing else. These cases are what catch someone "simplifying"
 * isStaff() back to rank >= 1.
 */
describe("the dj role — song queue only", () => {
  const djDb = () => testEnv.authenticatedContext("dj-1", { role: "dj" }).firestore();

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "rsvps", "guest-1"), { ownerUid: "guest-1", tier: "full" });
      await setDoc(doc(db, "privateEvents", "e1"), { name: "Family dinner" });
      await setDoc(doc(db, "memories", "m1"), { text: "for the couple" });
      await setDoc(doc(db, "chats", "dm_guest-1", "messages", "m1"), {
        authorUid: "guest-1",
        text: "where do I park?",
      });
      await setDoc(doc(db, "aggregates", "a1"), { count: 1 });
      await setDoc(doc(db, "songRequests", "r1"), { title: "Tum Hi Ho", note: "for mum" });
      await setDoc(doc(db, "songQueue", "reception_abc"), { title: "Tum Hi Ho", votes: 2 });
      await setDoc(doc(db, "songVotes", "reception_abc_guest-1"), {
        ownerUid: "guest-1",
        songId: "reception_abc",
      });
    });
  });

  it("reads the song queue, guests' song notes and the vote docs", async () => {
    const db = djDb();
    await assertSucceeds(getDoc(doc(db, "songRequests", "r1")));
    await assertSucceeds(getDocs(collection(db, "songRequests")));
    await assertSucceeds(getDocs(collection(db, "songQueue")));
    await assertSucceeds(getDocs(collection(db, "songVotes")));
  });

  it("still can't write any song collection directly — the callables own them", async () => {
    const db = djDb();
    await assertFails(setDoc(doc(db, "songQueue", "reception_abc"), { votes: 99 }));
    await assertFails(setDoc(doc(db, "songRequests", "r2"), { title: "x" }));
  });

  it("is refused every guest RSVP, single or listed", async () => {
    const db = djDb();
    await assertFails(getDoc(doc(db, "rsvps", "guest-1")));
    await assertFails(getDocs(collection(db, "rsvps")));
  });

  it("is refused private events, memories, aggregates and guests' concierge threads", async () => {
    const db = djDb();
    await assertFails(getDoc(doc(db, "privateEvents", "e1")));
    await assertFails(getDoc(doc(db, "memories", "m1")));
    await assertFails(getDoc(doc(db, "aggregates", "a1")));
    await assertFails(getDoc(doc(db, "chats", "dm_guest-1", "messages", "m1")));
    await assertFails(getDocs(collectionGroup(db, "messages")));
  });
});

describe("catch-all", () => {
  it("denies read and write on any unmatched collection, even for admin", async () => {
    const adminDb = testEnv
      .authenticatedContext("admin-1", { role: "admin" })
      .firestore();
    await assertFails(getDoc(doc(adminDb, "somethingElse", "x")));
    await assertFails(setDoc(doc(adminDb, "somethingElse", "x"), { a: 1 }));
  });
});
