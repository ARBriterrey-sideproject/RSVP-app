"use client";

/**
 * GUEST CHAT — one open group room everyone attending (plus staff) can read,
 * and one private concierge thread per guest talking to the coordinators.
 * No guest-to-guest DMs: the room a guest may address is either "group" or
 * their own `dm_{uid}`, enforced server-side in sendChatMessage — this screen
 * only ever renders those two.
 *
 * In the group room a guest can also post as "Anonymous" (unless the
 * coordinators have switched that off). It hides them from other guests, not
 * from staff — the screen says so next to the switch.
 *
 * A few celebratory words ("congrats", "love", "cheers", "dance") shimmer in a
 * message and send up a burst of emoji when they arrive; tapping the word
 * replays it. See src/lib/chat/keywords.ts.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { onAuthStateChanged } from "firebase/auth";
import { doc, getDoc, onSnapshot } from "firebase/firestore";
import { BOTTOM_TAB_BAR_HEIGHT } from "@/components/nav/BottomTabBar";
import { AppShell } from "@/components/layout/AppShell";
import { getFirebase } from "@/lib/firebase/client";
import {
  chatMessagesQuery,
  conciergeRoomId,
  newChatMessageId,
  sendChatMessage,
  type ChatMessage,
} from "@/lib/firebase/chat";
import { firstEffect, segmentMessage } from "@/lib/chat/keywords";
import { useKeywordBursts, type FireBurst } from "./KeywordBursts";
import type { Tier } from "@/content/wedding";

type RoomTab = "group" | "concierge";

/**
 * Ids of this guest's own anonymous posts, so they still show on the right as
 * "mine" — the post itself carries no uid. Per device; on another phone the
 * guest sees their old anonymous posts as everyone else does.
 */
function anonIdsKey(uid: string) {
  return `shorelines.chat.anonIds.${uid}`;
}

