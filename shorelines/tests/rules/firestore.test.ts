import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import { assertFails, assertSucceeds, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { addDoc, collection, collectionGroup, doc, getDoc, getDocs, query, serverTimestamp, setDoc, Timestamp, updateDoc, deleteDoc, where, type Firestore } from "firebase/firestore";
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

describe("pollSuggestions/{id}", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      for (const [id, authorUid] of [["s1", "guest-1"], ["s2", "guest-2"]]) {
        await setDoc(doc(db, "pollSuggestions", id), {
          question: "Who dances first?",
          options: ["Bride", "Groom"],
          eventId: "sangeet",
          authorUid,
          authorName: "Guest",
          status: "pending",
        });
      }
      await setDoc(doc(db, "pollSuggesters", "guest-1"), { count: 1 });
    });
  });

  it("lets a guest read and list only their own suggestions", async () => {
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertSucceeds(getDoc(doc(guestDb, "pollSuggestions", "s1")));
    await assertFails(getDoc(doc(guestDb, "pollSuggestions", "s2")));
    await assertSucceeds(
      getDocs(query(collection(guestDb, "pollSuggestions"), where("authorUid", "==", "guest-1")))
    );
    await assertFails(getDocs(collection(guestDb, "pollSuggestions")));
  });

  it("lets staff read the whole queue, and refuses every client write", async () => {
    const staffDb = testEnv
      .authenticatedContext("coordinator-1", { role: "coordinator" })
      .firestore();
    await assertSucceeds(getDocs(collection(staffDb, "pollSuggestions")));
    await assertFails(updateDoc(doc(staffDb, "pollSuggestions", "s1"), { status: "approved" }));

    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(
      setDoc(doc(guestDb, "pollSuggestions", "s3"), {
        question: "q",
        options: ["a", "b"],
        eventId: "sangeet",
        authorUid: "guest-1",
        status: "pending",
      })
    );
    await assertFails(updateDoc(doc(guestDb, "pollSuggestions", "s1"), { status: "approved" }));
  });

  it("keeps the per-guest counter server-only", async () => {
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(getDoc(doc(guestDb, "pollSuggesters", "guest-1")));
    await assertFails(setDoc(doc(guestDb, "pollSuggesters", "guest-1"), { count: 0 }));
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

describe("feedback/{uid} — what guests thought of the app", () => {
  const entry = { ownerUid: "guest-1", rating: 5, comment: "Lovely" };

  it("lets a guest read back their own answer and nobody else's", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "feedback", "guest-1"), entry);
    });
    const owner = testEnv.authenticatedContext("guest-1").firestore();
    await assertSucceeds(getDoc(doc(owner, "feedback", "guest-1")));
    await assertFails(getDocs(collection(owner, "feedback")));

    const other = testEnv.authenticatedContext("guest-2").firestore();
    await assertFails(getDoc(doc(other, "feedback", "guest-1")));
    await assertFails(getDoc(doc(testEnv.unauthenticatedContext().firestore(), "feedback", "guest-1")));
  });

  it("is listed by the couple and admin, never a coordinator", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "feedback", "guest-1"), entry);
    });
    for (const role of ["couple", "admin"]) {
      const db = testEnv.authenticatedContext(`${role}-1`, { role }).firestore();
      await assertSucceeds(getDocs(collection(db, "feedback")));
    }
    const coordinator = testEnv
      .authenticatedContext("coordinator-1", { role: "coordinator" })
      .firestore();
    await assertFails(getDocs(collection(coordinator, "feedback")));
  });

  it("is never client-writable, admin included", async () => {
    const guest = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(setDoc(doc(guest, "feedback", "guest-1"), entry));
    const admin = testEnv.authenticatedContext("admin-1", { role: "admin" }).firestore();
    await assertFails(setDoc(doc(admin, "feedback", "guest-1"), entry));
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
        hidden: false,
      });
      await setDoc(doc(db, "chats", "group", "messages", "m5"), {
        authorUid: "guest-2",
        text: "something staff hid",
        hidden: true,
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

  it("hides a hidden group message from a guest but not a visible one", async () => {
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertSucceeds(getDoc(doc(guestDb, "chats", "group", "messages", "m1")));
    await assertFails(getDoc(doc(guestDb, "chats", "group", "messages", "m5")));
  });

  it("refuses a guest's group-room query that doesn't filter hidden == false", async () => {
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(getDocs(collection(guestDb, "chats", "group", "messages")));
    await assertSucceeds(
      getDocs(
        query(
          collection(guestDb, "chats", "group", "messages"),
          where("hidden", "==", false)
        )
      )
    );
  });

  it("lets staff read hidden and visible group messages alike", async () => {
    const staffDb = testEnv
      .authenticatedContext("coordinator-1", { role: "coordinator" })
      .firestore();
    await assertSucceeds(getDoc(doc(staffDb, "chats", "group", "messages", "m1")));
    await assertSucceeds(getDoc(doc(staffDb, "chats", "group", "messages", "m5")));
    await assertSucceeds(getDocs(collection(staffDb, "chats", "group", "messages")));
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

  it("keeps reporter uids staff-only: chatReports denies guests and all writes", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "chatReports", "m1"), { uids: ["guest-2"] });
    });
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(getDoc(doc(guestDb, "chatReports", "m1")));
    const staffDb = testEnv.authenticatedContext("staff-1", { role: "coordinator" }).firestore();
    await assertSucceeds(getDoc(doc(staffDb, "chatReports", "m1")));
    await assertFails(setDoc(doc(staffDb, "chatReports", "m1"), { uids: [] }));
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

describe("galleryPhotos/{photoId} — the single wedding gallery", () => {
  const photo = (ownerUid: string, extra: Record<string, unknown> = {}) => ({
    ownerUid,
    status: "ready",
    visible: true,
    slideshow: false,
    thumbUrl: "https://example.test/t.jpg",
    displayUrl: "https://example.test/d.jpg",
    ...extra,
  });

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "galleryPhotos", "shown"), photo("guest-1"));
      await setDoc(doc(db, "galleryPhotos", "hidden"), photo("guest-1", { visible: false, moderatedBy: "couple-1" }));
      await setDoc(doc(db, "galleryPhotos", "starred"), photo("guest-2", { slideshow: true }));
      await setDoc(doc(db, "galleryPhotos", "processing"), photo("guest-2", { status: "processing", visible: false }));
    });
  });

  // rules-unit-testing types its contexts as the compat Firestore; at runtime
  // it is the modular instance, as `seed` above notes.
  const guestFeed = (db: unknown) =>
    getDocs(
      query(
        collection(db as Firestore, "galleryPhotos"),
        where("visible", "==", true),
        where("status", "==", "ready")
      )
    );

  it("keeps the guest feed shut until the couple open the gallery", async () => {
    const guest = testEnv.authenticatedContext("guest-3").firestore();
    await assertFails(guestFeed(guest));
    await assertFails(getDoc(doc(guest, "galleryPhotos", "shown")));

    await seed(async (db) => {
      await setDoc(doc(db, "config", "live"), { galleryOpen: true });
    });
    await assertSucceeds(guestFeed(guest));
    await assertSucceeds(getDoc(doc(guest, "galleryPhotos", "shown")));
  });

  it("never shows a guest a hidden or unprocessed photo, even with the gallery open", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "config", "live"), { galleryOpen: true });
    });
    const guest = testEnv.authenticatedContext("guest-3").firestore();
    await assertFails(getDoc(doc(guest, "galleryPhotos", "hidden")));
    await assertFails(getDoc(doc(guest, "galleryPhotos", "processing")));
    // An unfiltered list can't be proved safe, so it is refused whole.
    await assertFails(getDocs(collection(guest, "galleryPhotos")));
  });

  it("closes the guest feed once the keep date has passed, and an extension reopens it", async () => {
    const guest = testEnv.authenticatedContext("guest-3").firestore();
    await seed(async (db) => {
      await setDoc(doc(db, "config", "live"), { galleryOpen: true, galleryKeepUntil: "2020-01-31" });
    });
    await assertFails(guestFeed(guest));
    await assertFails(getDoc(doc(guest, "galleryPhotos", "shown")));

    await seed(async (db) => {
      await setDoc(doc(db, "config", "live"), { galleryOpen: true, galleryKeepUntil: "2099-01-31" });
    });
    await assertSucceeds(guestFeed(guest));
  });

  it("refuses a signed-out visitor even when the gallery is open", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "config", "live"), { galleryOpen: true });
    });
    const anon = testEnv.unauthenticatedContext().firestore();
    await assertFails(guestFeed(anon));
  });

  it("lets an uploader see all of their own photos, hidden ones included, and only theirs", async () => {
    const owner = testEnv.authenticatedContext("guest-1").firestore();
    await assertSucceeds(getDocs(query(collection(owner, "galleryPhotos"), where("ownerUid", "==", "guest-1"))));
    await assertSucceeds(getDoc(doc(owner, "galleryPhotos", "hidden")));
    await assertFails(getDocs(query(collection(owner, "galleryPhotos"), where("ownerUid", "==", "guest-2"))));
  });

  it("lets the couple read everything", async () => {
    const couple = testEnv.authenticatedContext("couple-1", { role: "couple" }).firestore();
    await assertSucceeds(getDocs(collection(couple, "galleryPhotos")));
  });

  it("lets photographers read shown photos but never write or see the queue", async () => {
    const db = testEnv.authenticatedContext("photo-1", { role: "photographer" }).firestore();
    await seed(async (admin) => {
      await setDoc(doc(admin, "galleryPhotos", "waiting"), photo("guest-1", { visible: false }));
      await setDoc(doc(admin, "galleryPhotos", "failed"), photo("guest-1", { status: "failed" }));
    });
    await assertSucceeds(getDoc(doc(db, "galleryPhotos", "shown")));
    await assertSucceeds(guestFeed(db));
    for (const id of ["waiting", "hidden", "processing", "failed"]) {
      await assertFails(getDoc(doc(db, "galleryPhotos", id)));
    }
    await assertFails(updateDoc(doc(db, "galleryPhotos", "shown"), { visible: false }));
  });

  it("gives a coordinator shown photos only, unless they hold a photo grant", async () => {
    const coordinator = testEnv
      .authenticatedContext("coord-1", { role: "coordinator", email: "Coord@Example.com" })
      .firestore();
    const slideshow = () =>
      getDocs(
        query(
          collection(coordinator, "galleryPhotos"),
          where("slideshow", "==", true),
          where("visible", "==", true),
          where("status", "==", "ready")
        )
      );
    await assertSucceeds(slideshow());
    await assertSucceeds(guestFeed(coordinator));
    await assertFails(getDocs(collection(coordinator, "galleryPhotos")));
    await assertFails(getDoc(doc(coordinator, "galleryPhotos", "hidden")));

    // Keyed exactly as rosterIdentity() keys it: lowercased email.
    await seed(async (db) => {
      await setDoc(doc(db, "staffPhotoAccess", "email:coord@example.com"), { allowed: true });
    });
    await assertSucceeds(getDocs(collection(coordinator, "galleryPhotos")));
  });

  it("refuses every client write, admin included", async () => {
    const admin = testEnv.authenticatedContext("admin-1", { role: "admin" }).firestore();
    const owner = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(setDoc(doc(admin, "galleryPhotos", "new"), photo("admin-1")));
    await assertFails(updateDoc(doc(owner, "galleryPhotos", "hidden"), { visible: true }));
    await assertFails(updateDoc(doc(admin, "galleryPhotos", "shown"), { slideshow: true }));
    await assertFails(deleteDoc(doc(owner, "galleryPhotos", "shown")));
  });
});

