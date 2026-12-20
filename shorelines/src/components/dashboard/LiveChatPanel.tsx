"use client";

import { useEffect, useMemo, useState } from "react";
import { onSnapshot } from "firebase/firestore";
import type { WeddingOverlay } from "@/content/schema";
import { chatAnonymousAllowed } from "@/content/overlay";
import { getFirebase } from "@/lib/firebase/client";
import {
  allChatMessagesQuery,
  anonAuthorsQuery,
  moderateChatMessage,
  roomIdOf,
  sendChatMessage,
  type AnonAuthor,
  type ChatMessage,
  type ChatModerationAction,
} from "@/lib/firebase/chat";
import { updateWeddingLive } from "@/lib/firebase/liveConfig";
import { useStaffAuth } from "./StaffAuthProvider";
import { PanelNote } from "./panelKit";

/**
 * STAFF SIDE OF CHAT — one listener (`allChatMessagesQuery`, a collectionGroup
 * across every `chats/{roomId}/messages`) covers the group room and every
 * guest's concierge thread at once, since a message doc doesn't carry its own
 * roomId — `roomIdOf` recovers it from the snapshot's ref path. Fine at this
 * app's guest-list scale; don't reach for per-room listeners here.
 *
 * Staff see hidden group messages (the collectionGroup rule is staff-only and
 * carries no `hidden` filter), badged "Hidden" with an Unhide button, plus how
 * many guests reported each one. Two reports hide a message automatically, so
 * the moderator's job during the ceremony is mostly reviewing those. Hide and
 * report are group-room concepts: concierge rows offer delete only.
 * Anonymous group posts show here as "Anonymous" with the real sender beside
 * them, read from `chatAnonAuthors` (staff-only). The switch at the top of the
 * group room turns anonymous posting off for guests altogether.
 */

type StaffMessage = ChatMessage & { roomId: string };

type Tab = "group" | "concierge";

