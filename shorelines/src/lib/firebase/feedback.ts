/**
 * Guests' feedback on the app, one entry per guest, keyed by their uid.
 *
 * Writing goes through the `submitFeedback` callable only. Reading is direct:
 * the rules let a guest `get` their own entry and the couple `list` them all.
 */

import {
  collection,
  doc,
  getDoc,
  getDocs,
  orderBy,
  query,
  type DocumentData,
} from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { getFirebase } from "./client";
import { ensureGuestSession } from "./guestSession";

export interface Feedback {
  rating: number;
  comment: string;
}

export interface FeedbackEntry extends Feedback {
  id: string;
  updatedAt: Date | null;
}

function toFeedback(data: DocumentData): Feedback {
  return {
    rating: typeof data.rating === "number" ? data.rating : 0,
    comment: typeof data.comment === "string" ? data.comment : "",
  };
}

/** Sending again replaces what this guest sent before. */
export async function submitFeedback(feedback: Feedback): Promise<void> {
  const { auth, functions } = getFirebase();
  await ensureGuestSession(auth);
  await httpsCallable<Feedback, { ok: true }>(functions, "submitFeedback")(feedback);
}

export async function getMyFeedback(uid: string): Promise<Feedback | null> {
  const { db } = getFirebase();
  const snap = await getDoc(doc(db, "feedback", uid));
  return snap.exists() ? toFeedback(snap.data()) : null;
}

/** Couple rank and above; the rules refuse everyone else. */
export async function listFeedback(): Promise<FeedbackEntry[]> {
  const { db } = getFirebase();
  const snap = await getDocs(
    query(collection(db, "feedback"), orderBy("updatedAt", "desc"))
  );
  return snap.docs.map((entry) => {
    const data = entry.data();
    return {
      id: entry.id,
      ...toFeedback(data),
      updatedAt: data.updatedAt?.toDate?.() ?? null,
    };
  });
}
