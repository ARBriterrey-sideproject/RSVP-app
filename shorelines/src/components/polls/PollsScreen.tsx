"use client";

/**
 * Guest-facing polls — its own page, reached from the "Ongoing polls" card on
 * the Today screen (same nav treatment as /memories), apart from chat.
 *
 * Answers are hidden until a poll closes: an open poll shows only turnout
 * ("23 of 50 have voted") and whether you've voted. Once it closes, the
 * results unlock (pollTallies becomes readable) and render as bars.
 * When it opens and closes is the server's call — see "Live polls" in
 * functions/src/index.ts.
 */

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { FirebaseError } from "firebase/app";
import type { User } from "firebase/auth";
import { onSnapshot } from "firebase/firestore";
import { AppShell } from "@/components/layout/AppShell";
import { getFirebase } from "@/lib/firebase/client";
import { watchGuestSession } from "@/lib/firebase/guestSession";
import {
  castVote,
  joinPollPool,
  myPollVoteRef,
  pollFromDoc,
  pollsQuery,
  pollTallyFromDoc,
  pollTallyRef,
  type Poll,
  type PollTally,
} from "@/lib/firebase/polls";
import { useGuestRsvp } from "@/components/today/useGuestRsvp";
import { isRemoteGuest } from "@/lib/guest/remote";
import type { EventId } from "@/content/schema";
import { tierCode, type Tier } from "@/content/wedding";
import { SuggestPoll } from "./SuggestPoll";

export interface PollEventInfo {
  id: EventId;
  name: string;
  endsAt: string;
}

