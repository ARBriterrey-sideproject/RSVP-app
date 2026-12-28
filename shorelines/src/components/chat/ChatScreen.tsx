"use client";

/**
 * GUEST CHAT — one open group room everyone (attending or watching from afar,
 * plus staff) can read, and a coordinators tab. On 28 Dec 2026 the couple
 * replaced the private concierge thread with the coordinators' phone numbers
 * (`config/live`'s emergency contacts, tap to call): a call reaches someone at
 * the venue faster than a message staff might not see. The server still
 * accepts `dm_{uid}` sends; this screen no longer offers them.
 *
 * Who may do what in the group room, mirrored from the server so the UI never
 * offers something it will refuse:
 * - Reading needs a session. Like /polls and /photos, a visitor with none is
 *   signed in anonymously on mount — enough to read, not to post.
 * - Posting and reporting need a verified phone (`isVerified`). An anonymous
 *   session sees a "Verify your number to join" link to /rsvp's phone gate
 *   instead of the composer.
 * - `chatOpen === false` pauses the group room for everyone. The coordinators'
 *   numbers stay on their tab regardless.
 *
 * - A verified guest may also post as "Anonymous" in the group room (unless
 *   the coordinators have switched that off). It hides them from other
 *   guests, not from staff — the screen says so next to the switch.
 *
 * A few celebratory words ("congrats", "love", "cheers", "dance") shimmer in a
 * message and send up a burst of emoji when they arrive; tapping the word
 * replays it. See src/lib/chat/keywords.ts.
 *
 * Server refusals arrive as codes (`chat_closed`, `verify_required`,
 * `profanity`, `anonymous_off`, …) and are always mapped to a translated
 * sentence; a raw code never reaches the screen.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { termsHref } from "@/lib/terms";
import type { User } from "firebase/auth";
import { onSnapshot } from "firebase/firestore";
import { BOTTOM_TAB_BAR_HEIGHT } from "@/components/nav/BottomTabBar";
import { AppShell } from "@/components/layout/AppShell";
import { useGuestRsvp } from "@/components/today/useGuestRsvp";
import { useFamilyVisit } from "@/components/today/useFamilyVisit";
import { chatJoinTarget } from "@/lib/guest/familyVisit";
import { getFirebase } from "@/lib/firebase/client";
import { isVerified, watchGuestSession } from "@/lib/firebase/guestSession";
import {
  chatMessagesQuery,
  newChatMessageId,
  reportChatMessage,
  sendChatMessage,
  type ChatMessage,
} from "@/lib/firebase/chat";
import { firstEffect, segmentMessage } from "@/lib/chat/keywords";
import { useKeywordBursts, type FireBurst } from "./KeywordBursts";
import { ContactRow } from "@/components/contacts/ContactRow";
import { PlainList } from "@/components/levels";
import { isRemoteGuest } from "@/lib/guest/remote";
import { rsvpHref, tierCode, type EmergencyContact, type Tier } from "@/content/wedding";

type RoomTab = "group" | "coordinators";

const MAX_CHAT_LEN = 500;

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

/** The message keys under `chat.errors` — never a raw server code. */
type ChatErrorKey =
  | "chatClosed"
  | "anonymousOff"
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
    case "anonymous_off":
      return "anonymousOff";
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

