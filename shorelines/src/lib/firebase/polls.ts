import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
  type DocumentSnapshot,
  type Firestore,
  type QueryDocumentSnapshot,
  type Timestamp,
} from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { getFirebase } from "./client";
import type { EventId } from "@/content/schema";

/*
 * Live polls, client side. How a poll moves from scheduled to open to closed,
 * and when it closes, is all server work: see "Live polls" in
 * functions/src/index.ts and the rules in functions/src/pollRules.ts.
 */

export interface PollOption {
  id: string;
  label: string;
}

/* Mirrors functions/src/pollRules.ts. Cloud Functions can't import from src/, so keep the two in sync. */
export type LockMode = "ranking" | "winner" | "off";
export type VoterPool = "rsvp" | "everyone";
export interface PollSettings {
  voterPool: VoterPool;
  closeAfterMinutes: number | null;
  closeAtPercent: number | null;
  lockMode: LockMode;
}
export const DEFAULT_POLL_SETTINGS: PollSettings = {
  voterPool: "rsvp",
  closeAfterMinutes: null,
  closeAtPercent: null,
  lockMode: "ranking",
};

export type PollStatus = "scheduled" | "open" | "closed";
export type PollCloseReason = "time" | "percent" | "locked" | "everyone" | "staff";

export interface Poll {
  id: string;
  question: string;
  options: PollOption[];
  status: PollStatus;
  eventId: EventId | null;
  settings: PollSettings;
  /** How many have voted so far. Public: it says nothing about which way. */
  voteCount: number;
  /** Size of the voter pool the percentages are measured against. */
  eligibleCount: number;
  openedAt: Timestamp | null;
  closedAt: Timestamp | null;
  closeReason: PollCloseReason | null;
  createdAt: Timestamp | null;
  createdBy: string;
}

export function pollFromDoc(docSnap: QueryDocumentSnapshot): Poll {
  const data = docSnap.data();
  return {
    id: docSnap.id,
    question: data.question,
    options: data.options ?? [],
    // Polls from before this change stored only "open" / "closed".
    status: data.status ?? "scheduled",
    eventId: data.eventId ?? null,
    settings: { ...DEFAULT_POLL_SETTINGS, ...(data.settings ?? {}) },
    voteCount: data.voteCount ?? 0,
    eligibleCount: data.eligibleCount ?? 0,
    openedAt: data.openedAt ?? null,
    closedAt: data.closedAt ?? null,
    closeReason: data.closeReason ?? null,
    createdAt: data.createdAt ?? null,
    createdBy: data.createdBy,
  };
}

/**
 * All polls, newest first. Deliberately no `where("status", ...)` here — pairing
 * an equality filter with `orderBy` on a different field needs a composite index
 * this app doesn't define (`firestore.indexes.json` is empty by design). Status
 * and event are client-side filters instead, fine at this guest-list scale.
 */
export function pollsQuery(db: Firestore) {
  return query(collection(db, "polls"), orderBy("createdAt", "desc"));
}

export interface PollTally {
  counts: Record<string, number>;
  total: number;
}

/** Readable by guests only once the poll is closed; staff see it live. */
export function pollTallyRef(db: Firestore, pollId: string) {
  return doc(db, "pollTallies", pollId);
}

export function pollTallyFromDoc(docSnap: DocumentSnapshot): PollTally | null {
  if (!docSnap.exists()) return null;
  const data = docSnap.data();
  return { counts: data.counts ?? {}, total: data.total ?? 0 };
}

/** The signed-in guest's own vote on one poll — the only vote they can read. */
export function myPollVoteRef(db: Firestore, pollId: string, uid: string) {
  return doc(db, "pollVotes", `${pollId}_${uid}`);
}

/** One vote per guest per poll; the server checks they're in the voter pool. */
export async function castVote(pollId: string, optionId: string): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable<{ pollId: string; optionId: string }, unknown>(
    functions,
    "castVote"
  )({ pollId, optionId });
}

/**
 * Count this signed-in walk-in toward the event's voter pool (only matters
 * for polls set to "everyone"). Safe to call on every visit: it counts once.
 */
export async function joinPollPool(eventId: EventId): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable<{ eventId: string }, unknown>(functions, "joinPollPool")({ eventId });
}

/**
 * After signing in at the venue QR. Counts the guest as a walk-in for the
 * events on now, or returns `askRsvp: true` if they must first say whether
 * they RSVP'd by phone. Pass `declinedRsvp` once they've said no.
 */
export async function venueCheckIn(
  declinedRsvp = false
): Promise<{ askRsvp: boolean; counted: string[] }> {
  const { functions } = getFirebase();
  const result = await httpsCallable<
    { declinedRsvp: boolean },
    { askRsvp: boolean; counted: string[] }
  >(functions, "venueCheckIn")({ declinedRsvp });
  return result.data;
}

/** Take this account out of every walk-in count, before switching to the guest's RSVP account. */
export async function releaseWalkIn(): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable(functions, "releaseWalkIn")({});
}

/** Staff: open a poll now (or reopen a closed one), or close it. */
export async function setPollState(pollId: string, action: "open" | "close"): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable<{ pollId: string; action: string }, unknown>(
    functions,
    "setPollState"
  )({ pollId, action });
}

/**
 * Authoring is a direct Firestore write by staff: firestore.rules lets them
 * create a "scheduled" poll and edit only question, options and settings.
 * It opens by itself when the event starts.
 */
export async function createPoll(
  question: string,
  options: PollOption[],
  eventId: EventId,
  settings: PollSettings,
  createdBy: string
): Promise<void> {
  const { db } = getFirebase();
  await addDoc(collection(db, "polls"), {
    question,
    options,
    eventId,
    settings,
    status: "scheduled",
    createdAt: serverTimestamp(),
    createdBy,
  });
}

export async function updatePollSettings(pollId: string, settings: PollSettings): Promise<void> {
  const { db } = getFirebase();
  await updateDoc(doc(db, "polls", pollId), { settings });
}

export async function deletePoll(pollId: string): Promise<void> {
  const { db } = getFirebase();
  await deleteDoc(doc(db, "polls", pollId));
}