describe("officialShots, officialPhotographers, config/relay — photographer review", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "officialShots", "a".repeat(40)), {
        sha1: "a".repeat(40),
        photographer: "photog1",
        status: "proxy",
        suggested: "best",
        proxyUrl: "https://example.test/p.jpg",
      });
      await setDoc(doc(db, "officialPhotographers", "photog1"), { shots: 1 });
      await setDoc(doc(db, "config", "relay"), { autoApprove: false, afterMinutes: 60 });
    });
  });

  it("lets every reviewer rank read and list them: photographer, coordinator, couple, admin", async () => {
    // reviewOfficialShots is the photographer lane, or coordinator and up, so a
    // coordinator holds it too.
    for (const role of ["photographer", "coordinator", "couple", "admin"]) {
      // A photographer reads only its own cameras; the others read all.
      const claims = role === "photographer" ? { role, cameras: ["photog1"] } : { role };
      const db = testEnv.authenticatedContext(`${role}-1`, claims).firestore();
      const shots = collection(db, "officialShots");
      await assertSucceeds(
        getDocs(
          role === "photographer"
            ? query(shots, where("photographer", "in", ["photog1"]), where("status", "==", "proxy"))
            : query(shots, where("status", "==", "proxy"))
        )
      );
      await assertSucceeds(getDoc(doc(db, "officialShots", "a".repeat(40))));
      await assertSucceeds(getDoc(doc(db, "officialPhotographers", "photog1")));
      await assertSucceeds(getDoc(doc(db, "config", "relay")));
      await assertSucceeds(getDoc(doc(db, "config", "photoLimits")));
    }
  });

  it("scopes a photographer to the cameras on its claim — other cameras and an empty claim read nothing", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "officialShots", "b".repeat(40)), {
        sha1: "b".repeat(40),
        photographer: "photog2",
        status: "proxy",
      });
      await setDoc(doc(db, "officialPhotographers", "photog2"), { shots: 1 });
    });
    const mine = testEnv
      .authenticatedContext("p-1", { role: "photographer", cameras: ["photog1"] })
      .firestore();
    await assertSucceeds(getDoc(doc(mine, "officialShots", "a".repeat(40))));
    await assertFails(getDoc(doc(mine, "officialShots", "b".repeat(40))));
    await assertFails(getDoc(doc(mine, "officialPhotographers", "photog2")));
    // An unfiltered list can't be proven to stay inside the claim.
    await assertFails(getDocs(collection(mine, "officialShots")));
    await assertFails(getDocs(collection(mine, "officialPhotographers")));
    // Asking for a camera it doesn't hold is refused outright.
    await assertFails(
      getDocs(query(collection(mine, "officialShots"), where("photographer", "in", ["photog1", "photog2"])))
    );
    // Not assigned any camera: sees nothing at all.
    const none = testEnv.authenticatedContext("p-2", { role: "photographer" }).firestore();
    await assertFails(getDoc(doc(none, "officialShots", "a".repeat(40))));
    await assertFails(
      getDocs(query(collection(none, "officialShots"), where("photographer", "in", ["photog1"])))
    );
  });

  it("refuses a guest, an unknown role and a signed-out visitor", async () => {
    const contexts = [
      testEnv.authenticatedContext("dj-1", { role: "dj" }).firestore(),
      testEnv.authenticatedContext("guest-1").firestore(),
      testEnv.unauthenticatedContext().firestore(),
    ];
    for (const db of contexts) {
      await assertFails(getDoc(doc(db, "officialShots", "a".repeat(40))));
      await assertFails(getDocs(collection(db, "officialShots")));
      await assertFails(getDocs(collection(db, "officialPhotographers")));
      await assertFails(getDoc(doc(db, "config", "relay")));
      await assertFails(getDoc(doc(db, "config", "photoLimits")));
    }
  });

  it("refuses every client write, admin included — the relay and the callables own them", async () => {
    const admin = testEnv.authenticatedContext("admin-1", { role: "admin" }).firestore();
    await assertFails(updateDoc(doc(admin, "officialShots", "a".repeat(40)), { status: "approved" }));
    await assertFails(setDoc(doc(admin, "officialShots", "b".repeat(40)), { status: "approved" }));
    await assertFails(deleteDoc(doc(admin, "officialShots", "a".repeat(40))));
    await assertFails(setDoc(doc(admin, "officialPhotographers", "x"), { shots: 1 }));
    await assertFails(setDoc(doc(admin, "config", "relay"), { autoApprove: true }));
    await assertFails(setDoc(doc(admin, "config", "photoLimits"), { maxPerUploader: 1 }));
    const photographer = testEnv
      .authenticatedContext("photog-1", { role: "photographer" })
      .firestore();
    await assertFails(updateDoc(doc(photographer, "officialShots", "a".repeat(40)), { status: "approved" }));
    await assertFails(setDoc(doc(photographer, "officialPhotographers", "photog1"), { displayName: "Me" }));
  });
});

