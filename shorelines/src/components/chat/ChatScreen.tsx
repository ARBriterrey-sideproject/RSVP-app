"use client";

/**
 * GUEST CHAT — one open group room everyone (attending or watching from afar,
 * plus staff) can read, and one private concierge thread per guest talking to
 * the coordinators. No guest-to-guest DMs: the room a guest may address is
 * either "group" or their own `dm_{uid}`, enforced server-side in
 * sendChatMessage — this screen only ever renders those two.
 *
 * Who may do what in the group room, mirrored from the server so the UI never
 * offers something it will refuse:
 * - Reading needs a session. Like /polls and /photos, a visitor with none is
 *   signed in anonymously on mount — enough to read, not to post.
 * - Posting and reporting need a verified phone (`isVerified`). An anonymous
 *   session sees a "Verify your number to join" link to /rsvp's phone gate
 *   instead of the composer.
 * - `chatOpen === false` pauses the group room for everyone. The concierge
 *   thread is exempt — it is how a guest reaches staff when something is wrong.
 *
 * Server refusals arrive as codes (`chat_closed`, `verify_required`,
 * `profanity`, …) and are always mapped to a translated sentence; a raw code
 * never reaches the screen.
 */

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { User } from "firebase/auth";
import { onSnapshot } from "firebase/firestore";
import { BOTTOM_TAB_BAR_HEIGHT } from "@/components/nav/BottomTabBar";
import { AppShell } from "@/components/layout/AppShell";
import { useGuestRsvp } from "@/components/today/useGuestRsvp";
import { getFirebase } from "@/lib/firebase/client";
import { isVerified, watchGuestSession } from "@/lib/firebase/guestSession";
import {
  chatMessagesQuery,
  conciergeRoomId,
  reportChatMessage,
  sendChatMessage,
  type ChatMessage,
} from "@/lib/firebase/chat";
import { isRemoteGuest } from "@/lib/guest/remote";
import { rsvpHref, type Tier } from "@/content/wedding";

type RoomTab = "group" | "concierge";

const MAX_CHAT_LEN = 500;

/** The message keys under `chat.errors` — never a raw server code. */
type ChatErrorKey =
  | "chatClosed"
  | "verifyRequired"
  | "profanity"
  | "slowDown"
  | "signIn"
  | "notFound"
  | "invalid"
  | "sendFailed"
  | "reportFailed";

/**
 * The server puts its reason in the HttpsError message (`chat_closed`,
 * `verify_required`, `profanity`) and otherwise only the code says what went
 * wrong, so the reason is checked first and the code second.
 */
