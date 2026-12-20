"use client";

/**
 * The name above the guest's own photos — optional, inline, and only once
 * they have shared something. It reads as the title of their corner of the
 * gallery: their name in serif with "Edit", or, before they've picked one, a
 * quiet one-line field. Nothing is asked of a guest who leaves it empty; their
 * photos simply carry no "by …" line.
 *
 * Saved through `setGalleryCredit`, which also rewrites the name onto every
 * photo they've already shared (galleryCredits.ts). The RSVP's first name is
 * offered as a one-tap fill only — never saved on the guest's behalf.
 */

import { useState } from "react";
import { useTranslations } from "next-intl";
import { MAX_CREDIT_LENGTH, setGalleryCredit } from "@/lib/firebase/gallery";

export function CreditPrompt({
  credit,
  suggested,
  onSaved,
}: {
  /** undefined while loading; null when the guest has no name set. */
  credit: string | null | undefined;
  /** The RSVP's first name on the party, offered as a one-tap fill. */
  suggested: string | null;
  onSaved: (name: string | null) => void;
}) {
  const t = useTranslations("photos.credit");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  if (credit === undefined) return null;

  async function save(name: string) {
    setBusy(true);
    setError(false);
    try {
      onSaved(await setGalleryCredit(name));
      setEditing(false);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  if (credit && !editing) {
    return (
      <div className="flex items-baseline justify-between gap-3">
        <p className="min-w-0">
          <span className="block font-sans text-[11px] text-driftwood-faint">{t("by")}</span>
          <span className="block truncate font-serif text-[22px] leading-tight text-deeptide">
            {credit}
          </span>
        </p>
        <button
          type="button"
          onClick={() => {
            setDraft(credit);
            setEditing(true);
          }}
          className="flex-none font-sans text-[13px] font-medium text-deeptide underline underline-offset-4"
        >
          {t("change")}
        </button>
      </div>
    );
  }

  const value = draft;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void save(value);
      }}
    >
      <label htmlFor="gallery-credit" className="block font-sans text-[12.5px] text-driftwood-soft">
        {t("label")}
      </label>
      <div className="mt-1.5 flex gap-2">
        <input
          id="gallery-credit"
          type="text"
          value={value}
          maxLength={MAX_CREDIT_LENGTH}
          autoComplete="name"
          placeholder={t("placeholder")}
          onChange={(event) => setDraft(event.target.value)}
          className="min-w-0 flex-1 rounded-[10px] border border-hairline bg-white/70 px-3 py-2.5 font-sans text-[15px] text-driftwood placeholder:text-driftwood-faint"
        />
        <button
          type="submit"
          disabled={busy || (value.trim() === "" && !credit)}
          className="flex-none rounded-pill bg-deeptide px-4 font-sans text-[14px] font-medium text-foam disabled:opacity-40"
        >
          {busy ? t("saving") : t("save")}
        </button>
      </div>
      {suggested && !credit && value.trim() === "" ? (
        <button
          type="button"
          onClick={() => setDraft(suggested)}
          className="mt-2 font-sans text-[12.5px] text-deeptide underline underline-offset-4"
        >
          {t("useSuggested", { name: suggested })}
        </button>
      ) : (
        <p className="mt-2 font-sans text-[12px] leading-snug text-driftwood-faint">
          {t("hint")}
        </p>
      )}
      {editing ? (
        <button
          type="button"
          onClick={() => setEditing(false)}
          className="mt-1 font-sans text-[12.5px] text-driftwood-soft underline underline-offset-4"
        >
          {t("cancel")}
        </button>
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 font-sans text-[12.5px] text-coral-ink">
          {t("error")}
        </p>
      ) : null}
    </form>
  );
}