describe("photographers can review shots and read shown photos without staff rank", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "rsvps", "guest-1"), { ownerUid: "guest-1", tier: "full" });
      await setDoc(doc(db, "privateEvents", "e1"), { name: "Late swim" });
      await setDoc(doc(db, "songRequests", "r1"), { title: "x" });
      await setDoc(doc(db, "memories", "m1"), { ownerUid: "guest-1", text: "congrats" });
      await setDoc(doc(db, "chats", "dm_guest-1", "messages", "m2"), { text: "hi" });
      await setDoc(doc(db, "aggregates", "a1"), { count: 1 });
      await setDoc(doc(db, "galleryPhotos", "hidden1"), {
        ownerUid: "guest-1",
        status: "ready",
        visible: false,
        slideshow: true,
      });
      await setDoc(doc(db, "staffAccess", "email:x@example.com"), { status: "pending" });
    });
  });

  const photographer = () =>
    testEnv
      .authenticatedContext("photog-1", { role: "photographer", email: "p@example.com" })
      .firestore();

  it("refuses replies, contacts, private events, song requests and aggregates", async () => {
    const db = photographer();
    await assertFails(getDoc(doc(db, "rsvps", "guest-1")));
    await assertFails(getDocs(collection(db, "rsvps")));
    await assertFails(getDoc(doc(db, "privateEvents", "e1")));
    await assertFails(getDocs(collection(db, "privateEvents")));
    await assertFails(getDoc(doc(db, "songRequests", "r1")));
    await assertFails(getDoc(doc(db, "aggregates", "a1")));
    await assertFails(getDoc(doc(db, "staffAccess", "email:x@example.com")));
  });

  it("refuses memories, other guests' concierge threads and the all-rooms chat query", async () => {
    const db = photographer();
    await assertFails(getDoc(doc(db, "memories", "m1")));
    await assertFails(getDocs(collection(db, "memories")));
    await assertFails(getDoc(doc(db, "chats", "dm_guest-1", "messages", "m2")));
    await assertFails(getDocs(collectionGroup(db, "messages")));
  });

  it("can query the slideshow but cannot read hidden stars", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "galleryPhotos", "starred1"), {
        ownerUid: "guest-1",
        status: "ready",
        visible: true,
        slideshow: true,
      });
    });
    const db = photographer();
    await assertSucceeds(
      getDocs(
        query(
          collection(db, "galleryPhotos"),
          where("slideshow", "==", true),
          where("visible", "==", true),
          where("status", "==", "ready")
        )
      )
    );
    // A starred photo the couple have since hidden stays shut.
    await assertFails(getDoc(doc(db, "galleryPhotos", "hidden1")));
    await assertFails(
      getDocs(query(collection(db, "galleryPhotos"), where("slideshow", "==", true)))
    );
  });

  it("is not a guest either: no votes, chat, memories or gallery reads", async () => {
    const db = photographer();
    await assertFails(
      setDoc(doc(db, "memories", "m9"), { ownerUid: "photog-1", text: "hi" })
    );
    await assertFails(
      setDoc(doc(db, "chats", "group", "messages", "x"), { authorUid: "photog-1", text: "hi" })
    );
    await assertFails(setDoc(doc(db, "pollVotes", "p1_photog-1"), { ownerUid: "photog-1" }));
    await assertFails(getDocs(collection(db, "galleryPhotos")));
  });

  it("can't write polls or the overlay", async () => {
    const db = photographer();
    await assertFails(setDoc(doc(db, "polls", "p1"), { question: "?" }));
    await assertFails(setDoc(doc(db, "config", "live"), { galleryOpen: true }));
  });

  it("leaves a coordinator's existing reads exactly as they were", async () => {
    const db = testEnv.authenticatedContext("coord-1", { role: "coordinator" }).firestore();
    await assertSucceeds(getDoc(doc(db, "rsvps", "guest-1")));
    await assertSucceeds(getDocs(collection(db, "rsvps")));
    await assertSucceeds(getDoc(doc(db, "privateEvents", "e1")));
    await assertSucceeds(getDoc(doc(db, "songRequests", "r1")));
    await assertSucceeds(getDoc(doc(db, "aggregates", "a1")));
    await assertSucceeds(getDocs(collectionGroup(db, "messages")));
    await assertFails(getDoc(doc(db, "memories", "m1")));
    await assertFails(setDoc(doc(db, "polls", "p1"), { question: "?" }));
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
 * The DJ is a lane at rank 0, not a rung on the ladder. Every rule that shows
 * guests' data uses isStaff() (rank >= 2), so the DJ gets the song queue and
 * nothing staff-side. These cases are what catch someone "simplifying"
 * isStaff() back to rank >= 1, or folding the DJ back onto the ladder.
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

/*
 * The DJ is often a guest helping out, so guest features stay on for a DJ
 * account unless config/live.djGuestFeatures is false (absent means on).
 */
describe("the dj role — guest features toggle", () => {
  const djDb = () => testEnv.authenticatedContext("dj-1", { role: "dj" }).firestore();

  async function setFlag(value: boolean | null) {
    await seed(async (db) => {
      if (value === null) await setDoc(doc(db, "config", "live"), {});
      else await setDoc(doc(db, "config", "live"), { djGuestFeatures: value });
    });
  }

  it("keeps the DJ's own guest RSVP readable while the flag is absent or on", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "rsvps", "dj-1"), { ownerUid: "dj-1", tier: "full" });
    });
    await assertSucceeds(getDoc(doc(djDb(), "rsvps", "dj-1")));
    await setFlag(true);
    await assertSucceeds(getDoc(doc(djDb(), "rsvps", "dj-1")));
  });

  it("drops the DJ's guest access once the couple switch it off — but not the song queue", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "rsvps", "dj-1"), { ownerUid: "dj-1", tier: "full" });
      await setDoc(doc(db, "songQueue", "reception_abc"), { title: "Tum Hi Ho" });
    });
    await setFlag(false);
    await assertFails(getDoc(doc(djDb(), "rsvps", "dj-1")));
    await assertSucceeds(getDocs(collection(djDb(), "songQueue")));
  });

  it("never touches a guest without a role", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "rsvps", "guest-1"), { ownerUid: "guest-1", tier: "full" });
    });
    await setFlag(false);
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    await assertSucceeds(getDoc(doc(guestDb, "rsvps", "guest-1")));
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

