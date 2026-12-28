"use client";

/**
 * Upload limits: how many photos one guest may add and how large a file may
 * be. A lower limit only affects uploads from then on; nothing already in the
 * gallery is removed. Files over the size limit are refused, never shrunk.
 */

import { useEffect, useRef, useState } from "react";
import {
  PHOTO_LIMITS_CEILING,
  PHOTO_LIMITS_DEFAULTS,
  subscribePhotoLimits,
  updatePhotoLimits,
  type PhotoLimits,
} from "@/lib/firebase/photoLimits";

const FIELDS: { key: keyof PhotoLimits; label: string; unit: string; hint: string }[] = [
  {
    key: "maxPerUploader",
    label: "Photos per guest",
    unit: "photos",
    hint: "Most photos one guest can add. Stops one phone filling the gallery.",
  },
  {
    key: "maxOriginalMb",
    label: "Guest file size",
    unit: "MB",
    hint: "Largest guest photo. Can't go above 25 MB.",
  },
  {
    key: "maxOfficialMb",
    label: "Photographer file size",
    unit: "MB",
    hint: "Largest photographer original. Can't go above 30 MB.",
  },
];

export function GalleryLimitsSettings() {
  const [saved, setSaved] = useState<PhotoLimits>(PHOTO_LIMITS_DEFAULTS);
  const [draft, setDraft] = useState<Record<keyof PhotoLimits, string>>({
    maxPerUploader: String(PHOTO_LIMITS_DEFAULTS.maxPerUploader),
    maxOriginalMb: String(PHOTO_LIMITS_DEFAULTS.maxOriginalMb),
    maxOfficialMb: String(PHOTO_LIMITS_DEFAULTS.maxOfficialMb),
  });
  const dirty = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(
    () =>
      subscribePhotoLimits(
        (limits) => {
          setSaved(limits);
          // Don't clobber what's being typed.
          if (!dirty.current) {
            setDraft({
              maxPerUploader: String(limits.maxPerUploader),
              maxOriginalMb: String(limits.maxOriginalMb),
              maxOfficialMb: String(limits.maxOfficialMb),
            });
          }
        },
        () => undefined,
      ),
    [],
  );

  const parsed = FIELDS.map((f) => {
    const n = Number(draft[f.key]);
    const ok = Number.isInteger(n) && n >= 1 && n <= PHOTO_LIMITS_CEILING[f.key];
    return { ...f, n, ok };
  });
  const valid = parsed.every((p) => p.ok);
  const changed = parsed.some((p) => p.n !== saved[p.key]);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const update: Partial<PhotoLimits> = {};
      for (const p of parsed) if (p.n !== saved[p.key]) update[p.key] = p.n;
      await updatePhotoLimits(update);
      dirty.current = false;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That didn't save.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-card bg-card px-4 py-4">
      <p className="font-sans text-[14px] font-medium text-driftwood">Upload limits</p>
      <p className="mt-0.5 font-sans text-[12px] leading-snug text-driftwood-soft">
        A photo over the size limit is refused, not shrunk. Lowering a limit only
        affects new uploads; photos already in the gallery stay.
      </p>
      <div className="mt-3 flex flex-col gap-3">
        {parsed.map((p) => (
          <label key={p.key} className="font-sans text-[12px] text-driftwood">
            {p.label}
            <span className="mt-1 flex items-center gap-2">
              <input
                type="number"
                min={1}
                max={PHOTO_LIMITS_CEILING[p.key]}
                step={1}
                inputMode="numeric"
                value={draft[p.key]}
                onChange={(event) => {
                  dirty.current = true;
                  setDraft((d) => ({ ...d, [p.key]: event.target.value }));
                }}
                className="w-28 rounded-[8px] border border-hairline bg-white px-2 py-1.5 font-sans text-[13px] text-driftwood"
              />
              <span className="text-driftwood-soft">{p.unit}</span>
            </span>
            <span className={`mt-0.5 block text-[11px] ${p.ok ? "text-driftwood-soft" : "text-coral-ink"}`}>
              {p.hint}
            </span>
          </label>
        ))}
      </div>
      <button
        type="button"
        disabled={busy || !valid || !changed}
        onClick={() => void save()}
        className="mt-3 rounded-pill bg-deeptide px-4 py-2 font-sans text-[13px] font-medium text-foam disabled:opacity-50"
      >
        {busy ? "Saving…" : "Save limits"}
      </button>
      {error ? <p className="mt-2 font-sans text-[12px] text-coral-ink">{error}</p> : null}
    </div>
  );
}
