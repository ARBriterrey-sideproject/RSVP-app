import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import {
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { ref, uploadBytes, getBytes, deleteObject } from "firebase/storage";
import { makeFirestoreTestEnv, makeStorageTestEnv } from "./env";
import { doc, setDoc, deleteDoc } from "firebase/firestore";

/**
 * storage.rules, end to end — mirrors firestore.test.ts. `roleRank()` here is
 * a duplicate of the Firestore one (see the rules file's own comment), so
 * these cases exist to catch the day the two copies drift.
 */

let testEnv: RulesTestEnvironment;

const SMALL_IMAGE = new Uint8Array([1, 2, 3, 4]);
const SMALL_AUDIO = new Uint8Array([5, 6, 7, 8]);
const OVER_15MB = new Uint8Array(15 * 1024 * 1024 + 1);
const OVER_25MB = new Uint8Array(25 * 1024 * 1024 + 1);

beforeAll(async () => {
  testEnv = await makeStorageTestEnv();
});

afterAll(async () => {
  await testEnv.cleanup();
});

beforeEach(async () => {
  await testEnv.clearStorage();
});

describe("gallery/{ownerUid}/{photoId} — the single wedding gallery", () => {
  // A fresh id per test: the functions emulator's trigger also reacts to these
  // uploads, so no test should depend on another's object being gone.
  let PHOTO_ID = "";
  let seq = 0;
  beforeEach(() => {
    seq += 1;
    PHOTO_ID = `rules${Date.now().toString(36)}-${seq}`;
  });

  it("lets a guest upload an image under their own uid", async () => {
    const guest = testEnv.authenticatedContext("guest-1").storage();
    await assertSucceeds(
      uploadBytes(ref(guest, `gallery/guest-1/${PHOTO_ID}`), SMALL_IMAGE, { contentType: "image/jpeg" })
    );
  });

  it("refuses another uid's folder, a signed-out visitor, a non-image and an oversized file", async () => {
    const guest = testEnv.authenticatedContext("guest-1").storage();
    await assertFails(
      uploadBytes(ref(guest, `gallery/guest-2/${PHOTO_ID}`), SMALL_IMAGE, { contentType: "image/jpeg" })
    );
    const anon = testEnv.unauthenticatedContext().storage();
    await assertFails(
      uploadBytes(ref(anon, `gallery/guest-1/${PHOTO_ID}`), SMALL_IMAGE, { contentType: "image/jpeg" })
    );
    await assertFails(
      uploadBytes(ref(guest, `gallery/guest-1/${PHOTO_ID}`), SMALL_AUDIO, { contentType: "audio/mpeg" })
    );
    await assertFails(
      uploadBytes(ref(guest, `gallery/guest-1/${PHOTO_ID}`), OVER_25MB, { contentType: "image/jpeg" })
    );
  });

  it("accepts a file between 15 and 25 MB, which the old per-event path refused", async () => {
    const guest = testEnv.authenticatedContext("guest-1").storage();
    await assertSucceeds(
      uploadBytes(ref(guest, `gallery/guest-1/${PHOTO_ID}`), OVER_15MB, { contentType: "image/jpeg" })
    );
  });

  it("refuses a malformed photo id", async () => {
    const guest = testEnv.authenticatedContext("guest-1").storage();
    await assertFails(
      uploadBytes(ref(guest, "gallery/guest-1/short"), SMALL_IMAGE, { contentType: "image/jpeg" })
    );
    await assertFails(
      uploadBytes(ref(guest, "gallery/guest-1/has.dots.in.it"), SMALL_IMAGE, { contentType: "image/jpeg" })
    );
  });

  it("is create-only: an uploaded photo can't be overwritten or deleted by its owner", async () => {
    const guest = testEnv.authenticatedContext("guest-1").storage();
    await assertSucceeds(
      uploadBytes(ref(guest, `gallery/guest-1/${PHOTO_ID}`), SMALL_IMAGE, { contentType: "image/jpeg" })
    );
    await assertFails(
      uploadBytes(ref(guest, `gallery/guest-1/${PHOTO_ID}`), SMALL_IMAGE, { contentType: "image/jpeg" })
    );
    await assertFails(deleteObject(ref(guest, `gallery/guest-1/${PHOTO_ID}`)));
  });

  it("lets only the couple read an original", async () => {
    const guest = testEnv.authenticatedContext("guest-1").storage();
    await assertSucceeds(
      uploadBytes(ref(guest, `gallery/guest-1/${PHOTO_ID}`), SMALL_IMAGE, { contentType: "image/jpeg" })
    );
    await assertFails(getBytes(ref(guest, `gallery/guest-1/${PHOTO_ID}`)));
    const coordinator = testEnv.authenticatedContext("coord-1", { role: "coordinator" }).storage();
    await assertFails(getBytes(ref(coordinator, `gallery/guest-1/${PHOTO_ID}`)));
    const photographer = testEnv.authenticatedContext("photog-1", { role: "photographer" }).storage();
    await assertFails(getBytes(ref(photographer, `gallery/guest-1/${PHOTO_ID}`)));
    const couple = testEnv.authenticatedContext("couple-1", { role: "couple" }).storage();
    await assertSucceeds(getBytes(ref(couple, `gallery/guest-1/${PHOTO_ID}`)));
  });

  it("closes gallery-derived/ to every client — copies are served by token URL only", async () => {
    const couple = testEnv.authenticatedContext("couple-1", { role: "couple" }).storage();
    await assertFails(
      uploadBytes(ref(couple, `gallery-derived/${PHOTO_ID}/display.jpg`), SMALL_IMAGE, { contentType: "image/jpeg" })
    );
    await assertFails(getBytes(ref(couple, `gallery-derived/${PHOTO_ID}/display.jpg`)));
  });
});

describe("official photographers — official-proxies/ and official- gallery folders", () => {
  it("closes official-proxies/ to every client — previews are served by token URL only", async () => {
    for (const role of ["admin", "couple", "photographer"]) {
      const db = testEnv.authenticatedContext(`${role}-1`, { role }).storage();
      await assertFails(getBytes(ref(db, "official-proxies/abc.jpg")));
      await assertFails(
        uploadBytes(ref(db, "official-proxies/abc.jpg"), SMALL_IMAGE, { contentType: "image/jpeg" })
      );
    }
  });

  it("refuses a client writing into an official- gallery folder, even under its own uid", async () => {
    // Only reachable with a uid that starts official-, which Firebase Auth
    // never issues — the rule is there in case one ever is.
    const sneaky = testEnv.authenticatedContext("official-photog1").storage();
    await assertFails(
      uploadBytes(ref(sneaky, "gallery/official-photog1/abcdefgh1234"), SMALL_IMAGE, {
        contentType: "image/jpeg",
      })
    );
  });
});

describe("memories/{ownerUid}/{fileId} — voice notes", () => {
  it("lets a guest write only under their own uid, and refuses read-back", async () => {
    const ownerStorage = testEnv.authenticatedContext("guest-1").storage();
    await assertSucceeds(
      uploadBytes(ref(ownerStorage, "memories/guest-1/note.m4a"), SMALL_AUDIO, {
        contentType: "audio/mp4",
      })
    );

    await assertFails(
      uploadBytes(ref(ownerStorage, "memories/guest-2/note.m4a"), SMALL_AUDIO, {
        contentType: "audio/mp4",
      })
    );

    await assertFails(getBytes(ref(ownerStorage, "memories/guest-1/note.m4a")));
  });

  it("refuses an oversized or non-audio upload", async () => {
    const ownerStorage = testEnv.authenticatedContext("guest-1").storage();
    await assertFails(
      uploadBytes(ref(ownerStorage, "memories/guest-1/big.m4a"), OVER_25MB, {
        contentType: "audio/mp4",
      })
    );
    await assertFails(
      uploadBytes(ref(ownerStorage, "memories/guest-1/note.txt"), SMALL_AUDIO, {
        contentType: "text/plain",
      })
    );
  });

  it("is readable only by the couple, not by a coordinator or the guest who wrote it", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await uploadBytes(
        ref(ctx.storage(), "memories/guest-1/note.m4a"),
        SMALL_AUDIO,
        { contentType: "audio/mp4" }
      );
    });

    const guestStorage = testEnv.authenticatedContext("guest-1").storage();
    await assertFails(getBytes(ref(guestStorage, "memories/guest-1/note.m4a")));

    const coordinatorStorage = testEnv
      .authenticatedContext("coordinator-1", { role: "coordinator" })
      .storage();
    await assertFails(getBytes(ref(coordinatorStorage, "memories/guest-1/note.m4a")));

    const coupleStorage = testEnv
      .authenticatedContext("couple-1", { role: "couple" })
      .storage();
    await assertSucceeds(getBytes(ref(coupleStorage, "memories/guest-1/note.m4a")));
  });
});