describe("face search collections", () => {
  const SEALED = [
    "faceSearchConsents",
    "faceMatches",
    "faceSearchState",
    "faceSearchQuota",
    "faceSearchLog",
    "galleryRetention",
    "galleryFaces",
    "faceDeletionQueue",
    "_fakeFaceIndex",
    "_fakeFaceAges",
    "_fakeFaceFaults",
    "_fakeFaceCalls",
  ];

  beforeEach(async () => {
    await seed(async (db) => {
      for (const name of SEALED) await setDoc(doc(db, name, "guest-1"), { a: 1 });
    });
  });

  /**
   * A guest who could write their own consent or quota row could skip the
   * consent screen or their rate limit; face ids are biometric pointers.
   * functions/src/faceSearch.ts is the only reader and writer.
   */
  it("are sealed to everyone, admin and the row's own guest included", async () => {
    const guestDb = testEnv.authenticatedContext("guest-1").firestore();
    const adminDb = testEnv.authenticatedContext("admin-1", { role: "admin" }).firestore();
    for (const name of SEALED) {
      for (const db of [guestDb, adminDb]) {
        await assertFails(getDoc(doc(db, name, "guest-1")));
        await assertFails(getDocs(collection(db, name)));
        await assertFails(setDoc(doc(db, name, "guest-1"), { a: 2 }));
        await assertFails(updateDoc(doc(db, name, "guest-1"), { a: 2 }));
        await assertFails(deleteDoc(doc(db, name, "guest-1")));
      }
    }
  });

  /** faceMatches says which opted-in guest appears in which photo; a client
   * that could read it could look anyone up, and one that could write it
   * could put a stranger's photos in a guest's "photos of you". Couple and
   * coordinator are no exception. */
  it("keeps faceMatches closed to every role, for read, list and write", async () => {
    const contexts = [
      testEnv.unauthenticatedContext(),
      testEnv.authenticatedContext("guest-2"),
      testEnv.authenticatedContext("coord-1", { role: "coordinator" }),
      testEnv.authenticatedContext("couple-1", { role: "couple" }),
      testEnv.authenticatedContext("admin-1", { role: "admin" }),
    ];
    for (const ctx of contexts) {
      const db = ctx.firestore();
      await assertFails(getDoc(doc(db, "faceMatches", "guest-1")));
      await assertFails(getDocs(collection(db, "faceMatches")));
      await assertFails(setDoc(doc(db, "faceMatches", "p1_guest-2"), { uid: "guest-2", photoId: "p1", similarity: 99 }));
      await assertFails(updateDoc(doc(db, "faceMatches", "guest-1"), { similarity: 99 }));
      await assertFails(deleteDoc(doc(db, "faceMatches", "guest-1")));
    }
  });
});

