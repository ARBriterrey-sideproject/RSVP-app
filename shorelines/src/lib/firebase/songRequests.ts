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
  /** The `songQueue` entry this request merged into; null for pre-queue requests. */
  queueId: string | null;
  /** iTunes trackId when the guest picked a search result; null when typed. */
  trackId: number | null;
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
    queueId: data.queueId ?? null,
    trackId: typeof data.trackId === "number" ? data.trackId : null,
    createdAt: data.createdAt ?? null,
  };
}

/** Live version of listSongRequests, for the DJ panel. Staff-only by rules. */
export function songRequestsQuery(db: Firestore) {
  return query(collection(db, "songRequests"), orderBy("createdAt", "desc"));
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

export interface SongRequestInput {
  title: string;
  artist?: string;
  note?: string;
  /** Set only when the guest picked an iTunes search result (see lib/music/itunes.ts). */
  trackId?: number;
  album?: string;
  artworkUrl?: string;
}

interface SubmitSongRequestResult {
  ok: boolean;
  /** The private `songRequests` log entry, `<queueId>_<uid>`. */
  id: string;
  /** The public `songQueue` entry this request landed on. */
  queueId: string;
  /** True when someone had already requested this song, so it merged. */
  merged: boolean;
  /** True when *you* had already requested it: nothing was counted twice. */
  alreadyRequested: boolean;
}

/**
 * The only write path — `songRequests` and `songQueue` deny every direct
 * client write. The server re-checks sign-in, whether the queue is open
 * (until 30 minutes before the event, unless staff lifted the cutoff), the
 * 10-song cap, and works out which queue entry the song belongs to; this is a
 * convenience wrapper, not the enforcement.
 */
export async function submitSongRequest(
  eventId: EventId,
  input: SongRequestInput
): Promise<SubmitSongRequestResult> {
  const { functions } = getFirebase();
  const call = httpsCallable<
    SongRequestInput & { eventId: EventId },
    SubmitSongRequestResult
  >(functions, "submitSongRequest");
  const result = await call({ ...input, eventId });
  return result.data;
}

/** Maps a failed `submitSongRequest` onto a translatable message key. */
export function songRequestErrorKey(
  cause: unknown
): "signIn" | "closed" | "limit" | "invalid" | "sendFailed" {
  const code =
    typeof cause === "object" && cause !== null && "code" in cause
      ? String((cause as { code: unknown }).code)
      : "";
  switch (code) {
    case "functions/unauthenticated":
      return "signIn";
    case "functions/failed-precondition":
      return "closed";
    case "functions/resource-exhausted":
      return "limit";
    case "functions/invalid-argument":
      return "invalid";
    default:
      return "sendFailed";
  }
}

/** Mirrors a `songQueue/{songId}` doc — the public, upvotable entry. */
export type SongStatus = "queued" | "playing" | "played" | "removed";

export interface QueuedSong {
  id: string;
  eventId: EventId;
  status: SongStatus;
  title: string;
  artist: string | null;
  /** Hot-linked Apple artwork, only when the entry is matched to a real track. */
  artworkUrl: string | null;
  trackId: number | null;
  votes: number;
  requestCount: number;
  createdAt: Timestamp | null;
  /**
   * When the DJ last changed its status (set by setSongStatus). For a
   * "playing" song, that's when it started — used to hide a stale Now playing.
   */
  statusUpdatedAt: Timestamp | null;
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
    status: data.status ?? "queued",
    title: data.title,
    artist: data.artist ?? null,
    artworkUrl: typeof data.artworkUrl === "string" ? data.artworkUrl : null,
    trackId: typeof data.trackId === "number" ? data.trackId : null,
    votes: typeof data.votes === "number" ? data.votes : 0,
    requestCount: typeof data.requestCount === "number" ? data.requestCount : 1,
    createdAt: data.createdAt ?? null,
    statusUpdatedAt: data.statusUpdatedAt ?? null,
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

/** The song currently playing at one event, if any (at most one, see setSongStatus). */
export function nowPlayingQuery(db: Firestore, eventId: EventId) {
  return query(
    collection(db, "songQueue"),
    where("eventId", "==", eventId),
    where("status", "==", "playing")
  );
}

/**
 * Every song for one event in any status, for the DJ panel. Sorted on the
 * client (by status, then votes), so this needs no composite index.
 */
export function staffSongQueueQuery(db: Firestore, eventId: EventId) {
  return query(collection(db, "songQueue"), where("eventId", "==", eventId));
}

/** DJ controls (`runSongQueue`, DJ and up), enforced in the callable. */
export async function setSongStatus(songId: string, status: SongStatus): Promise<void> {
  const { functions } = getFirebase();
  const call = httpsCallable<{ songId: string; status: SongStatus }, { ok: boolean }>(
    functions,
    "setSongStatus"
  );
  await call({ songId, status });
}