export function ChatScreen({
  tier,
  chatOpen,
  anonymousAllowed = true,
  contacts = [],
}: {
  tier: Tier;
  chatOpen: boolean;
  anonymousAllowed?: boolean;
  /** The coordinators' numbers — `config/live`'s emergency contacts. */
  contacts?: EmergencyContact[];
}) {
  const t = useTranslations("chat");
  const tTerms = useTranslations("terms");
  const tToday = useTranslations("today");
  const { fire, layer } = useKeywordBursts();

  const [user, setUser] = useState<User | null>(null);
  const [authSettled, setAuthSettled] = useState(false);
  const [activeTab, setActiveTab] = useState<RoomTab>("group");
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<ChatErrorKey | null>(null);
  // The server said the room is closed before the one-minute cached read did.
  const [closedByServer, setClosedByServer] = useState(false);
  const [anonymous, setAnonymous] = useState(false);
  const [anonAllowed, setAnonAllowed] = useState(anonymousAllowed);
  const [myAnonIds, setMyAnonIds] = useState<Set<string>>(() => new Set());
  // The composer is fixed over the message list and its height changes (error
  // line, paused notice, verify link), so it is measured rather than assumed.
  const composerRef = useRef<HTMLDivElement | null>(null);
  const [composerHeight, setComposerHeight] = useState(0);

  const { storedTier, guestName, loaded, failed, perEventAttendance } = useGuestRsvp();
  const remote = isRemoteGuest({ loaded, perEventAttendance });
  // A remembered family device with no reply of its own is not sent to /rsvp to
  // "verify" — that is the form the family page exists to keep it out of. It
  // goes to the venue sign-in instead. See `familyVisit.ts`.
  const family = useFamilyVisit({
    loaded,
    failed,
    hasReply: perEventAttendance !== null,
  });
  const joinLink = chatJoinTarget({
    family: family.showFamilyCard,
    rsvpHref: rsvpHref(storedTier ?? tier),
  });

  useEffect(() => {
    const { auth } = getFirebase();
    return watchGuestSession(auth, (next) => {
      setUser(next);
      setMyAnonIds(next ? readAnonIds(next.uid) : new Set());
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
  const roomId = uid && activeTab === "group" ? "group" : null;
  // Anonymous to other guests, never to staff: only a verified number may hide
  // its name, so there is always someone behind the post for staff to find.
  const canPostAnonymously =
    activeTab === "group" && anonAllowed && verified && !groupPaused;
  const postingAnonymously = canPostAnonymously && anonymous;

  async function handleSend() {
    const trimmed = text.trim();
    if (!trimmed || !roomId || sending) return;
    setSending(true);
    setError(null);
    const { db } = getFirebase();
    const messageId = newChatMessageId(db, roomId);
    if (postingAnonymously && uid) {
      // Remembered before the send so the snapshot (which can beat the
      // callable's reply) already shows the post as this guest's own.
      const next = new Set(myAnonIds).add(messageId);
      setMyAnonIds(next);
      writeAnonIds(uid, next);
    }
    try {
      await sendChatMessage(
        roomId,
        trimmed,
        guestName ?? undefined,
        postingAnonymously ? { anonymous: true, messageId } : { messageId }
      );
      if (roomId === "group") setClosedByServer(false);
      // Only clear what was sent — the listener can show the message before
      // the callable resolves, and the guest may already be typing the next.
      setText((current) => (current.trim() === trimmed ? "" : current));
    } catch (cause) {
      const key = chatErrorKey(cause, "sendFailed");
      if (key === "anonymousOff") {
        // Switched off since this page loaded: fall back to posting by name.
        setAnonymous(false);
        setAnonAllowed(false);
        setError(key);
      } else if (key === "chatClosed" && roomId === "group") {
        setClosedByServer(true);
      } else {
        setError(key);
      }
    } finally {
      setSending(false);
    }
  }

  const showComposer = roomId !== null && !groupPaused && verified;

  // Everything covering the bottom of the list, plus a little air.
  const bottomInset = BOTTOM_TAB_BAR_HEIGHT + composerHeight + 12;

  return (
    <AppShell tab="chat" tier={tier}>
      <header className="flex-none px-6 pt-8 pb-3">
        <h1 className="font-serif text-2xl text-deeptide">{t("title")}</h1>
        {/* Under the title, not beside it: the top-right corner belongs to
            the language switcher and the bell (AppShell). */}
        <Link
          href={termsHref(tierCode(tier), "chat")}
          className="mt-1 inline-block font-sans text-[12px] text-driftwood-faint underline underline-offset-4"
        >
          {tTerms("linkLabel")}
        </Link>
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
              setActiveTab("coordinators");
              setClosedByServer(false);
              setError(null);
            }}
            className={`flex-1 rounded-full py-2 text-sm font-medium transition-colors ${
              activeTab === "coordinators"
                ? "bg-sand text-deeptide shadow-sm"
                : "text-driftwood-faint"
            }`}
          >
            {t("tabCoordinators")}
          </button>
        </div>
      </header>

      {activeTab === "coordinators" ? (
        <div className="flex-1 overflow-y-auto px-6 pt-2" style={{ paddingBottom: bottomInset }}>
          <p className="font-sans text-[13px] leading-[1.5] text-driftwood-soft">
            {contacts.length > 0 ? t("contactsIntro") : t("contactsEmpty")}
          </p>
          {contacts.length > 0 ? (
            <PlainList>
              {contacts.map((contact) => (
                <ContactRow key={contact.id} contact={contact} cta={tToday("contacts.call")} />
              ))}
            </PlainList>
          ) : null}
        </div>
      ) : roomId ? (
        <ChatMessageList
          key={roomId}
          roomId={roomId}
          uid={uid}
          canReport={activeTab === "group" && verified}
          myAnonIds={myAnonIds}
          onBurst={fire}
          emptyLabel={t("emptyGroup")}
          staffLabel={t("staffBadge")}
          anonymousName={t("anonymousName")}
          youAnonymouslyLabel={t("youAnonymously")}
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
              href={joinLink.href}
              className="inline-block rounded-full bg-deeptide px-5 py-2.5 text-sm font-medium text-sand"
            >
              {joinLink.family ? t("joinVenue") : t("verifyToJoin")}
            </Link>
            <p className="mt-1 text-xs text-driftwood-faint">
              {joinLink.family ? t("joinVenueBody") : t("verifyBody")}
            </p>
          </div>
        ) : showComposer ? (
          <>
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
                postingAnonymously ? t("placeholderAnonymous") : t("placeholderGroup")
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
          </>
        ) : null}
      </div>
      {layer}
    </AppShell>
  );
}

function ChatMessageList({
  roomId,
  uid,
  canReport,
  myAnonIds,
  onBurst,
  emptyLabel,
  staffLabel,
  anonymousName,
  youAnonymouslyLabel,
  onReportError,
  bottomInset,
}: {
  roomId: string;
  uid: string | null;
  canReport: boolean;
  myAnonIds: Set<string>;
  onBurst: FireBurst;
  emptyLabel: string;
  staffLabel: string;
  anonymousName: string;
  youAnonymouslyLabel: string;
  onReportError: (key: ChatErrorKey) => void;
  bottomInset: number;
}) {
  const t = useTranslations("chat");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [reported, setReported] = useState<ReadonlySet<string>>(new Set());
  const [reporting, setReporting] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  // Ids already on screen. `null` until the first snapshot: the history a
  // guest opens the room to never fires a burst, only messages that arrive
  // while they're watching.
  const seen = useRef<Set<string> | null>(null);
  // Whether the reader is at the newest message rather than back in history.
  const pinnedRef = useRef(true);

  useEffect(() => {
    const { db } = getFirebase();
    return onSnapshot(
      chatMessagesQuery(db, roomId, { staff: false }),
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
      () => setMessages([])
    );
  }, [roomId, onBurst]);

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
        const mine = message.anonymous
          ? myAnonIds.has(message.id)
          : message.ownerUid === uid && message.authorRole === "guest";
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