describe("push notification collections", () => {
  const SEALED = ["pushSubscriptions", "notificationLog", "_fakePushOutbox"];

  beforeEach(async () => {
    await seed(async (db) => {
      for (const name of SEALED) {
        await setDoc(doc(db, name, "guest-1"), {
          tokens: ["fcm-token-guest-1"],
          prefs: { polls: true, songs: true, photos: false },
          locale: "en",
        });
      }
    });
  });

  /**
   * Whoever holds an FCM token can push to that phone, so tokens must never
   * sit anywhere a client can read — the guest's own row included. Only
   * savePushSubscription / removePushSubscription write here.
   */
  it("are sealed to every role, the row's own guest and anonymous sessions included", async () => {
    const contexts = [
      testEnv.unauthenticatedContext(),
      testEnv.authenticatedContext("guest-1"),
      testEnv.authenticatedContext("guest-1", { firebase: { sign_in_provider: "anonymous" } }),
      testEnv.authenticatedContext("coord-1", { role: "coordinator" }),
      testEnv.authenticatedContext("couple-1", { role: "couple" }),
      testEnv.authenticatedContext("admin-1", { role: "admin" }),
    ];
    for (const ctx of contexts) {
      const db = ctx.firestore();
      for (const name of SEALED) {
        await assertFails(getDoc(doc(db, name, "guest-1")));
        await assertFails(getDocs(collection(db, name)));
        await assertFails(setDoc(doc(db, name, "guest-1"), { tokens: ["mine"] }));
        await assertFails(setDoc(doc(db, name, "someone-new"), { tokens: ["mine"] }));
        await assertFails(updateDoc(doc(db, name, "guest-1"), { locale: "hi" }));
        await assertFails(deleteDoc(doc(db, name, "guest-1")));
      }
    }
  });
});

