import { FieldValue } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import {
  assert,
  db,
  ENFORCE_APP_CHECK,
  REGION,
  rejectDjIfGuestOff,
  rejectPhotographer,
} from "./shared";

/** Mirrored by FEEDBACK_COMMENT_MAX in src/lib/feedback.ts. */
const COMMENT_MAX = 1000;

/**
 * What a guest thought of the app, asked on Today once the wedding is over.
 *
 * One document per uid, so sending again edits the first answer instead of
 * adding a second one and tilting the average. Not the same thing as
 * `memories`, which is a private note to the couple about their wedding: this
 * is about the app, and the couple and ARBriterrey both read it.
 */
export const submitFeedback = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "Open the app before sending feedback.");
    rejectPhotographer(request.auth);
    await rejectDjIfGuestOff(request.auth);

    const { rating, comment } = (request.data ?? {}) as Record<string, unknown>;
    assert(
      typeof rating === "number" && Number.isInteger(rating) && rating >= 1 && rating <= 5,
      "rating must be a whole number from 1 to 5"
    );
    assert(
      comment === undefined || comment === null || typeof comment === "string",
      "comment must be a string"
    );
    const trimmed = typeof comment === "string" ? comment.trim() : "";
    assert(trimmed.length <= COMMENT_MAX, `comment must be ${COMMENT_MAX} characters or fewer`);

    const ref = db.collection("feedback").doc(uid);
    await db.runTransaction(async (tx) => {
      const existing = await tx.get(ref);
      tx.set(ref, {
        ownerUid: uid,
        rating,
        comment: trimmed || null,
        createdAt: existing.get("createdAt") ?? FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    });
    return { ok: true };
  }
);
