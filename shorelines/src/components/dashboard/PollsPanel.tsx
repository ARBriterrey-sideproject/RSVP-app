"use client";

import { useEffect, useMemo, useState } from "react";
import { onSnapshot } from "firebase/firestore";
import { getFirebase } from "@/lib/firebase/client";
import {
  DEFAULT_POLL_SETTINGS,
  createPoll,
  deletePoll,
  pollFromDoc,
  pollTallyFromDoc,
  pollTallyRef,
  pollsQuery,
  setPollState,
  updatePollSettings,
  type LockMode,
  type Poll,
  type PollCloseReason,
  type PollOption,
  type PollSettings,
  type PollTally,
  type VoterPool,
} from "@/lib/firebase/polls";
import type { EventId, WeddingConfig, WeddingOverlay } from "@/content/schema";
import { updateWeddingLive } from "@/lib/firebase/liveConfig";
import { useStaffAuth } from "./StaffAuthProvider";
import { Field, PanelNote } from "./panelKit";
import { PollSuggestionsQueue } from "./PollSuggestionsQueue";

/**
 * Staff run polls from here: write a question and its choices for one event,
 * pick when it closes, and watch the count live (guests see only turnout
 * until it closes). A poll opens by itself when its event starts; "Open now"
 * and "Close now" override that. See "Live polls" in functions/src/index.ts.
 */

const LOCK_LABELS: Record<LockMode, string> = {
  ranking: "Full ranking settled",
  winner: "Winner settled",
  off: "Don't close early",
};

const POOL_LABELS: Record<VoterPool, string> = {
  rsvp: "Guests who RSVP'd yes",
  everyone: "RSVP'd guests + QR walk-ins",
};

const REASON_LABELS: Record<PollCloseReason, string> = {
  time: "time ran out",
  percent: "turnout reached",
  locked: "result settled",
  everyone: "everyone voted",
  staff: "closed by staff",
};

function eventName(eventId: EventId | null, config: WeddingConfig): string | null {
  if (!eventId) return null;
  return config.events.find((event) => event.id === eventId)?.name ?? eventId;
}

function numberOrNull(value: string): number | null {
  const n = Number(value);
  return value.trim() !== "" && Number.isFinite(n) && n > 0 ? n : null;
}