// ---- Photographers' relay keys (functions/src/relayKeys.ts) ----------------

describe("relayKeys/{keyId} — photographers' laptop keys", () => {
  /**
   * The rows hold only a hash, but a client that could write one could mint
   * itself a key for any photographer, or un-revoke a stolen one. The admin
   * callables are the only way in, so admin is refused here like everyone else.
   */
  it("is sealed to every role, admin included, for get, list and every write", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "relayKeys", "key-1"), {
        photographer: "anil",
        keyHash: "0".repeat(64),
        createdAt: new Date(),
        createdBy: "admin-1",
        revokedAt: new Date(),
        lastUsedAt: null,
      });
    });
    const contexts = [
      testEnv.unauthenticatedContext(),
      testEnv.authenticatedContext("guest-1"),
      testEnv.authenticatedContext("photog-1", { role: "photographer", cameras: ["anil"] }),
      testEnv.authenticatedContext("coord-1", { role: "coordinator" }),
      testEnv.authenticatedContext("couple-1", { role: "couple" }),
      testEnv.authenticatedContext("admin-1", { role: "admin" }),
    ];
    for (const ctx of contexts) {
      const db = ctx.firestore();
      await assertFails(getDoc(doc(db, "relayKeys", "key-1")));
      await assertFails(getDocs(collection(db, "relayKeys")));
      await assertFails(setDoc(doc(db, "relayKeys", "key-2"), { photographer: "anil", keyHash: "x", revokedAt: null }));
      await assertFails(updateDoc(doc(db, "relayKeys", "key-1"), { revokedAt: null }));
      await assertFails(deleteDoc(doc(db, "relayKeys", "key-1")));
    }
  });
});

