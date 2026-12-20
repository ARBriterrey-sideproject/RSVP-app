"use client";

/**
 * The one-time "what name goes under your photos?" card on the Share view —
 * the gallery's only onboarding. Prefilled from the guest's RSVP, editable,
 * skippable. Once answered it shrinks to a one-line "Your photos show
 * 'by …' · Change".
 *
 * It also tells guests, lightly, that hearts are being counted. The ranking
 * itself is the couple's alone (the Gallery activity panel); guests are
 * never shown it.
 */

import { useState } from "react";
import { useTranslations } from "next-intl";
import { MAX_CREDIT_LENGTH, setGalleryCredit } from "@/lib/firebase/gallery";

const SKIPPED_KEY = "shorelines_credit_skipped";

function skippedFor(uid: string): boolean {
  try {
    return localStorage.getItem(SKIPPED_KEY) === uid;
  } catch {
    return false;
  }
}

export function CreditPrompt({
  uid,
  credit,
  suggested,
  onSaved,
}: {
  uid: string;
  /** undefined while loading; null when the guest has no name set. */
  credit: string | null | undefined;
  /** The RSVP's first name on the party, to prefill. */
  suggested: string | null;
  onSaved: (name: string | null) => void;
}) {
  const t = useTranslations("photos.credit");
  const [editing, setEditing] = useState(false);
  const [skipped, setSkipped] = useState(() => skippedFor(uid));
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  if (credit === undefined) return null;

  const value = draft ?? credit ?? suggested ?? "";
  const asking = editing || (credit === null && !skipped);

  async function save(name: string) {
    setBusy(true);
    setError(false);
    try {
      const saved = await setGalleryCredit(name);
      onSaved(saved);
      setEditing(false);
      setDraft(null);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  function skip() {
    try {
      localStorage.setItem(SKIPPED_KEY, uid);
    } catch {
      // Private mode: the card just comes back next visit.
    }
    setSkipped(true);
    setEditing(false);
  }

  if (!asking) {
    return (
      <p className="mb-3 font-sans text-[12.5px] leading-snug text-driftwood-soft">
        {credit ? t("current", { name: credit }) : t("none")}{" "}
        <button
          type="button"
          onClick={() => setEditing(true)}
          className="font-medium text-deeptide underline underline-offset-4"
        >
          {t("change")}
        </button>
      </p>
    );
  }

  return (
    <section className="mb-4 rounded-card border border-driftwood/[0.08] bg-foam px-5 py-5">
      <h2 className="font-serif text-xl text-deeptide">{t("title")}</h2>
      <p className="mt-1.5 font-sans text-[13px] leading-snug text-driftwood-soft">{t("intro")}</p>
      <label className="mt-4 block">
        <span className="font-sans text-[11px] uppercase tracking-[0.14em] text-driftwood-faint">
          {t("label")}
        </span>
        <input
          type="text"
          value={value}
          maxLength={MAX_CREDIT_LENGTH}
          autoComplete="name"
          onChange={(event) => setDraft(event.target.value)}
          className="mt-1 w-full rounded-[10px] border border-hairline bg-white/70 px-3 py-2.5 font-sans text-[15px] text-driftwood"
        />
      </label>
      <p className="mt-2 font-sans text-[12px] leading-snug text-driftwood-faint">
        {t("preview", { name: value.trim() || "…" })}
      </p>
      <button
        type="button"
        disabled={busy || value.trim() === ""}
        onClick={() => void save(value)}
        className="mt-4 w-full rounded-pill bg-coral py-3.5 font-sans text-[15px] font-medium text-foam disabled:opacity-50"
      >
        {busy ? t("saving") : t("save")}
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={credit ? () => void save("") : skip}
        className="mx-auto mt-3 block font-sans text-[12.5px] text-driftwood-soft underline underline-offset-4"
      >
        {credit ? t("remove") : t("skip")}
      </button>
      {error ? (
        <p role="alert" className="mt-3 font-sans text-[12.5px] text-coral-ink">
          {t("error")}
        </p>
      ) : null}
    </section>
  );
}
