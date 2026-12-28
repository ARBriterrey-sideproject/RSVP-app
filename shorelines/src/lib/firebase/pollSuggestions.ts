import {
  collection,
  limit,
  orderBy,
  query,
  where,
  type Firestore,
  type QueryDocumentSnapshot,
  type Timestamp,
} from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { getFirebase } from "./client";
import type { EventId } from "@/content/schema";

/*
 * Guest-suggested polls. A guest can't write a poll, only suggest one; staff
 * add it (as an ordinary scheduled poll) or decline it from the Polls panel.
 * See "Guest poll suggestions" in functions/src/index.ts.
 */

/* Mirrors the limits in functions/src/index.ts. Keep the two in sync. */
export const MAX_POLL_QUESTION_LEN = 200;
export const MAX_POLL_OPTION_LEN = 80;
export const MIN_POLL_OPTIONS = 2;
export const MAX_POLL_OPTIONS = 4;

export type PollSuggestionStatus = "pending" | "approved" | "declined";

export interface PollSuggestion {
  id: string;
  question: string;
  options: string[];
  eventId: EventId;
  authorUid: string;
  /** From the guest's RSVP (or Google name). Staff only see it. */
  authorName: string | null;
  status: PollSuggestionStatus;
  pollId: string | null;
  createdAt: Timestamp | null;
}

export function pollSuggestionFromDoc(docSnap: QueryDocumentSnapshot): PollSuggestion {
  const data = docSnap.data();
  return {
    id: docSnap.id,
    question: data.question ?? "",
    options: Array.isArray(data.options) ? data.options : [],
    eventId: data.eventId,
    authorUid: data.authorUid,
    authorName: data.authorName ?? null,
    status: data.status ?? "pending",
    pollId: data.pollId ?? null,
    createdAt: data.createdAt ?? null,
  };
}

/**
 * The signed-in guest's own suggestions. No `orderBy`: with the equality
 * filter that would need a composite index. Sort client-side.
 */
export function mySuggestionsQuery(db: Firestore, uid: string) {
  return query(collection(db, "pollSuggestions"), where("authorUid", "==", uid));
}

/** Staff: the queue, newest first. Status is filtered client-side (no composite index). */
export function suggestionsQuery(db: Firestore) {
  return query(collection(db, "pollSuggestions"), orderBy("createdAt", "desc"), limit(200));
}

export async function suggestPoll(
  question: string,
  options: string[],
  eventId: EventId
): Promise<string> {
  const { functions } = getFirebase();
  const result = await httpsCallable<
    { question: string; options: string[]; eventId: string },
    { id: string }
  >(functions, "suggestPoll")({ question, options, eventId });
  return result.data.id;
}

/** Staff: add as a poll (optionally reworded or moved), or decline. */
export async function decidePollSuggestion(
  id: string,
  decision: "approve" | "decline",
  edits?: { question: string; options: string[]; eventId: EventId }
): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable(functions, "decidePollSuggestion")({ id, decision, ...(edits ?? {}) });
}
