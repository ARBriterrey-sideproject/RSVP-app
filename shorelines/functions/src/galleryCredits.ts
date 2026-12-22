/**
 * Photo credits: "by Andhan" under every gallery photo.
 *
 * A guest picks the name once, the first time they share (prefilled from their
 * RSVP, editable). It lives in `galleryCredits/{uid}` and is copied onto each
 * photo as `credit` when the photo is processed, so the guest feed never
 * needs a second read. Changing the name rewrites the credit on every photo
 * that guest has shared.
 *
 * Official photographers' credits come from `officialPhotographers/{slug}`
 * `.displayName`, set by the couple on the review screen, falling back to the
 * slug.
 *
 * The credits also feed the couple's hidden leaderboard (whose photos got the
 * most hearts — galleryActivity.ts). Guests never see that ranking.
 *
 * This reverses decision D6 of docs/Single_Gallery_Plan.md ("no uploader
 * names") at the user's request, 9 Dec 2026.
 */

import { FieldValue } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { ENFORCE_APP_CHECK, REGION, assert, db, rejectPhotographer } from "./shared";

export const MAX_CREDIT_LENGTH = 40;
const OFFICIAL_PREFIX = "official-";

/**
 * A name fit to print under a photo: trimmed, single-spaced, no control or
 * formatting characters (which could reorder the line around it), 1–40
 * characters. Null if nothing usable is left.
 */
export function cleanCredit(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .normalize("NFC")
    // Cc (controls) and Cf (format: bidi overrides, zero-width joiners at the edges).
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return [...cleaned].length <= MAX_CREDIT_LENGTH ? cleaned : null;
}

/** The credit to stamp on a new photo from this uploader, or null. */
export async function creditFor(
  ownerUid: string,
  official: { photographer: string } | null
): Promise<string | null> {
  if (official) {
    const snap = await db.collection("officialPhotographers").doc(official.photographer).get();
    return cleanCredit(snap.get("displayName")) ?? official.photographer;
  }
  if (ownerUid.startsWith(OFFICIAL_PREFIX)) return null;
  const snap = await db.collection("galleryCredits").doc(ownerUid).get();
  return cleanCredit(snap.get("name"));
}

/**
 * Sets (or, with an empty name, removes) the caller's credit, and rewrites it
 * on every photo they've shared. Any signed-in guest, anonymous included —
 * sharing photos doesn't need a verified number, so naming them can't either.
 */
export const setGalleryCredit = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "Sign in first.");
    rejectPhotographer(request.auth);
    const { name } = (request.data ?? {}) as { name?: unknown };
    assert(typeof name === "string", "name is required");
    const credit = (name as string).trim() === "" ? null : cleanCredit(name);
    assert(
      (name as string).trim() === "" || credit !== null,
      `A name of up to ${MAX_CREDIT_LENGTH} characters, please.`
    );

    const ref = db.collection("galleryCredits").doc(uid);
    if (credit) {
      await ref.set({ name: credit, updatedAt: FieldValue.serverTimestamp() });
    } else {
      await ref.delete();
    }

    // At most 500 photos per guest (the upload cap), so one pass of batches.
    const photos = await db.collection("galleryPhotos").where("ownerUid", "==", uid).get();
    for (let i = 0; i < photos.docs.length; i += 400) {
      const batch = db.batch();
      for (const doc of photos.docs.slice(i, i + 400)) {
        batch.update(doc.ref, { credit: credit ?? FieldValue.delete() });
      }
      await batch.commit();
    }
    return { name: credit, photos: photos.size };
  }
);