function Select<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: Record<T, string>;
  onChange: (value: T) => void;
}) {
  return (
    <label className="block rounded-card bg-card px-3.5 py-2.5">
      <span className="block font-sans text-[10px] uppercase tracking-[0.16em] text-driftwood-faint">
        {label}
      </span>
      <select
        value={value}
        onChange={(event) => onChange(event.target.value as T)}
        className="mt-1 w-full bg-transparent font-sans text-[15px] leading-snug text-driftwood outline-none"
      >
        {(Object.keys(options) as T[]).map((key) => (
          <option key={key} value={key}>
            {options[key]}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The close rules, used both for a new poll and to adjust an existing one. */
function SettingsFields({
  settings,
  onChange,
}: {
  settings: PollSettings;
  onChange: (settings: PollSettings) => void;
}) {
  return (
    <div className="flex flex-col gap-2.5">
      <Select
        label="Who can vote"
        value={settings.voterPool}
        options={POOL_LABELS}
        onChange={(voterPool) => onChange({ ...settings, voterPool })}
      />
      <div className="grid grid-cols-2 gap-2.5">
        <Field
          label="Close after (minutes)"
          inputMode="numeric"
          placeholder="No limit"
          value={settings.closeAfterMinutes?.toString() ?? ""}
          onChange={(v) => onChange({ ...settings, closeAfterMinutes: numberOrNull(v) })}
        />
        <Field
          label="Close at turnout (%)"
          inputMode="numeric"
          placeholder="No limit"
          value={settings.closeAtPercent?.toString() ?? ""}
          onChange={(v) => onChange({ ...settings, closeAtPercent: numberOrNull(v) })}
        />
      </div>
      <Select
        label="Close early when"
        value={settings.lockMode}
        options={LOCK_LABELS}
        onChange={(lockMode) => onChange({ ...settings, lockMode })}
      />
      <p className="px-1 font-sans text-[11.5px] leading-snug text-driftwood-faint">
        Whichever comes first closes it. &ldquo;Settled&rdquo; means the votes still to come
        can&rsquo;t change the result. It also closes once everyone has voted.
      </p>
    </div>
  );
}

/**
 * One admin switch for how poll voters are counted. Each stores an "…Off"
 * flag in config/live, so absent means on — see updateWeddingLive.
 */
function VoterSwitch({
  on,
  canEdit,
  onTitle,
  offTitle,
  onBody,
  offBody,
  save,
}: {
  on: boolean;
  canEdit: boolean;
  onTitle: string;
  offTitle: string;
  onBody: string;
  offBody: string;
  save: (on: boolean) => Promise<unknown>;
}) {
  const [value, setValue] = useState(on);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await save(!value);
      setValue(!value);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That didn't save.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="rounded-card bg-white p-3.5 ring-1 ring-hairline/50">
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="font-sans text-[13.5px] font-medium leading-snug text-driftwood">
            {value ? onTitle : offTitle}
          </p>
          <p className="mt-0.5 font-sans text-[11.5px] leading-snug text-driftwood-faint">
            {value ? onBody : offBody}
          </p>
        </div>
        {canEdit ? (
          <button
            type="button"
            role="switch"
            aria-checked={value}
            disabled={saving}
            onClick={() => void toggle()}
            className="shrink-0 rounded-pill px-4 py-2 font-sans text-[13px] font-medium text-driftwood-soft ring-1 ring-hairline/60 hover:text-driftwood disabled:opacity-40"
          >
            {saving ? "Saving…" : value ? "Turn off" : "Turn on"}
          </button>
        ) : null}
      </div>
      {error ? <p className="mt-2 font-sans text-[12px] text-coral-ink">{error}</p> : null}
    </div>
  );
}

function PollResultRow({ label, count, total }: { label: string; count: number; total: number }) {
  const pct = total > 0 ? Math.round((count / total) * 100) : 0;
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex items-center justify-between font-sans text-[12px] text-driftwood">
        <span>{label}</span>
        <span className="text-driftwood-faint">
          {count} · {pct}%
        </span>
      </div>
      <div className="h-1 overflow-hidden rounded-full bg-driftwood/10">
        <div className="h-full rounded-full bg-deeptide/70" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function statusLine(poll: Poll): string {
  if (poll.status === "scheduled") return "Opens when the event starts";
  if (poll.status === "open") return "Open — guests see turnout only";
  return poll.closeReason ? `Closed — ${REASON_LABELS[poll.closeReason]}` : "Closed";
}

function PollRow({
  poll,
  eventLabel,
  busy,
  onAction,
  onSaveSettings,
  onDelete,
}: {
  poll: Poll;
  eventLabel: string | null;
  busy: boolean;
  onAction: (action: "open" | "close") => void;
  onSaveSettings: (settings: PollSettings) => void;
  onDelete: () => void;
}) {
  const [tally, setTally] = useState<PollTally | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<PollSettings>(poll.settings);

  useEffect(() => {
    const { db } = getFirebase();
    return onSnapshot(
      pollTallyRef(db, poll.id),
      (snap) => setTally(pollTallyFromDoc(snap)),
      () => setTally(null)
    );
  }, [poll.id]);

  const total = tally?.total ?? 0;

  return (
    <div className="rounded-card bg-white p-3.5 ring-1 ring-hairline/50">
      <div className="flex items-baseline justify-between gap-2">
        <p className="font-sans text-[14px] font-medium leading-snug text-driftwood">
          {poll.question}
        </p>
        <span className="shrink-0 font-sans text-[10px] uppercase tracking-[0.14em] text-driftwood-faint">
          {poll.status}
        </span>
      </div>
      <p className="mt-0.5 font-sans text-[11.5px] text-driftwood-faint">
        {[eventLabel, statusLine(poll)].filter(Boolean).join(" · ")}
      </p>

      <div className="mt-2.5 flex flex-col gap-2">
        {poll.options.map((option) => (
          <PollResultRow
            key={option.id}
            label={option.label}
            count={tally?.counts[option.id] ?? 0}
            total={total}
          />
        ))}
      </div>

      {editing ? (
        <div className="mt-3 flex flex-col gap-2.5">
          <SettingsFields settings={draft} onChange={setDraft} />
          <div className="flex gap-3">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                onSaveSettings(draft);
                setEditing(false);
              }}
              className="font-sans text-[11.5px] font-medium text-deeptide underline underline-offset-4 disabled:opacity-40"
            >
              Save rules
            </button>
            <button
              type="button"
              onClick={() => {
                setDraft(poll.settings);
                setEditing(false);
              }}
              className="font-sans text-[11.5px] text-driftwood-faint underline underline-offset-4"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      <div className="mt-2.5 flex items-center justify-between gap-3 border-t border-hairline/60 pt-2">
        <p className="font-sans text-[11px] text-driftwood-faint">
          {poll.eligibleCount > 0
            ? `${poll.voteCount} of ${poll.eligibleCount} voted`
            : `${poll.voteCount} votes`}
        </p>
        <div className="flex gap-3">
          {!editing ? (
            <button
              type="button"
              onClick={() => {
                setDraft(poll.settings);
                setEditing(true);
              }}
              className="font-sans text-[11.5px] text-driftwood-soft underline underline-offset-4"
            >
              Rules
            </button>
          ) : null}
          {poll.status === "scheduled" ? (
            <button
              type="button"
              disabled={busy}
              onClick={onDelete}
              className="font-sans text-[11.5px] text-driftwood-soft underline underline-offset-4 disabled:opacity-40"
            >
              Delete
            </button>
          ) : null}
          <button
            type="button"
            disabled={busy}
            onClick={() => onAction(poll.status === "open" ? "close" : "open")}
            className="font-sans text-[11.5px] font-medium text-coral-ink underline underline-offset-4 disabled:opacity-40"
          >
            {poll.status === "open" ? "Close now" : poll.status === "closed" ? "Reopen" : "Open now"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function PollsPanel({
  config,
  overlay,
}: {
  config: WeddingConfig;
  overlay: WeddingOverlay | null;
}) {
  const { state, allows } = useStaffAuth();
  const canSetVoters = allows("managePollVoters");
  const [polls, setPolls] = useState<Poll[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [question, setQuestion] = useState("");
  const [options, setOptions] = useState(["", ""]);
  const [eventId, setEventId] = useState<EventId | "">("");
  const [settings, setSettings] = useState<PollSettings>(DEFAULT_POLL_SETTINGS);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    const { db } = getFirebase();
    return onSnapshot(
      pollsQuery(db),
      (snap) => setPolls(snap.docs.map((d) => pollFromDoc(d))),
      () => setPolls([])
    );
  }, []);

  const groups = useMemo(() => {
    const all = polls ?? [];
    return [
      { title: null, polls: all.filter((p) => p.status === "open") },
      { title: "Scheduled", polls: all.filter((p) => p.status === "scheduled") },
      { title: "Closed", polls: all.filter((p) => p.status === "closed") },
    ];
  }, [polls]);

  const trimmedOptions = options.map((o) => o.trim()).filter(Boolean);
  const canCreate = question.trim().length > 0 && trimmedOptions.length >= 2 && eventId !== "";

  async function run(pollId: string | null, task: () => Promise<void>) {
    setBusyId(pollId);
    setError(null);
    try {
      await task();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That didn't save.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleCreate() {
    if (!canCreate || creating || state.status !== "ready" || !eventId) return;
    setCreating(true);
    await run(null, async () => {
      const pollOptions: PollOption[] = trimmedOptions.map((label, i) => ({
        id: `option-${i}-${Date.now().toString(36)}`,
        label,
      }));
      await createPoll(question.trim(), pollOptions, eventId, settings, state.user.uid);
      setQuestion("");
      setOptions(["", ""]);
    });
    setCreating(false);
  }

  return (
    <div className="mt-3">
      <PanelNote>
        A poll opens by itself when its event starts. Guests see how many have voted, and
        the answers only once it closes.
      </PanelNote>

      {error ? <p className="mt-3 font-sans text-[13px] text-coral-ink">{error}</p> : null}

      <div className="mt-4 flex flex-col gap-2">
        <p className="font-sans text-[10px] uppercase tracking-[0.16em] text-driftwood-faint">
          Counting walk-ins{canSetVoters ? "" : " · admin only"}
        </p>
        <VoterSwitch
          on={overlay?.pollWalkInsAtJoinOff !== true}
          canEdit={canSetVoters}
          onTitle="Counted when they scan in"
          offTitle="Counted when they open polls"
          onBody="A walk-in joins the voter count as soon as they sign in at the venue QR, for the event that's on."
          offBody="A walk-in joins the voter count only once they open the polls page."
          save={(on) => updateWeddingLive({ pollWalkInsAtJoinOff: !on })}
        />
        <VoterSwitch
          on={overlay?.venueRsvpCheckOff !== true}
          canEdit={canSetVoters}
          onTitle="Ask Google sign-ins if they RSVP'd"
          offTitle="Not asking about RSVPs"
          onBody="Someone signing in with Google at the venue is asked whether they RSVP'd by phone, and moved onto that account, so nobody is counted or votes twice."
          offBody="Google sign-ins go straight in. A guest who RSVP'd by phone and also signs in with Google could be counted twice."
          save={(on) => updateWeddingLive({ venueRsvpCheckOff: !on })}
        />
      </div>

      <PollSuggestionsQueue config={config} />

      <div className="mt-4 rounded-card bg-white p-3.5 ring-1 ring-hairline/50">
        <p className="font-sans text-[10px] uppercase tracking-[0.16em] text-driftwood-faint">
          New poll
        </p>
        <div className="mt-2.5 flex flex-col gap-2.5">
          <label className="block rounded-card bg-card px-3.5 py-2.5">
            <span className="block font-sans text-[10px] uppercase tracking-[0.16em] text-driftwood-faint">
              Event
            </span>
            <select
              value={eventId}
              onChange={(event) => setEventId(event.target.value as EventId | "")}
              className="mt-1 w-full bg-transparent font-sans text-[15px] leading-snug text-driftwood outline-none"
            >
              <option value="">Choose an event</option>
              {config.events.map((event) => (
                <option key={event.id} value={event.id}>
                  {event.name}
                </option>
              ))}
            </select>
          </label>

          <Field
            label="Question"
            value={question}
            onChange={setQuestion}
            placeholder="Who said 'I love you' first?"
          />

          <div className="flex flex-col gap-2">
            {options.map((option, i) => (
              <div key={i} className="flex items-center gap-2">
                <div className="flex-1">
                  <Field
                    label={`Choice ${i + 1}`}
                    value={option}
                    onChange={(value) =>
                      setOptions((prev) => prev.map((o, idx) => (idx === i ? value : o)))
                    }
                  />
                </div>
                {options.length > 2 ? (
                  <button
                    type="button"
                    onClick={() => setOptions((prev) => prev.filter((_, idx) => idx !== i))}
                    className="shrink-0 font-sans text-[11px] text-driftwood-faint underline underline-offset-4"
                  >
                    Remove
                  </button>
                ) : null}
              </div>
            ))}
            <button
              type="button"
              onClick={() => setOptions((prev) => [...prev, ""])}
              className="self-start font-sans text-[12px] font-medium text-deeptide underline underline-offset-4"
            >
              Add choice
            </button>
          </div>

          <SettingsFields settings={settings} onChange={setSettings} />

          <button
            type="button"
            disabled={!canCreate || creating}
            onClick={() => void handleCreate()}
            className="self-start rounded-pill bg-coral px-5 py-2.5 font-sans text-[14px] font-medium text-foam transition-colors hover:bg-coral-deep disabled:opacity-40"
          >
            {creating ? "Creating…" : "Create poll"}
          </button>
        </div>
      </div>

      {polls === null ? (
        <p className="mt-4 font-sans text-[13px] text-driftwood-faint">Loading polls…</p>
      ) : (
        <div className="mt-4 flex flex-col gap-2.5">
          {groups.map((group) =>
            group.polls.length > 0 ? (
              <div key={group.title ?? "open"} className="flex flex-col gap-2.5">
                {group.title ? (
                  <p className="mt-1 font-sans text-[9.5px] font-semibold uppercase tracking-[0.28em] text-driftwood-faint">
                    {group.title}
                  </p>
                ) : null}
                {group.polls.map((poll) => (
                  <PollRow
                    key={poll.id}
                    poll={poll}
                    eventLabel={eventName(poll.eventId, config)}
                    busy={busyId === poll.id}
                    onAction={(action) => void run(poll.id, () => setPollState(poll.id, action))}
                    onSaveSettings={(next) =>
                      void run(poll.id, () => updatePollSettings(poll.id, next))
                    }
                    onDelete={() => void run(poll.id, () => deletePoll(poll.id))}
                  />
                ))}
              </div>
            ) : null
          )}
          {polls.length === 0 ? (
            <p className="rounded-card border border-dashed border-hairline-dashed px-3.5 py-4 font-sans text-[13px] text-driftwood-faint">
              No polls yet.
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}
