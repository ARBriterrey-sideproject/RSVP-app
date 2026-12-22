"use client";

import { useState } from "react";

export const action =
  "inline-flex min-h-11 items-center justify-center rounded-pill bg-deeptide px-4 py-2 text-sm font-medium text-foam hover:opacity-90 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coral";
export const secondary =
  "inline-flex min-h-11 items-center justify-center rounded-pill bg-card px-4 py-2 text-sm font-medium text-deeptide ring-1 ring-hairline hover:bg-card-hover disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coral";

export function CopyButton({ value, label }: { value: string; label: string }) {
  const [status, setStatus] = useState("");
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button
        type="button"
        className={secondary}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setStatus("Copied");
          } catch {
            setStatus("Copy failed. Select the text to copy it.");
          }
        }}
      >
        {label}
      </button>
      <span aria-live="polite" className="text-xs">
        {status}
      </span>
    </span>
  );
}