function ResultBar({
  label,
  count,
  total,
  mine,
  leader,
}: {
  label: string;
  count: number;
  total: number;
  mine: boolean;
  leader: boolean;
}) {
  const pct = total > 0 ? Math.round((count / total) * 100) : 0;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between font-sans text-[12.5px] text-driftwood">
        <span className={leader ? "font-medium text-deeptide" : ""}>
          {label}
          {mine ? " ✓" : ""}
        </span>
        <span className="text-driftwood-soft">{pct}%</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-driftwood/10">
        <div
          className={`h-full rounded-full ${leader ? "bg-deeptide" : "bg-driftwood/30"}`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

function Turnout({ poll }: { poll: Poll }) {
  const t = useTranslations("polls");
  const pct =
    poll.eligibleCount > 0 ? Math.min(100, (poll.voteCount / poll.eligibleCount) * 100) : 0;
  return (
    <div className="mt-3">
      <div className="h-1 overflow-hidden rounded-full bg-driftwood/10">
        <div className="h-full rounded-full bg-deeptide/60" style={{ width: `${pct}%` }} />
      </div>
      <p className="mt-1.5 font-sans text-[11px] text-driftwood-faint">
        {poll.eligibleCount > 0
          ? t("turnout", { count: poll.voteCount, total: poll.eligibleCount })
          : t("voteCount", { count: poll.voteCount })}
      </p>
    </div>
  );
}

function PollCard({
  poll,
  uid,
  canVote,
  eventName,
  joinHref,
}: {
  poll: Poll;
  uid: string | null;
  canVote: boolean;
  eventName: string | null;
  /** The venue sign-in, for a guest who still has to say whether they RSVP'd. */
  joinHref: string;
}) {
  const t = useTranslations("polls");
  const [myOptionId, setMyOptionId] = useState<string | null>(null);
  const [tally, setTally] = useState<PollTally | null>(null);
  const [voting, setVoting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsRsvpCheck, setNeedsRsvpCheck] = useState(false);

  useEffect(() => {
    if (!uid) return;
    const { db } = getFirebase();
    return onSnapshot(
      myPollVoteRef(db, poll.id, uid),
      (snap) => setMyOptionId(snap.exists() ? (snap.get("optionId") as string) : null),
      () => setMyOptionId(null)
    );
  }, [poll.id, uid]);

  // Only subscribe once closed: before that the rules refuse it anyway.
  useEffect(() => {
    if (poll.status !== "closed") return;
    const { db } = getFirebase();
    return onSnapshot(
      pollTallyRef(db, poll.id),
      (snap) => setTally(pollTallyFromDoc(snap)),
      () => setTally(null)
    );
  }, [poll.id, poll.status]);

  async function handleVote(optionId: string) {
    if (!uid || voting || myOptionId) return;
    setVoting(true);
    setError(null);
    try {
      await castVote(poll.id, optionId);
    } catch (cause) {
      const reason = (cause as { details?: { reason?: string } }).details?.reason;
      if (reason === "rsvp-check") {
        setNeedsRsvpCheck(true);
        return;
      }
      setError(
        cause instanceof FirebaseError && cause.message ? cause.message : t("voteFailed")
      );
    } finally {
      setVoting(false);
    }
  }

  const ranked = useMemo(() => {
    if (!tally) return [];
    return [...poll.options].sort(
      (a, b) => (tally.counts[b.id] ?? 0) - (tally.counts[a.id] ?? 0)
    );
  }, [poll.options, tally]);
  const topCount = ranked.length > 0 ? (tally?.counts[ranked[0].id] ?? 0) : 0;

  return (
    <div className="rounded-card border border-driftwood/[0.08] bg-foam px-5 py-4.5">
      {eventName ? (
        <p className="font-sans text-[9.5px] font-semibold uppercase tracking-[0.2em] text-driftwood-faint">
          {eventName}
        </p>
      ) : null}
      <div className="mt-1 flex items-baseline justify-between gap-2">
        <p className="font-sans text-[14.5px] font-medium leading-snug text-driftwood">
          {poll.question}
        </p>
        {poll.status === "closed" && (
          <span className="flex-none font-sans text-[10px] uppercase tracking-[0.14em] text-driftwood-faint">
            {t("closed")}
          </span>
        )}
      </div>

      {error ? <p className="mt-2 font-sans text-[12px] text-coral-ink">{error}</p> : null}
      {needsRsvpCheck ? (
        <p className="mt-2 font-sans text-[12px] text-driftwood-soft">
          {t("rsvpCheck")}{" "}
          <Link href={joinHref} className="font-medium text-coral-ink underline underline-offset-4">
            {t("rsvpCheckLink")}
          </Link>
        </p>
      ) : null}

      {poll.status === "scheduled" ? (
        <p className="mt-2 font-sans text-[12.5px] text-driftwood-soft">
          {t("opensAtStart", { event: eventName ?? "" })}
        </p>
      ) : null}

      {poll.status === "open" ? (
        myOptionId ? (
          <>
            <p className="mt-2 font-sans text-[12.5px] text-driftwood-soft">
              {t("voted", {
                choice: poll.options.find((o) => o.id === myOptionId)?.label ?? "",
              })}
            </p>
            <Turnout poll={poll} />
          </>
        ) : (
          <>
            <div className="mt-3 flex flex-col gap-2">
              {poll.options.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  onClick={() => void handleVote(option.id)}
                  disabled={voting || !canVote}
                  className="rounded-pill border border-deeptide/30 px-3.5 py-2.5 text-left font-sans text-[13px] font-medium text-deeptide disabled:opacity-40"
                >
                  {option.label}
                </button>
              ))}
            </div>
            {!canVote ? (
              <p className="mt-2 font-sans text-[11.5px] text-driftwood-faint">{t("signInToVote")}</p>
            ) : null}
            <Turnout poll={poll} />
          </>
        )
      ) : null}

      {poll.status === "closed" ? (
        tally ? (
          <div className="mt-3 flex flex-col gap-2.5">
            {ranked.map((option) => (
              <ResultBar
                key={option.id}
                label={option.label}
                count={tally.counts[option.id] ?? 0}
                total={tally.total}
                mine={myOptionId === option.id}
                leader={topCount > 0 && (tally.counts[option.id] ?? 0) === topCount}
              />
            ))}
            <p className="mt-0.5 font-sans text-[11px] text-driftwood-faint">
              {t("voteCount", { count: tally.total })}
            </p>
          </div>
        ) : (
          <p className="mt-2 font-sans text-[12px] text-driftwood-faint">
            {t("voteCount", { count: poll.voteCount })}
          </p>
        )
      ) : null}
    </div>
  );
}

