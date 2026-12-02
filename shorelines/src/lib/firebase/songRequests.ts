import {
  collection,
  getDocs,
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

/** Mirrors the doc `submitSongRequest` writes — see firestore.rules, `songRequests/{requestId}`. */
export interface SongRequest {
  id: string;
  eventId: EventId;
  ownerUid: string;
  title: string;
  artist: string | null;
  note: string | null;
  createdAt: Timestamp | null;
}

export function songRequestFromDoc(docSnap: QueryDocumentSnapshot): SongRequest {
  const data = docSnap.data();
  return {
    id: docSnap.id,
    eventId: data.eventId,
    ownerUid: data.ownerUid,
    title: data.title,
    artist: data.artist ?? null,
    note: data.note ?? null,
    createdAt: data.createdAt ?? null,
  };
}

/**
 * Staff-only read (rules: `read: isStaff()`), newest first. A one-shot load
 * like `listRsvps` — nobody has asked this queue to update live, unlike chat
 * and poll results.
 */
export async function listSongRequests(): Promise<SongRequest[]> {
  const { db } = getFirebase();
  const snap = await getDocs(
    query(collection(db, "songRequests"), orderBy("createdAt", "desc"))
  );
  return snap.docs.map((doc) => songRequestFromDoc(doc));
}

interface SubmitSongRequestResult {
  ok: boolean;
  /** The private `songRequests` log entry. */
  id: string;
  /** The public `songQueue` entry this request landed on. */
  queueId: string;
  /** True when someone had already requested this title, so it merged. */
  merged: boolean;
}

/**
 * The only write path — `songRequests` and `songQueue` deny every direct
 * client write. The server re-checks attendance and whether the queue is open
 * (until 30 minutes before the event, unless staff lifted the cutoff), and merges
 * duplicate titles; this is a convenience wrapper, not the enforcement.
 */
export async function submitSongRequest(
  eventId: EventId,
  title: string,
  artist?: string,
  note?: string
): Promise<SubmitSongRequestResult> {
  const { functions } = getFirebase();
  const call = httpsCallable<
    { eventId: EventId; title: string; artist?: string; note?: string },
    SubmitSongRequestResult
  >(functions, "submitSongRequest");
  const result = await call({ eventId, title, artist, note });
  return result.data;
}

/** Mirrors a `songQueue/{songId}` doc — the public, upvotable entry. */
export interface QueuedSong {
  id: string;
  eventId: EventId;
  title: string;
  artist: string | null;
  votes: number;
  requestCount: number;
  createdAt: Timestamp | null;
}

/**
 * The live queue for one event, most votes first, ties to whoever asked
 * first. Matches the composite index in firestore.indexes.json — change one,
 * change the other.
 */
export function songQueueQuery(db: Firestore, eventId: EventId) {
  return query(
    collection(db, "songQueue"),
    where("eventId", "==", eventId),
    where("status", "==", "queued"),
    orderBy("votes", "desc"),
    orderBy("createdAt", "asc")
  );
}

export function queuedSongFromDoc(docSnap: QueryDocumentSnapshot): QueuedSong {
  const data = docSnap.data();
  return {
    id: docSnap.id,
    eventId: data.eventId,
    title: data.title,
    artist: data.artist ?? null,
    votes: typeof data.votes === "number" ? data.votes : 0,
    requestCount: typeof data.requestCount === "number" ? data.requestCount : 1,
    createdAt: data.createdAt ?? null,
  };
}

/**
 * The caller's own votes in one event. The `ownerUid` filter isn't optional:
 * the rules only allow a guest to list songVotes when the query itself is
 * restricted to their uid.
 */
export function myVotesQuery(db: Firestore, uid: string, eventId: EventId) {
  return query(
    collection(db, "songVotes"),
    where("ownerUid", "==", uid),
    where("eventId", "==", eventId)
  );
}

interface SetSongVoteResult {
  ok: boolean;
  voted: boolean;
}

/**
 * Upvote (`voted: true`) or take the upvote back. One vote per song per
 * guest, enforced in the `setSongVote` callable's transaction; idempotent, so
 * a double-tap is harmless.
 */
export async function setSongVote(
  songId: string,
  voted: boolean
): Promise<SetSongVoteResult> {
  const { functions } = getFirebase();
  const call = httpsCallable<{ songId: string; voted: boolean }, SetSongVoteResult>(
    functions,
    "setSongVote"
  );
  const result = await call({ songId, voted });
  return result.data;
}