function readAnonIds(uid: string): Set<string> {
  try {
    const raw = window.localStorage.getItem(anonIdsKey(uid));
    const list: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(list) ? list.filter((x) => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

function writeAnonIds(uid: string, ids: Set<string>) {
  try {
    // The newest 200 are plenty for one wedding's worth of chat.
    window.localStorage.setItem(anonIdsKey(uid), JSON.stringify([...ids].slice(-200)));
  } catch {
    // Private mode or a full quota: the post still sends, it just shows on the
    // left like everyone else's.
  }
}

export function ChatScreen({
  tier,
  anonymousAllowed = true,
}: {
  tier: Tier;
  anonymousAllowed?: boolean;
}) {
  const t = useTranslations("chat");
  const { fire, layer } = useKeywordBursts();

  const [uid, setUid] = useState<string | null>(null);
  // Chat no longer signs anyone in on its own: a guest arrives here from the
  // venue QR (`/join`) already signed in, or is sent there. `authReady` keeps
  // the sign-in card from flashing before the persisted session is read back.
  const [authReady, setAuthReady] = useState(false);
  const [displayName, setDisplayName] = useState<string | null>(null);
  // A throwaway anonymous Firebase session can chat by name, but can't post
  // anonymously: staff would have nobody behind the post to find.
  const [hasRealAccount, setHasRealAccount] = useState(false);
  const [activeTab, setActiveTab] = useState<RoomTab>("group");
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [anonymous, setAnonymous] = useState(false);
  const [anonAllowed, setAnonAllowed] = useState(anonymousAllowed);
  const [myAnonIds, setMyAnonIds] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const { auth, db } = getFirebase();
    return onAuthStateChanged(auth, async (user) => {
      setAuthReady(true);
      if (!user) {
        setUid(null);
        setDisplayName(null);
        setHasRealAccount(false);
        setMyAnonIds(new Set());
        return;
      }
      setUid(user.uid);
      setHasRealAccount(!user.isAnonymous);
      setMyAnonIds(readAnonIds(user.uid));
      // Name chain: the RSVP's first party member, then the Google profile
      // name, then nothing (the callable falls back to "Guest"). A Google
      // guest has no `rsvps/{uid}` doc, and an anonymous one has neither.
      let name: unknown;
      try {
        const snap = await getDoc(doc(db, "rsvps", user.uid));
        name = snap.exists() ? snap.data().party?.[0]?.name : undefined;
      } catch {
        name = undefined;
      }
      const fromRsvp = typeof name === "string" ? name.trim() : "";
      const fromProfile = user.displayName?.trim() ?? "";
      setDisplayName(fromRsvp || fromProfile || null);
    });
  }, []);

  const roomId = activeTab === "group" ? "group" : uid ? conciergeRoomId(uid) : null;
  const canPostAnonymously = activeTab === "group" && anonAllowed && hasRealAccount;
  const postingAnonymously = canPostAnonymously && anonymous;

  async function handleSend() {
    const trimmed = text.trim();
    if (!trimmed || !roomId || !uid || sending) return;
    setSending(true);
    setError(null);
    const { db } = getFirebase();
    const messageId = newChatMessageId(db, roomId);
    if (postingAnonymously) {
      // Recorded before the send so the post lands on the right the moment
      // the snapshot brings it in, not a beat later when the call returns.
      const next = new Set(myAnonIds).add(messageId);
      setMyAnonIds(next);
      writeAnonIds(uid, next);
    }
    try {
      await sendChatMessage(
        roomId,
        trimmed,
        displayName ?? undefined,
        postingAnonymously ? { anonymous: true, messageId } : { messageId }
      );
      setText("");
    } catch (cause) {
      const code = (cause as { code?: string } | null)?.code;
      if (postingAnonymously && code === "functions/failed-precondition") {
        // Switched off since this page loaded (or this account can't): fall
        // back to posting by name, and let the server's message say why.
        setAnonymous(false);
        setAnonAllowed(false);
      }
      setError(cause instanceof Error ? cause.message : t("sendFailed"));
    } finally {
      setSending(false);
    }
  }

  if (authReady && !uid) {
    return (
      <AppShell tab="chat" tier={tier}>
        <header className="flex-none px-6 pt-8 pb-3">
          <h1 className="font-serif text-2xl text-deeptide">{t("title")}</h1>
        </header>
        <div
          className="flex flex-1 items-start justify-center px-6 pt-6"
          style={{ paddingBottom: BOTTOM_TAB_BAR_HEIGHT + 24 }}
        >
          <div className="w-full max-w-sm rounded-card bg-card p-5 text-center">
            <h2 className="font-serif text-xl text-deeptide">
              {t("signInTitle")}
            </h2>
            <p className="mt-2 font-sans text-sm leading-[1.6] text-driftwood-soft">
              {t("signInBody")}
            </p>
            <Link
              href="/join?next=/chat"
              className="mt-5 block rounded-pill bg-coral py-3.5 font-sans text-[15px] font-medium text-foam transition-colors hover:bg-coral-deep"
            >
              {t("signInCta")}
            </Link>
          </div>
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell tab="chat" tier={tier}>
      <header className="flex-none px-6 pt-8 pb-3">
        <h1 className="font-serif text-2xl text-deeptide">{t("title")}</h1>
        <div className="mt-4 flex gap-2 rounded-full bg-driftwood/[0.06] p-1">
          <button
            type="button"
            onClick={() => setActiveTab("group")}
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
            onClick={() => setActiveTab("concierge")}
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
          myAnonIds={myAnonIds}
          onBurst={fire}
          emptyLabel={activeTab === "group" ? t("emptyGroup") : t("emptyConcierge")}
          staffLabel={t("staffBadge")}
          anonymousName={t("anonymousName")}
          youAnonymouslyLabel={t("youAnonymously")}
          extraBottom={canPostAnonymously ? 40 : 0}
        />
      ) : (
        <div
          className="flex-1"
          style={{ paddingBottom: BOTTOM_TAB_BAR_HEIGHT + 24 }}
        />
      )}

      <div
        className="fixed inset-x-0 z-30 mx-auto w-full max-w-content bg-sand/[0.96] px-4 pt-2 backdrop-blur-md"
        style={{
          bottom: BOTTOM_TAB_BAR_HEIGHT,
          paddingBottom: "max(8px, env(safe-area-inset-bottom))",
        }}
      >
        {error ? <p className="mb-1.5 px-1 text-xs text-coral-ink">{error}</p> : null}
        {canPostAnonymously ? (
          <div className="mb-2 flex items-center gap-2.5 px-1">
            <button
              type="button"
              role="switch"
              aria-checked={anonymous}
              onClick={() => setAnonymous((on) => !on)}
              className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
                anonymous ? "bg-deeptide" : "bg-driftwood/[0.18]"
              }`}
            >
              <span className="sr-only">{t("anonymousToggle")}</span>
              <span
                aria-hidden
                className={`absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-sand shadow-sm transition-transform ${
                  anonymous ? "translate-x-4" : ""
                }`}
              />
            </button>
            <p className="text-xs leading-snug text-driftwood-soft">
              <span className="font-medium text-driftwood">{t("anonymousToggle")}</span>
              {anonymous ? ` · ${t("anonymousHint")}` : null}
            </p>
          </div>
        ) : null}
        <div className="flex items-end gap-2 pb-2">
          <textarea
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void handleSend();
              }
            }}
            rows={1}
            placeholder={
              activeTab !== "group"
                ? t("placeholderConcierge")
                : postingAnonymously
                  ? t("placeholderAnonymous")
                  : t("placeholderGroup")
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
      </div>
      {layer}
    </AppShell>
  );
}

function ChatMessageList({
  roomId,
  uid,
  myAnonIds,
  onBurst,
  emptyLabel,
  staffLabel,
  anonymousName,
  youAnonymouslyLabel,
  extraBottom,
}: {
  roomId: string;
  uid: string | null;
  myAnonIds: Set<string>;
  onBurst: FireBurst;
  emptyLabel: string;
  staffLabel: string;
  anonymousName: string;
  youAnonymouslyLabel: string;
  extraBottom: number;
}) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const listRef = useRef<HTMLDivElement | null>(null);
  // Ids already on screen. `null` until the first snapshot: the history a
  // guest opens the room to never fires a burst, only messages that arrive
  // while they're watching.
  const seen = useRef<Set<string> | null>(null);

  useEffect(() => {
    const { db } = getFirebase();
    return onSnapshot(
      chatMessagesQuery(db, roomId),
      (snap) => {
        const next = snap.docs.map((docSnap) => ({
          id: docSnap.id,
          ...(docSnap.data() as Omit<ChatMessage, "id">),
        }));
        if (seen.current === null) {
          seen.current = new Set(next.map((m) => m.id));
        } else {
          const arrived = next.filter((m) => !seen.current!.has(m.id));
          for (const m of arrived) seen.current.add(m.id);
          const effect = arrived
            .map((m) => firstEffect(m.text))
            .findLast((e) => e !== null);
          if (effect) onBurst(effect);
        }
        setMessages(next);
      },
      // Refused once the guest signs out; the screen swaps to its sign-in card.
      () => setMessages([])
    );
  }, [roomId, onBurst]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [messages]);

  return (
    <div
      ref={listRef}
      className="flex-1 space-y-3 overflow-y-auto px-6 pt-1"
      style={{ paddingBottom: BOTTOM_TAB_BAR_HEIGHT + 24 + extraBottom }}
    >
      {messages.length === 0 ? (
        <p className="pt-8 text-center text-sm text-driftwood-faint">{emptyLabel}</p>
      ) : null}
      {messages.map((message) => {
        const mine = message.anonymous
          ? myAnonIds.has(message.id)
          : message.ownerUid === uid && message.authorRole === "guest";
        return (
          <div
            key={message.id}
            className={`flex ${mine ? "justify-end" : "justify-start"}`}
          >
            <div
              className={`max-w-[80%] rounded-2xl px-4 py-2 text-sm md:max-w-sm ${
                mine
                  ? "bg-deeptide text-sand"
                  : message.authorRole === "staff"
                    ? "bg-coral/[0.16] text-driftwood"
                    : message.anonymous
                      ? "border border-dashed border-driftwood/25 bg-driftwood/[0.04] text-driftwood"
                      : "bg-driftwood/[0.08] text-driftwood"
              }`}
            >
              {mine && message.anonymous ? (
                <p className="mb-0.5 text-[11px] font-medium tracking-wide text-sand/70">
                  {youAnonymouslyLabel}
                </p>
              ) : !mine ? (
                <p className="mb-0.5 text-[11px] font-medium tracking-wide text-driftwood-faint">
                  {message.anonymous ? anonymousName : message.name}
                  {message.authorRole === "staff" ? ` · ${staffLabel}` : ""}
                </p>
              ) : null}
              <MessageText text={message.text} onDark={mine} onBurst={onBurst} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

function MessageText({
  text,
  onDark,
  onBurst,
}: {
  text: string;
  onDark: boolean;
  onBurst: FireBurst;
}) {
  const replay = useCallback(
    (effect: Parameters<FireBurst>[0], target: HTMLElement) => {
      const rect = target.getBoundingClientRect();
      onBurst(effect, { x: rect.left + rect.width / 2, y: rect.top });
    },
    [onBurst]
  );

  return (
    <p className="whitespace-pre-wrap">
      {segmentMessage(text).map((segment, i) =>
        segment.effect ? (
          <span
            key={i}
            role="button"
            tabIndex={0}
            className="chat-kw cursor-pointer"
            data-effect={segment.effect}
            data-on-dark={onDark ? "" : undefined}
            onClick={(event) => replay(segment.effect!, event.currentTarget)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                replay(segment.effect!, event.currentTarget);
              }
            }}
          >
            {segment.text}
          </span>
        ) : (
          <span key={i}>{segment.text}</span>
        )
      )}
    </p>
  );
}
