"use client";

import { useEffect, useState } from "react";
import {
  createRelayKey,
  listRelayKeys,
  revokeRelayKey,
  type CreatedRelayKey,
  type RelayKeySummary,
} from "@/lib/firebase/relayKeys";
import { Field, PanelNote } from "./panelKit";

/**
 * RELAY KEYS — one per photographer, for the camera relay on their own laptop.
 *
 * The laptops belong to the photographers, so the organisers' shared relay
 * token never goes on one. Instead each photographer gets a key made here,
 * shown exactly once, and pasted into the relay program's setup. The name on
 * the key is the name on every shot it sends — the same name to put under
 * "cameras" when approving that photographer's dashboard access, so they
 * review their own shots. Revoking stops the key on its next request; there
 * is no un-revoke, just a new key.
 *
 * Admin only (`manageRelayKeys`), like Staff access. English-only, like the
 * rest of the dashboard.
 */

const SLUG = /^[a-z0-9-]{1,32}$/;

function when(iso: string | null): string {
  if (!iso) return "never";
  return new Date(iso).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function message(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

export function RelayKeysPanel() {
  const [keys, setKeys] = useState<RelayKeySummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreatedRelayKey | null>(null);
  const [copied, setCopied] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  async function load() {
    try {
      setKeys(await listRelayKeys());
    } catch (cause) {
      setError(message(cause, "Couldn't load relay keys. Check your connection and try again."));
    }
  }

  useEffect(() => {
    let cancelled = false;
    listRelayKeys().then(
      (list) => {
        if (!cancelled) setKeys(list);
      },
      (cause: unknown) => {
        if (!cancelled) {
          setError(message(cause, "Couldn't load relay keys. Check your connection and try again."));
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const slug = name.trim().toLowerCase();
  const valid = SLUG.test(slug);

  async function create() {
    if (!valid) return;
    setCreating(true);
    setError(null);
    setCopied(false);
    try {
      setCreated(await createRelayKey(slug));
      setName("");
      await load();
    } catch (cause) {
      setError(message(cause, "Couldn't create the key. Try again."));
    } finally {
      setCreating(false);
    }
  }

  async function copy() {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.key);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // The key is on screen and selectable: a manual copy always works.
    }
  }

  async function revoke(entry: RelayKeySummary) {
    const ok = window.confirm(
      `Revoke ${entry.photographer}'s relay key? Their laptop stops sending on its next try. ` +
        "This can't be undone: you'd make them a new key.",
    );
    if (!ok) return;
    setBusyId(entry.keyId);
    setError(null);
    try {
      await revokeRelayKey(entry.keyId);
      if (created?.keyId === entry.keyId) setCreated(null);
      await load();
    } catch (cause) {
      setError(message(cause, "Couldn't revoke the key. Try again."));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="mt-3">
      <PanelNote>
        Each photographer runs the camera relay on their own laptop. Make them a
        key here and they paste it into the relay&apos;s setup. The name you
        give is the name on every shot it sends — use the same name under
        &ldquo;cameras&rdquo; when you approve their access, so they review
        their own shots.
      </PanelNote>

      <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
        <div className="flex-1">
          <Field
            label="Photographer name (a-z, 0-9, -)"
            value={name}
            onChange={setName}
            placeholder="e.g. anil"
            autoComplete="off"
            spellCheck={false}
            maxLength={32}
            onKeyDown={(event) => {
              if (event.key === "Enter") void create();
            }}
          />
        </div>
        <button
          type="button"
          disabled={!valid || creating}
          onClick={() => void create()}
          className="rounded-pill bg-coral px-5 py-2.5 font-sans text-[14px] font-medium text-foam transition-colors hover:bg-coral-deep disabled:opacity-40"
        >
          {creating ? "Creating…" : "Create key"}
        </button>
      </div>
      {name && !valid ? (
        <p className="mt-1.5 font-sans text-[12px] text-coral-ink">
          Lowercase letters, digits and - only, up to 32.
        </p>
      ) : null}

      {created ? (
        <div className="mt-3 rounded-card bg-white p-3.5 ring-1 ring-coral/40">
          <p className="font-sans text-[13px] font-medium text-driftwood">
            {created.photographer}&apos;s key — shown once
          </p>
          <p className="mt-0.5 font-sans text-[12px] text-driftwood-soft">
            Copy it now and send it to them privately. It won&apos;t be shown
            again; if it&apos;s lost, revoke it and make another.
          </p>
          <code className="mt-2 block break-all rounded-card bg-card px-3 py-2 font-mono text-[12px] text-driftwood select-all">
            {created.key}
          </code>
          <div className="mt-2 flex items-center gap-3">
            <button
              type="button"
              onClick={() => void copy()}
              className="rounded-pill bg-deeptide px-4 py-2 font-sans text-[13px] font-medium text-foam"
            >
              {copied ? "Copied" : "Copy key"}
            </button>
            <button
              type="button"
              onClick={() => setCreated(null)}
              className="font-sans text-[13px] text-driftwood-soft underline underline-offset-4"
            >
              Done — hide it
            </button>
          </div>
        </div>
      ) : null}

      {error ? (
        <p className="mt-3 font-sans text-[13px] leading-snug text-coral-ink">{error}</p>
      ) : null}

      <div className="mt-4 flex flex-col gap-2">
        {keys === null && !error ? (
          <p className="font-sans text-[13px] text-driftwood-faint">Loading keys…</p>
        ) : null}
        {keys?.length === 0 ? (
          <p className="rounded-card border border-dashed border-hairline-dashed px-3.5 py-4 font-sans text-[13px] text-driftwood-faint">
            No relay keys yet.
          </p>
        ) : null}
        {keys?.map((entry) => (
          <div
            key={entry.keyId}
            className={`flex items-center justify-between gap-3 rounded-card bg-white p-3.5 ring-1 ring-hairline/50 ${
              entry.revoked ? "opacity-60" : ""
            }`}
          >
            <div className="min-w-0">
              <p className="truncate font-sans text-[13px] font-medium text-driftwood">
                {entry.photographer}
              </p>
              <p className="font-sans text-[12px] text-driftwood-soft">
                Made {when(entry.createdAt)}
                {entry.createdByIdentity ? ` by ${entry.createdByIdentity.replace(/^(email|phone):/, "")}` : ""}
                {" · "}last used {when(entry.lastUsedAt)}
                {entry.revoked ? ` · revoked ${when(entry.revokedAt)}` : ""}
              </p>
            </div>
            {entry.revoked ? (
              <span className="shrink-0 rounded-pill bg-card px-3 py-1 font-sans text-[12px] text-driftwood-soft ring-1 ring-hairline/50">
                Revoked
              </span>
            ) : (
              <button
                type="button"
                disabled={busyId === entry.keyId}
                onClick={() => void revoke(entry)}
                className="shrink-0 rounded-pill border border-coral/40 px-3.5 py-1.5 font-sans text-[12px] font-medium text-coral-ink transition-colors hover:bg-coral/10 disabled:opacity-40"
              >
                {busyId === entry.keyId ? "Revoking…" : "Revoke"}
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