function chatErrorKey(cause: unknown, fallback: ChatErrorKey): ChatErrorKey {
  const { code, message } = (cause ?? {}) as { code?: unknown; message?: unknown };
  switch (message) {
    case "chat_closed":
      return "chatClosed";
    case "verify_required":
      return "verifyRequired";
    case "profanity":
      return "profanity";
  }
  const bare = typeof code === "string" ? code.replace(/^functions\//, "") : "";
  switch (bare) {
    case "failed-precondition":
      return "chatClosed";
    case "permission-denied":
      return "verifyRequired";
    case "resource-exhausted":
      return "slowDown";
    case "unauthenticated":
      return "signIn";
    case "not-found":
      return "notFound";
    case "invalid-argument":
      return fallback === "reportFailed" ? "reportFailed" : "invalid";
    default:
      return fallback;
  }
}

export function ChatScreen({ tier, chatOpen }: { tier: Tier; chatOpen: boolean }) {
  const t = useTranslations("chat");

  const [user, setUser] = useState<User | null>(null);
  const [authSettled, setAuthSettled] = useState(false);
  const [activeTab, setActiveTab] = useState<RoomTab>("group");
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<ChatErrorKey | null>(null);
  // The server said the room is closed before the one-minute cached read did.
  const [closedByServer, setClosedByServer] = useState(false);
  // The composer is fixed over the message list and its height changes (error
  // line, paused notice, verify link), so it is measured rather than assumed.
  const composerRef = useRef<HTMLDivElement | null>(null);
  const [composerHeight, setComposerHeight] = useState(0);

  const { storedTier, guestName, loaded, perEventAttendance } = useGuestRsvp();
  const remote = isRemoteGuest({ loaded, perEventAttendance });

  useEffect(() => {
    const { auth } = getFirebase();
    return watchGuestSession(auth, (next) => {
      setUser(next);
      setAuthSettled(true);
    });
  }, []);

  useEffect(() => {
    const composer = composerRef.current;
    if (!composer) return;
    const observer = new ResizeObserver(() => setComposerHeight(composer.offsetHeight));
    observer.observe(composer);
    return () => observer.disconnect();
  }, []);

  const uid = user?.uid ?? null;
  const verified = isVerified(user);
  const groupPaused = !chatOpen || closedByServer;

  // No query until there's a session: the rules refuse a signed-out read, and
  // a refused listener stays dead rather than retrying after sign-in.
  const roomId = !uid ? null : activeTab === "group" ? "group" : conciergeRoomId(uid);

  async function handleSend() {
    const trimmed = text.trim();
    if (!trimmed || !roomId || sending) return;
    setSending(true);
    setError(null);
    try {
      await sendChatMessage(roomId, trimmed, guestName ?? undefined);
      if (roomId === "group") setClosedByServer(false);
      // Only clear what was sent — the listener can show the message before
      // the callable resolves, and the guest may already be typing the next.
      setText((current) => (current.trim() === trimmed ? "" : current));
    } catch (cause) {
      const key = chatErrorKey(cause, "sendFailed");
      if (key === "chatClosed" && roomId === "group") {
        setClosedByServer(true);
      } else {
        setError(key);
      }
    } finally {
      setSending(false);
    }
  }

  const showComposer =
    roomId !== null &&
    (activeTab === "concierge" || (!groupPaused && verified));

  // Everything covering the bottom of the list, plus a little air.
  const bottomInset = BOTTOM_TAB_BAR_HEIGHT + composerHeight + 12;

  return (
    <AppShell tab="chat" tier={tier}>
      <header className="flex-none px-6 pt-8 pb-3">
        <h1 className="font-serif text-2xl text-deeptide">{t("title")}</h1>
        {remote ? (
          <p className="mt-1 font-sans text-[12.5px] text-driftwood-faint">
            {t("remoteLabel")}
          </p>
        ) : null}
        <div className="mt-4 flex gap-2 rounded-full bg-driftwood/[0.06] p-1">
          <button
            type="button"
            onClick={() => {
              setActiveTab("group");
              setClosedByServer(false);
              setError(null);
            }}
            className={`flex-1 rounded-full py-2 text-sm font-medium transition-colors ${
              activeTab === "group"
                ? "bg-sand text-deeptide shadow-sm"
                : "text-driftwood-faint"
            }`}
          >
            {t("tabEveryone")}
          </button>
          <button
            type="button"
            onClick={() => {
              setActiveTab("concierge");
              setClosedByServer(false);
              setError(null);
            }}
            className={`flex-1 rounded-full py-2 text-sm font-medium transition-colors ${
              activeTab === "concierge"
                ? "bg-sand text-deeptide shadow-sm"
                : "text-driftwood-faint"
            }`}
          >
            {t("tabConcierge")}
          </button>
        </div>
      </header>

      {roomId ? (
        <ChatMessageList
          key={roomId}
          roomId={roomId}
          uid={uid}
          canReport={activeTab === "group" && verified}
          emptyLabel={activeTab === "group" ? t("emptyGroup") : t("emptyConcierge")}
          staffLabel={t("staffBadge")}
          onReportError={(key) => setError(key)}
          bottomInset={bottomInset}
        />
      ) : (
        <div className="flex-1" style={{ paddingBottom: bottomInset }} />
      )}

      <div
        ref={composerRef}
        data-testid="chat-composer"
        className="fixed inset-x-0 z-30 mx-auto w-full max-w-content bg-sand/[0.96] px-4 pt-2 backdrop-blur-md"
        style={{
          bottom: BOTTOM_TAB_BAR_HEIGHT,
          paddingBottom: "max(8px, env(safe-area-inset-bottom))",
        }}
      >
        {error ? (
          <p role="alert" className="mb-1.5 px-1 text-xs text-coral-ink">
            {t(`errors.${error}`)}
          </p>
        ) : null}

        {activeTab === "group" && groupPaused ? (
          <div className="pb-2 text-center">
            <p className="text-sm font-medium text-deeptide">{t("paused")}</p>
            <p className="mt-0.5 text-xs text-driftwood-faint">{t("pausedBody")}</p>
          </div>
        ) : activeTab === "group" && authSettled && !verified ? (
          <div className="pb-2 text-center">
            <Link
              href={rsvpHref(storedTier ?? tier)}
              className="inline-block rounded-full bg-deeptide px-5 py-2.5 text-sm font-medium text-sand"
            >
              {t("verifyToJoin")}
            </Link>
            <p className="mt-1 text-xs text-driftwood-faint">{t("verifyBody")}</p>
          </div>
        ) : showComposer ? (
          <div className="flex items-end gap-2 pb-2">
            <textarea
              value={text}
              maxLength={MAX_CHAT_LEN}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void handleSend();
                }
              }}
              rows={1}
              placeholder={
                activeTab === "group" ? t("placeholderGroup") : t("placeholderConcierge")
              }
              className="max-h-24 flex-1 resize-none rounded-2xl border border-driftwood/[0.14] bg-sand px-4 py-2.5 text-sm text-driftwood outline-none focus:border-deeptide/40"
            />
            <button
              type="button"
              onClick={() => void handleSend()}
              disabled={sending || !text.trim() || !roomId}
              className="rounded-full bg-deeptide px-4 py-2.5 text-sm font-medium text-sand disabled:opacity-40"
            >
              {t("send")}
            </button>
          </div>
        ) : null}
      </div>
    </AppShell>
  );
}