export function LiveChatPanel({ overlay }: { overlay: WeddingOverlay | null }) {
  const { state, allows } = useStaffAuth();
  const [anonAuthors, setAnonAuthors] = useState<Map<string, AnonAuthor>>(
    () => new Map()
  );

  // Same sync-during-render pattern as the song queue switch.
  const overlayAnon = chatAnonymousAllowed(overlay);
  const [anonOn, setAnonOn] = useState(overlayAnon);
  const [syncedAnon, setSyncedAnon] = useState(overlayAnon);
  const [savingAnon, setSavingAnon] = useState(false);
  if (overlayAnon !== syncedAnon) {
    setSyncedAnon(overlayAnon);
    setAnonOn(overlayAnon);
  }
  const [messages, setMessages] = useState<StaffMessage[] | null>(null);
  const [tab, setTab] = useState<Tab>("group");
  const [openThread, setOpenThread] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reply, setReply] = useState("");
  const [sending, setSending] = useState(false);

  const canModerate = allows("moderateChat");
  // Guests read this beside every reply — never the account's email or phone.
  const staffName =
    (state.status === "ready" && state.user.displayName) || "Wedding team";

  useEffect(() => {
    const { db } = getFirebase();
    return onSnapshot(
      allChatMessagesQuery(db),
      (snap) => {
        setMessages(
          snap.docs.map((docSnap) => ({
            id: docSnap.id,
            roomId: roomIdOf(docSnap),
            ...(docSnap.data() as Omit<ChatMessage, "id">),
          }))
        );
      },
      () => setMessages([])
    );
  }, []);

  useEffect(() => {
    const { db } = getFirebase();
    return onSnapshot(
      anonAuthorsQuery(db),
      (snap) => {
        setAnonAuthors(
          new Map(
            snap.docs.map((docSnap) => [
              docSnap.id,
              { messageId: docSnap.id, ...(docSnap.data() as Omit<AnonAuthor, "messageId">) },
            ])
          )
        );
      },
      () => setAnonAuthors(new Map())
    );
  }, []);

  async function toggleAnonymous() {
    if (savingAnon) return;
    setSavingAnon(true);
    setError(null);
    try {
      await updateWeddingLive({ chatAnonymousOff: anonOn });
      setAnonOn(!anonOn);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That didn't save.");
    } finally {
      setSavingAnon(false);
    }
  }

  const groupMessages = useMemo(
    () => (messages ?? []).filter((m) => m.roomId === "group").reverse(),
    [messages]
  );

  const threads = useMemo(() => {
    const byRoom = new Map<string, StaffMessage[]>();
    for (const message of messages ?? []) {
      if (!message.roomId.startsWith("dm_")) continue;
      const list = byRoom.get(message.roomId) ?? [];
      list.push(message);
      byRoom.set(message.roomId, list);
    }
    return [...byRoom.entries()]
      .map(([roomId, list]) => {
        const last = list[list.length - 1];
        const guestName = [...list].reverse().find((m) => m.authorRole === "guest")?.name ?? "Guest";
        return { roomId, messages: list, last, guestName };
      })
      .sort((a, b) => tsMillis(b.last.createdAt) - tsMillis(a.last.createdAt));
  }, [messages]);

  const activeThread = threads.find((t) => t.roomId === openThread) ?? null;

  async function moderate(message: StaffMessage, action: ChatModerationAction) {
    setBusyId(message.id);
    setError(null);
    try {
      await moderateChatMessage(message.roomId, message.id, action);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That didn't save.");
    } finally {
      setBusyId(null);
    }
  }

  async function sendReply() {
    const trimmed = reply.trim();
    if (!trimmed || !openThread || sending) return;
    setSending(true);
    setError(null);
    try {
      await sendChatMessage(openThread, trimmed, staffName);
      setReply("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That didn't send.");
    } finally {
      setSending(false);
    }
  }

  if (messages === null) {
    return (
      <p className="mt-3 font-sans text-[13px] text-driftwood-faint">
        Loading chat…
      </p>
    );
  }

  return (
    <div className="mt-3">
      <PanelNote>
        Everyone sees the group room; each guest also has a private thread
        with you.{" "}
        {canModerate
          ? "Hide anything out of line — guests stop seeing it at once, and you can unhide it. Two guest reports hide a message automatically."
          : ""}
      </PanelNote>

      {error ? (
        <p className="mt-3 font-sans text-[13px] text-coral-ink">{error}</p>
      ) : null}

      <div className="mt-4 flex gap-2 rounded-full bg-driftwood/[0.06] p-1">
        <button
          type="button"
          onClick={() => {
            setTab("group");
            setOpenThread(null);
          }}
          className={`flex-1 rounded-full py-2 font-sans text-[13px] font-medium transition-colors ${
            tab === "group" ? "bg-white text-driftwood shadow-sm" : "text-driftwood-faint"
          }`}
        >
          Group room
        </button>
        <button
          type="button"
          onClick={() => setTab("concierge")}
          className={`flex-1 rounded-full py-2 font-sans text-[13px] font-medium transition-colors ${
            tab === "concierge" ? "bg-white text-driftwood shadow-sm" : "text-driftwood-faint"
          }`}
        >
          Concierge ({threads.length})
        </button>
      </div>

      {tab === "group" ? (
        <div className="mt-3 flex flex-col gap-2">
          <div className="flex items-center justify-between gap-3 rounded-card bg-white p-3.5 ring-1 ring-hairline/50">
            <div>
              <p className="font-sans text-[13.5px] font-medium leading-snug text-driftwood">
                {anonOn ? "Anonymous posts on" : "Anonymous posts off"}
              </p>
              <p className="mt-0.5 font-sans text-[11.5px] leading-snug text-driftwood-faint">
                {anonOn
                  ? "Guests can post as “Anonymous”. You still see who sent each one."
                  : "Every group message shows the guest's name."}
              </p>
            </div>
            {canModerate ? (
              <button
                type="button"
                role="switch"
                aria-checked={anonOn}
                disabled={savingAnon}
                onClick={() => void toggleAnonymous()}
                className="shrink-0 rounded-pill px-4 py-2 font-sans text-[13px] font-medium text-driftwood-soft ring-1 ring-hairline/60 hover:text-driftwood disabled:opacity-40"
              >
                {savingAnon ? "Saving…" : anonOn ? "Turn off" : "Turn on"}
              </button>
            ) : null}
          </div>
          {groupMessages.length === 0 ? (
            <p className="rounded-card border border-dashed border-hairline-dashed px-3.5 py-4 font-sans text-[13px] text-driftwood-faint">
              No messages yet.
            </p>
          ) : null}
          {groupMessages.map((message) => (
            <MessageRow
              key={message.id}
              message={message}
              isGroup
              realName={anonAuthors.get(message.id)?.name}
              canModerate={canModerate}
              busy={busyId === message.id}
              onModerate={(action) => void moderate(message, action)}
            />
          ))}
        </div>
      ) : activeThread ? (
        <div className="mt-3">
          <button
            type="button"
            onClick={() => setOpenThread(null)}
            className="mb-2 font-sans text-[12px] text-driftwood-soft underline underline-offset-4"
          >
            ← All threads
          </button>
          <p className="mb-2 font-sans text-[14px] font-medium text-driftwood">
            {activeThread.guestName}
          </p>
          <div className="flex flex-col gap-2">
            {activeThread.messages.map((message) => (
              <MessageRow
                key={message.id}
                message={message}
                isGroup={false}
                canModerate={canModerate}
                busy={busyId === message.id}
                onModerate={(action) => void moderate(message, action)}
              />
            ))}
          </div>
          <div className="mt-3 flex items-end gap-2">
            <textarea
              value={reply}
              onChange={(event) => setReply(event.target.value)}
              rows={1}
              placeholder="Reply to this guest"
              className="max-h-24 flex-1 resize-none rounded-card bg-card px-3.5 py-2.5 font-sans text-[13px] text-driftwood outline-none placeholder:text-driftwood-faint"
            />
            <button
              type="button"
              disabled={sending || !reply.trim()}
              onClick={() => void sendReply()}
              className="rounded-pill bg-coral px-4 py-2.5 font-sans text-[13px] font-medium text-foam transition-colors hover:bg-coral-deep disabled:opacity-40"
            >
              {sending ? "Sending…" : "Send"}
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-3 flex flex-col gap-2">
          {threads.length === 0 ? (
            <p className="rounded-card border border-dashed border-hairline-dashed px-3.5 py-4 font-sans text-[13px] text-driftwood-faint">
              No concierge threads yet.
            </p>
          ) : null}
          {threads.map((thread) => (
            <button
              key={thread.roomId}
              type="button"
              onClick={() => setOpenThread(thread.roomId)}
              className="rounded-card bg-white p-3.5 text-left ring-1 ring-hairline/50"
            >
              <p className="font-sans text-[14px] font-medium text-driftwood">
                {thread.guestName}
              </p>
              <p className="mt-0.5 truncate font-sans text-[12px] text-driftwood-soft">
                {thread.last.authorRole === "staff" ? "You: " : ""}
                {thread.last.text}
              </p>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function MessageRow({
  message,
  isGroup,
  realName,
  canModerate,
  busy,
  onModerate,
}: {
  message: StaffMessage;
  isGroup: boolean;
  /** For an anonymous post: who really sent it. */
  realName?: string;
  canModerate: boolean;
  busy: boolean;
  onModerate: (action: ChatModerationAction) => void;
}) {
  const hidden = isGroup && message.hidden === true;
  const reports = isGroup ? (message.reportCount ?? 0) : 0;
  return (
    <div
      data-testid="staff-chat-message"
      className={`rounded-card p-3 ring-1 ${
        hidden
          ? "bg-driftwood/[0.05] ring-hairline/60"
          : message.flagged
            ? "bg-coral/[0.08] ring-coral/30"
            : "bg-white ring-hairline/50"
      }`}
    >
      <div className="flex items-baseline justify-between gap-2">
        <p className="font-sans text-[12.5px] font-medium text-driftwood">
          {message.name}
          {message.anonymous ? (
            <span className="ml-1.5 font-sans text-[11.5px] font-normal text-driftwood-soft">
              · really {realName ?? "unknown"}
            </span>
          ) : null}
          {message.authorRole === "staff" ? (
            <span className="ml-1.5 font-sans text-[10px] uppercase tracking-[0.1em] text-driftwood-faint">
              staff
            </span>
          ) : null}
          {hidden ? (
            <span className="ml-1.5 rounded-pill bg-driftwood/[0.1] px-1.5 py-0.5 font-sans text-[10px] uppercase tracking-[0.1em] text-driftwood-soft">
              Hidden
            </span>
          ) : null}
          {reports > 0 ? (
            <span className="ml-1.5 font-sans text-[10.5px] text-coral-ink">
              {reports === 1 ? "1 report" : `${reports} reports`}
            </span>
          ) : null}
        </p>
        <p className="shrink-0 font-sans text-[11px] text-driftwood-faint">
          {formatTime(message.createdAt)}
        </p>
      </div>
      <p
        className={`mt-1 whitespace-pre-wrap font-sans text-[13px] ${
          hidden ? "text-driftwood-faint" : "text-driftwood"
        }`}
      >
        {message.text}
      </p>
      {canModerate ? (
        <div className="mt-2 flex flex-wrap items-center gap-3 border-t border-hairline/60 pt-2">
          {isGroup ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => onModerate(hidden ? "unhide" : "hide")}
              className="font-sans text-[11.5px] font-medium text-deeptide underline underline-offset-4 disabled:opacity-40"
            >
              {hidden ? "Unhide" : "Hide"}
            </button>
          ) : null}
          {!isGroup ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => onModerate(message.flagged ? "unflag" : "flag")}
              className="font-sans text-[11.5px] text-driftwood-soft underline underline-offset-4 disabled:opacity-40"
            >
              {message.flagged ? "Unflag" : "Flag"}
            </button>
          ) : null}
          <button
            type="button"
            disabled={busy}
            onClick={() => onModerate("delete")}
            className="font-sans text-[11.5px] text-coral-ink underline underline-offset-4 disabled:opacity-40"
          >
            Delete
          </button>
        </div>
      ) : null}
    </div>
  );
}

function tsMillis(value: ChatMessage["createdAt"]): number {
  return value ? value.toMillis() : 0;
}

function formatTime(value: ChatMessage["createdAt"]): string {
  if (!value) return "sending…";
  return value.toDate().toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}
