import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import { assertFails, assertSucceeds, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { collection, doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, Timestamp, type Firestore } from "firebase/firestore";
import { makeFirestoreTestEnv } from "./env";

/**
 * termsAcceptances/{uid} — the record that a guest ticked "I accept the terms"
 * on /photos. Written only by the acceptEventTerms callable. The owner may read
 * their own doc (so the toggle can restore itself on a new device), nobody may
 * list, and nobody — admin included — may write from a client.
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
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore() as unknown as Firestore;
    await setDoc(doc(db, "termsAcceptances", "guest-1"), {
      version: 1,
      acceptedAt: Timestamp.now(),
    });
  });
});

describe("termsAcceptances/{uid}", () => {
  it("lets the owner read their own acceptance", async () => {
    const db = testEnv.authenticatedContext("guest-1").firestore();
    await assertSucceeds(getDoc(doc(db, "termsAcceptances", "guest-1")));
  });

  it("lets an anonymous-provider owner read their own acceptance", async () => {
    const db = testEnv
      .authenticatedContext("guest-1", { firebase: { sign_in_provider: "anonymous" } })
      .firestore();
    await assertSucceeds(getDoc(doc(db, "termsAcceptances", "guest-1")));
  });

  it("refuses another guest reading it", async () => {
    const db = testEnv.authenticatedContext("guest-2").firestore();
    await assertFails(getDoc(doc(db, "termsAcceptances", "guest-1")));
  });

  it("refuses an unauthenticated read", async () => {
    const db = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(db, "termsAcceptances", "guest-1")));
  });

  it("refuses staff reading another guest's acceptance (owner only)", async () => {
    const db = testEnv.authenticatedContext("admin-1", { role: "admin" }).firestore();
    await assertFails(getDoc(doc(db, "termsAcceptances", "guest-1")));
  });

  it("refuses listing the collection, even for admin", async () => {
    const guest = testEnv.authenticatedContext("guest-1").firestore();
    await assertFails(getDocs(collection(guest, "termsAcceptances")));
    const admin = testEnv.authenticatedContext("admin-1", { role: "admin" }).firestore();
    await assertFails(getDocs(collection(admin, "termsAcceptances")));
  });

  it("refuses an owner writing their own acceptance directly", async () => {
    const db = testEnv.authenticatedContext("guest-3").firestore();
    await assertFails(
      setDoc(doc(db, "termsAcceptances", "guest-3"), { version: 1, acceptedAt: Timestamp.now() })
    );
    await assertFails(updateDoc(doc(db, "termsAcceptances", "guest-1"), { version: 2 }));
    await assertFails(deleteDoc(doc(db, "termsAcceptances", "guest-1")));
  });

  it("refuses writes from couple and admin too", async () => {
    for (const role of ["couple", "admin"]) {
      const db = testEnv.authenticatedContext(`${role}-1`, { role }).firestore();
      await assertFails(
        setDoc(doc(db, "termsAcceptances", `${role}-1`), { version: 1, acceptedAt: Timestamp.now() })
      );
      await assertFails(updateDoc(doc(db, "termsAcceptances", "guest-1"), { version: 2 }));
      await assertFails(deleteDoc(doc(db, "termsAcceptances", "guest-1")));
    }
  });
});