function ChatMessageList({
  roomId,
  uid,
  canReport,
  emptyLabel,
  staffLabel,
  onReportError,
  bottomInset,
}: {
  roomId: string;
  uid: string | null;
  canReport: boolean;
  emptyLabel: string;
  staffLabel: string;
  onReportError: (key: ChatErrorKey) => void;
  bottomInset: number;
}) {
  const t = useTranslations("chat");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [reported, setReported] = useState<ReadonlySet<string>>(new Set());
  const [reporting, setReporting] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  // Whether the reader is at the newest message rather than back in history.
  const pinnedRef = useRef(true);

  useEffect(() => {
    const { db } = getFirebase();
    const unsubscribe = onSnapshot(
      chatMessagesQuery(db, roomId, { staff: false }),
      (snap) => {
        setMessages(
          snap.docs.map((docSnap) => ({
            id: docSnap.id,
            ...(docSnap.data() as Omit<ChatMessage, "id">),
          }))
        );
      }
    );
    return unsubscribe;
  }, [roomId]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [messages]);

  // A taller composer must not cover the newest message, but it also must not
  // yank someone who has scrolled up to read.
  useEffect(() => {
    if (!pinnedRef.current) return;
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [bottomInset]);

  async function report(message: ChatMessage) {
    if (reporting) return;
    setReporting(message.id);
    try {
      await reportChatMessage(roomId, message.id);
      setReported((prev) => new Set(prev).add(message.id));
    } catch (cause) {
      onReportError(chatErrorKey(cause, "reportFailed"));
    } finally {
      setReporting(null);
    }
  }

  return (
    <div
      ref={listRef}
      onScroll={(event) => {
        const list = event.currentTarget;
        pinnedRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
      }}
      className="flex-1 space-y-3 overflow-y-auto px-6 pt-1"
      style={{ paddingBottom: bottomInset }}
    >
      {messages.length === 0 ? (
        <p className="pt-8 text-center text-sm text-driftwood-faint">{emptyLabel}</p>
      ) : null}
      {messages.map((message) => {
        const mine = message.ownerUid === uid && message.authorRole === "guest";
        // Only another guest's group message. Never your own, never staff's,
        // never a concierge thread (the server refuses all three anyway).
        const reportable =
          canReport && roomId === "group" && !mine && message.authorRole === "guest";
        const wasReported = reported.has(message.id);
        return (
          <div
            key={message.id}
            data-testid="chat-message"
            className={`flex flex-col ${mine ? "items-end" : "items-start"}`}
          >
            <div
              className={`max-w-[80%] rounded-2xl px-4 py-2 text-sm md:max-w-sm ${
                mine
                  ? "bg-deeptide text-sand"
                  : message.authorRole === "staff"
                    ? "bg-coral/[0.16] text-driftwood"
                    : "bg-driftwood/[0.08] text-driftwood"
              }`}
            >
              {!mine ? (
                <p className="mb-0.5 text-[11px] font-medium tracking-wide text-driftwood-faint">
                  {message.name}
                  {message.authorRole === "staff" ? ` · ${staffLabel}` : ""}
                </p>
              ) : null}
              <p className="whitespace-pre-wrap">{message.text}</p>
            </div>
            {reportable ? (
              wasReported ? (
                <p className="mt-0.5 px-2 text-[11px] text-driftwood-faint">
                  {t("reported")}
                </p>
              ) : (
                <button
                  type="button"
                  disabled={reporting === message.id}
                  onClick={() => void report(message)}
                  className="mt-0.5 px-2 text-[11px] text-driftwood-faint underline underline-offset-2 disabled:opacity-40"
                >
                  {t("report")}
                </button>
              )
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