export function PollsScreen({ tier, events }: { tier: Tier; events: PollEventInfo[] }) {
  const t = useTranslations("polls");
  const [user, setUser] = useState<User | null>(null);
  const [polls, setPolls] = useState<Poll[]>([]);
  const { loaded, perEventAttendance } = useGuestRsvp();
  const remote = isRemoteGuest({ loaded, perEventAttendance });

  useEffect(() => {
    const { auth } = getFirebase();
    return watchGuestSession(auth, setUser);
  }, []);

  useEffect(() => {
    if (!user) return;
    const { db } = getFirebase();
    return onSnapshot(
      pollsQuery(db),
      (snap) => setPolls(snap.docs.map((d) => pollFromDoc(d))),
      () => setPolls([])
    );
  }, [user]);

  const eventNames = useMemo(
    () => new Map(events.map((event) => [event.id, event.name])),
    [events]
  );
  // Polls of events that aren't on this guest's schedule (hidden, private) stay out.
  const visible = useMemo(
    () => polls.filter((p) => p.eventId !== null && eventNames.has(p.eventId)),
    [polls, eventNames]
  );
  const livePolls = visible.filter((p) => p.status === "open");
  const upcomingPolls = visible.filter((p) => p.status === "scheduled");
  const closedPolls = visible.filter((p) => p.status === "closed");

  // Any session may vote, anonymous included — guests don't sign in (29 Dec
  // 2026). A walk-in counts toward the pool of every event with an open poll.
  const canVote = Boolean(user);
  const liveEventKey = [...new Set(livePolls.map((p) => p.eventId))].sort().join(",");
  useEffect(() => {
    if (!canVote || !liveEventKey) return;
    for (const eventId of liveEventKey.split(",")) {
      void joinPollPool(eventId as EventId).catch(() => {});
    }
  }, [canVote, liveEventKey]);

  const card = (poll: Poll) => (
    <PollCard
      key={poll.id}
      poll={poll}
      uid={user?.uid ?? null}
      canVote={canVote}
      eventName={poll.eventId ? (eventNames.get(poll.eventId) ?? null) : null}
      joinHref={`/join?next=${encodeURIComponent(`/polls?tier=${tierCode(tier)}`)}`}
    />
  );

  return (
    <AppShell bell={!remote}>
      <header className="flex-none px-6 pt-8 pb-3">
        <Link
          href={`/?tier=${tierCode(tier)}`}
          className="font-sans text-[12.5px] font-medium text-driftwood-faint"
        >
          {t("back")}
        </Link>
        <h1 className="mt-2 font-serif text-2xl text-deeptide">{t("title")}</h1>
      </header>

      <div className="flex-1 overflow-y-auto px-6 pb-8">
        {remote ? (
          <p className="pt-8 text-center font-sans text-sm text-driftwood-faint">
            {t("remoteNote")}
          </p>
        ) : null}

        {!remote && user ? (
          <SuggestPoll
            uid={user.uid}
            canSuggest={canVote}
            events={events}
            joinHref={`/join?next=${encodeURIComponent(`/polls?tier=${tierCode(tier)}`)}`}
          />
        ) : null}

        {!remote && visible.length === 0 ? (
          <p className="pt-8 text-center font-sans text-sm text-driftwood-faint">{t("empty")}</p>
        ) : null}

        {!remote && livePolls.length > 0 && <div className="flex flex-col gap-3">{livePolls.map(card)}</div>}

        {!remote && upcomingPolls.length > 0 && (
          <div className="mt-6 flex flex-col gap-3">
            <p className="font-sans text-[9.5px] font-semibold uppercase tracking-[0.28em] text-driftwood-faint">
              {t("upcomingSection")}
            </p>
            {upcomingPolls.map(card)}
          </div>
        )}

        {!remote && closedPolls.length > 0 && (
          <div className="mt-6 flex flex-col gap-3">
            <p className="font-sans text-[9.5px] font-semibold uppercase tracking-[0.28em] text-driftwood-faint">
              {t("closedSection")}
            </p>
            {closedPolls.map(card)}
          </div>
        )}
      </div>
    </AppShell>
  );
}
