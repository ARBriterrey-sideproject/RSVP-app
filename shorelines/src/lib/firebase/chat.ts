import {
  collection,
  collectionGroup,
  doc,
  orderBy,
  query,
  where,
  type Firestore,
  type QueryDocumentSnapshot,
  type Timestamp,
} from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { getFirebase } from "./client";

/** Mirrors the doc shape `sendChatMessage` writes — see functions/src/index.ts. */
export interface ChatMessage {
  id: string;
  /** `null` on an anonymous post: its author is in `chatAnonAuthors`, staff-only. */
  ownerUid: string | null;
  authorRole: "guest" | "staff";
  name: string;
  /** A guest posted this as "Anonymous" in the group room. */
  anonymous?: boolean;
  text: string;
  createdAt: Timestamp | null;
  flagged: boolean;
  /**
   * Hidden from guests — by a moderator or by two guest reports. Staff still
   * see it. Older docs may lack the field; the rules then refuse it to guests.
   */
  hidden?: boolean;
  /** How many distinct guests reported it. Reporter uids live in a staff-only doc. */
  reportCount?: number;
}

/** Who really sent an anonymous post. Staff-only, keyed by the message id. */
export interface AnonAuthor {
  messageId: string;
  roomId: string;
  ownerUid: string;
  name: string;
}

export function anonAuthorsQuery(db: Firestore) {
  return collection(db, "chatAnonAuthors");
}

/**
 * A fresh Firestore auto-id for a message in `roomId`, made on the client so
 * the sender knows which post is theirs before the snapshot arrives. An
 * anonymous post has no uid on it, so this id is the only way to tell.
 */
export function newChatMessageId(db: Firestore, roomId: string): string {
  return doc(collection(db, "chats", roomId, "messages")).id;
}

/**
 * `"group"` (everyone) or `dm_{ownerUid}` (one guest's private concierge thread).
 *
 * A guest's group-room query must itself say `where("hidden", "==", false)`:
 * the rules only let a non-staff caller read a group message whose `hidden` is
 * false, and Firestore refuses a query it can't prove satisfies that. Staff
 * omit it and see hidden messages too. Concierge threads have no hidden state.
 */
export function chatMessagesQuery(
  db: Firestore,
  roomId: string,
  { staff }: { staff: boolean }
) {
  const messages = collection(db, "chats", roomId, "messages");
  if (roomId === "group" && !staff) {
    return query(messages, where("hidden", "==", false), orderBy("createdAt", "asc"));
  }
  return query(messages, orderBy("createdAt", "asc"));
}

export function conciergeRoomId(ownerUid: string): string {
  return `dm_${ownerUid}`;
}

/**
 * Every message in every room, for staff only — the rules let a staff account
 * read both "group" and any "dm_*" thread, so one listener covers the group
 * room and the full list of concierge threads at once. Fine at this app's
 * guest-list scale (under 1,000); a message doc doesn't carry its own roomId,
 * so pair this with `roomIdOf` to recover which room a snapshot doc came from.
 */
export function allChatMessagesQuery(db: Firestore) {
  return query(collectionGroup(db, "messages"), orderBy("createdAt", "asc"));
}

export function roomIdOf(docSnap: QueryDocumentSnapshot): string {
  return docSnap.ref.parent.parent!.id;
}

interface SendChatMessageResult {
  ok: boolean;
  id: string;
}

/**
 * Send into "group" or a concierge thread. A guest may only target "group" or
 * their own `dm_{uid}`; staff may target any room — the server re-checks both.
 */
export async function sendChatMessage(
  roomId: string,
  text: string,
  name?: string,
  options: { anonymous?: boolean; messageId?: string } = {}
): Promise<SendChatMessageResult> {
  const { functions } = getFirebase();
  const call = httpsCallable<
    {
      roomId: string;
      text: string;
      name?: string;
      anonymous?: boolean;
      messageId?: string;
    },
    SendChatMessageResult
  >(functions, "sendChatMessage");
  const result = await call({ roomId, text, name, ...options });
  return result.data;
}

export type ChatModerationAction = "flag" | "unflag" | "hide" | "unhide" | "delete";

interface ModerateChatMessageResult {
  ok: boolean;
  roomId: string;
  messageId: string;
  action: ChatModerationAction;
}

/** Flag, unflag, hide, unhide or delete a message. Coordinator rank and up (`moderateChat`). */
export async function moderateChatMessage(
  roomId: string,
  messageId: string,
  action: ChatModerationAction
): Promise<ModerateChatMessageResult> {
  const { functions } = getFirebase();
  const call = httpsCallable<
    { roomId: string; messageId: string; action: ChatModerationAction },
    ModerateChatMessageResult
  >(functions, "moderateChatMessage");
  const result = await call({ roomId, messageId, action });
  return result.data;
}

/**
 * Report a group-room message. Needs a verified phone; two distinct reports
 * hide the message. Reporting twice, or your own message, is the server's call.
 */
export async function reportChatMessage(
  roomId: string,
  messageId: string
): Promise<void> {
  const { functions } = getFirebase();
  const call = httpsCallable<{ roomId: string; messageId: string }, { ok: boolean }>(
    functions,
    "reportChatMessage"
  );
  await call({ roomId, messageId });
}