describe("photographerInvites/{inviteId} private links", () => {
  it("is sealed to every role, admin included, for get, list and every write", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "photographerInvites", "invite-1"), {
        camera: "anil",
        codeHash: "0".repeat(64),
        createdAt: new Date(),
        createdBy: "admin-1",
        revokedAt: new Date(),
        claimedAt: null,
      });
    });
    const contexts = [
      testEnv.unauthenticatedContext(),
      testEnv.authenticatedContext("guest-1"),
      testEnv.authenticatedContext("dj-1", { role: "dj" }),
      testEnv.authenticatedContext("photog-1", { role: "photographer", cameras: ["anil"] }),
      testEnv.authenticatedContext("coord-1", { role: "coordinator" }),
      testEnv.authenticatedContext("couple-1", { role: "couple" }),
      testEnv.authenticatedContext("admin-1", { role: "admin" }),
    ];
    for (const ctx of contexts) {
      const db = ctx.firestore();
      await assertFails(getDoc(doc(db, "photographerInvites", "invite-1")));
      await assertFails(getDocs(collection(db, "photographerInvites")));
      await assertFails(setDoc(doc(db, "photographerInvites", "invite-2"), { camera: "anil", codeHash: "x", revokedAt: null }));
      await assertFails(updateDoc(doc(db, "photographerInvites", "invite-1"), { revokedAt: null }));
      await assertFails(deleteDoc(doc(db, "photographerInvites", "invite-1")));
    }
  });
});

// ---- Gallery extras (docs/face-search/Gallery_Extras.md) -------------------
// Kept in this file rather than their own: every suite here clears the one
// emulator database before each case, and a second file running in parallel
// would have its seed wiped mid-test.

describe("galleryEvents/{id} — the gallery activity log", () => {
  const event = (uid: string, extra: Record<string, unknown> = {}) => ({
    uid,
    kind: "download",
    photoId: "photo-0001",
    meta: { size: "web" },
    createdAt: serverTimestamp(),
    ...extra,
  });
  const guestDb = (uid = "guest-1") => testEnv.authenticatedContext(uid).firestore();

  it("lets a signed-in guest append their own well-formed event", async () => {
    const db = guestDb();
    await assertSucceeds(addDoc(collection(db, "galleryEvents"), event("guest-1")));
    await assertSucceeds(
      addDoc(collection(db, "galleryEvents"), event("guest-1", { kind: "qr_open", photoId: null, meta: { src: "qr" } }))
    );
    await assertSucceeds(
      addDoc(collection(db, "galleryEvents"), { uid: "guest-1", kind: "gallery_open", createdAt: serverTimestamp() })
    );
  });

  it("refuses an event signed with someone else's uid, or signed out", async () => {
    await assertFails(addDoc(collection(guestDb(), "galleryEvents"), event("guest-2")));
    const anon = testEnv.unauthenticatedContext().firestore();
    await assertFails(addDoc(collection(anon, "galleryEvents"), event("guest-1")));
  });

  it("refuses an unknown kind, a client clock, extra keys or a fat meta", async () => {
    const db = guestDb();
    const add = (data: Record<string, unknown>) => addDoc(collection(db, "galleryEvents"), data);
    await assertFails(add(event("guest-1", { kind: "selfie" })));
    await assertFails(add(event("guest-1", { createdAt: Timestamp.fromMillis(0) })));
    await assertFails(add(event("guest-1", { userAgent: "Mozilla/5.0" })));
    await assertFails(add(event("guest-1", { meta: { size: "web", ip: "10.0.0.1" } })));
    await assertFails(add(event("guest-1", { meta: { src: "x".repeat(200) } })));
    await assertFails(add(event("guest-1", { photoId: "../../etc" })));
  });

  it("refuses a client claiming a full-size download (the server logs those)", async () => {
    await assertFails(
      addDoc(collection(guestDb(), "galleryEvents"), event("guest-1", { meta: { size: "original" } }))
    );
  });

  it("is append-only and unreadable from any client, admin included", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "galleryEvents", "e1"), { uid: "guest-1", kind: "view", createdAt: Timestamp.now() });
    });
    const owner = guestDb();
    await assertFails(getDoc(doc(owner, "galleryEvents", "e1")));
    await assertFails(updateDoc(doc(owner, "galleryEvents", "e1"), { kind: "download" }));
    await assertFails(deleteDoc(doc(owner, "galleryEvents", "e1")));
    const admin = testEnv.authenticatedContext("admin-1", { role: "admin" }).firestore();
    await assertFails(getDocs(collection(admin, "galleryEvents")));
  });
});