describe("catch-all", () => {
  it("denies read and write on any unmatched path, even for the couple", async () => {
    const coupleStorage = testEnv
      .authenticatedContext("couple-1", { role: "couple" })
      .storage();
    await assertFails(getBytes(ref(coupleStorage, "somewhere/else.txt")));
    await assertFails(
      uploadBytes(ref(coupleStorage, "somewhere/else.txt"), SMALL_IMAGE)
    );
  });
});

describe("the dj role", () => {
  it("can't read guests' photos or voice-note memories", async () => {
    const guest = testEnv.authenticatedContext("guest-1").storage();
    await assertSucceeds(
      uploadBytes(ref(guest, "gallery/guest-1/djtest-photo-01"), SMALL_IMAGE, {
        contentType: "image/jpeg",
      })
    );
    await assertSucceeds(
      uploadBytes(ref(guest, "memories/guest-1/v1.webm"), SMALL_AUDIO, {
        contentType: "audio/webm",
      })
    );

    const dj = testEnv.authenticatedContext("dj-1", { role: "dj" }).storage();
    await assertFails(getBytes(ref(dj, "gallery/guest-1/djtest-photo-01")));
    await assertFails(getBytes(ref(dj, "memories/guest-1/v1.webm")));
    await assertFails(deleteObject(ref(dj, "gallery/guest-1/djtest-photo-01")));
  });
});

/*
 * storage.rules reads config/live.djGuestFeatures across services, so the
 * flag is seeded into the Firestore emulator rather than this env.
 */
describe("the dj role — guest features toggle", () => {
  async function setFlag(value: boolean | null) {
    const fsEnv = await makeFirestoreTestEnv();
    await fsEnv.withSecurityRulesDisabled(async (ctx) => {
      const ref = doc(ctx.firestore(), "config", "live");
      if (value === null) await deleteDoc(ref);
      else await setDoc(ref, { djGuestFeatures: value });
    });
    await fsEnv.cleanup();
  }

  afterAll(() => setFlag(null));

  it("lets a DJ upload their own photo until the couple switch guest features off", async () => {
    const dj = testEnv.authenticatedContext("dj-1", { role: "dj" }).storage();
    // The gallery path is create-only, so each attempt needs its own photo id.
    let n = 0;
    const upload = () =>
      uploadBytes(ref(dj, `gallery/dj-1/djtest-upload-${n++}`), SMALL_IMAGE, { contentType: "image/jpeg" });

    await setFlag(null);
    await assertSucceeds(upload());

    await setFlag(false);
    await assertFails(upload());

    await setFlag(true);
    await assertSucceeds(upload());
  });
});