describe("galleryFavourites/{uid_photoId} — a guest's hearts", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "galleryPhotos", "shown-0001"), { ownerUid: "guest-9", status: "ready", visible: true });
      await setDoc(doc(db, "galleryPhotos", "hidden-0001"), { ownerUid: "guest-9", status: "ready", visible: false });
      await setDoc(doc(db, "galleryPhotos", "busy-00001"), { ownerUid: "guest-9", status: "processing", visible: true });
    });
  });
  const heart = (uid: string, photoId: string) => ({ uid, photoId, createdAt: serverTimestamp() });

  it("lets a guest heart a visible, ready photo, read it back and remove it", async () => {
    const db = testEnv.authenticatedContext("guest-1").firestore();
    const ref = doc(db, "galleryFavourites", "guest-1_shown-0001");
    await assertSucceeds(setDoc(ref, heart("guest-1", "shown-0001")));
    await assertSucceeds(getDoc(ref));
    await assertSucceeds(
      getDocs(query(collection(db, "galleryFavourites"), where("uid", "==", "guest-1")))
    );
    await assertSucceeds(deleteDoc(ref));
  });

  it("refuses a heart on a hidden, unprocessed or missing photo", async () => {
    const db = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(setDoc(doc(db, "galleryFavourites", "guest-1_hidden-0001"), heart("guest-1", "hidden-0001")));
    await assertFails(setDoc(doc(db, "galleryFavourites", "guest-1_busy-00001"), heart("guest-1", "busy-00001")));
    await assertFails(setDoc(doc(db, "galleryFavourites", "guest-1_nothing-001"), heart("guest-1", "nothing-001")));
  });

  it("refuses a heart filed under another guest, or under the wrong id", async () => {
    const db = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(setDoc(doc(db, "galleryFavourites", "guest-2_shown-0001"), heart("guest-2", "shown-0001")));
    await assertFails(setDoc(doc(db, "galleryFavourites", "anything"), heart("guest-1", "shown-0001")));
    await assertFails(
      setDoc(doc(db, "galleryFavourites", "guest-1_shown-0001"), { ...heart("guest-1", "shown-0001"), note: "x" })
    );
  });

  it("keeps hearts private: no reading, listing or deleting someone else's", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "galleryFavourites", "guest-2_shown-0001"), {
        uid: "guest-2",
        photoId: "shown-0001",
        createdAt: Timestamp.now(),
      });
    });
    const db = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(getDoc(doc(db, "galleryFavourites", "guest-2_shown-0001")));
    await assertFails(getDocs(collection(db, "galleryFavourites")));
    await assertFails(deleteDoc(doc(db, "galleryFavourites", "guest-2_shown-0001")));
    await assertFails(
      updateDoc(doc(testEnv.authenticatedContext("guest-2").firestore(), "galleryFavourites", "guest-2_shown-0001"), {
        photoId: "hidden-0001",
      })
    );
  });
});

describe("galleryCredits/{uid} — the name on a guest's photos", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "galleryCredits/guest-a"), { name: "Asha" });
    });
  });

  it("lets a guest read their own, and nobody else's", async () => {
    const own = testEnv.authenticatedContext("guest-a").firestore();
    await assertSucceeds(getDoc(doc(own, "galleryCredits/guest-a")));
    const other = testEnv.authenticatedContext("guest-b").firestore();
    await assertFails(getDoc(doc(other, "galleryCredits/guest-a")));
    const signedOut = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(signedOut, "galleryCredits/guest-a")));
  });

  it("refuses listing and every direct write, admin included", async () => {
    const own = testEnv.authenticatedContext("guest-a").firestore();
    await assertFails(getDocs(collection(own, "galleryCredits")));
    await assertFails(setDoc(doc(own, "galleryCredits/guest-a"), { name: "Someone else" }));
    await assertFails(deleteDoc(doc(own, "galleryCredits/guest-a")));
    const admin = testEnv.authenticatedContext("boss", { role: "admin" }).firestore();
    await assertFails(setDoc(doc(admin, "galleryCredits/guest-a"), { name: "x" }));
  });
});
