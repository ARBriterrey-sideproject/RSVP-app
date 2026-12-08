"use client";

/**
 * The two download switches (docs/face-search/Gallery_Extras.md), rendered
 * inside the Gallery panel's settings. Both in `config/live`, both couple
 * rank, each saving on its own like the gallery switch above them.
 *
 * Defaults follow the setup doc's suggestion: web-size downloads on, full
 * size off. Neither switch can stop a guest screenshotting a photo they can
 * see; the copy below says so, because the couple should hear it from us.
 */

import { useState } from "react";
import type { WeddingOverlay } from "@/content/schema";
import { updateWeddingLive } from "@/lib/firebase/liveConfig";

export function GalleryDownloadSettings({ overlay }: { overlay: WeddingOverlay | null }) {
  const [enabled, setEnabled] = useState(overlay?.downloadsEnabled !== false);
  const [original, setOriginal] = useState(overlay?.originalDownloads === true);
  const [busy, setBusy] = useState<"enabled" | "original" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function flip(which: "enabled" | "original") {
    setBusy(which);
    setError(null);
    try {
      if (which === "enabled") {
        await updateWeddingLive({ downloadsEnabled: !enabled });
        setEnabled(!enabled);
      } else {
        await updateWeddingLive({ originalDownloads: !original });
        setOriginal(!original);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That didn't save.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="rounded-card bg-card px-4 py-4">
      <Row
        title={enabled ? "Guests can download photos" : "Downloads are paused"}
        body={
          enabled
            ? "A Download button on every photo in the gallery, at a size fine for phones and prints up to about A5."
            : "Guests see “Downloads are paused by the hosts” instead of the button."
        }
        action={enabled ? "Pause" : "Allow"}
        primary={!enabled}
        busy={busy === "enabled"}
        disabled={busy !== null}
        onClick={() => void flip("enabled")}
      />
      <div className="mt-4 border-t border-hairline/60 pt-4">
        <Row
          title={original ? "Full size is offered too" : "Full size is not offered"}
          body={
            enabled
              ? "Full size is the camera's own resolution, with location and camera details removed. Files are several times larger."
              : "Takes effect only while downloads are allowed."
          }
          action={original ? "Stop offering" : "Offer"}
          primary={!original}
          busy={busy === "original"}
          disabled={busy !== null}
          onClick={() => void flip("original")}
        />
      </div>
      {error ? (
        <p className="mt-3 font-sans text-[12px] text-coral-ink">{error}</p>
      ) : null}
      <p className="mt-3 font-sans text-[11.5px] leading-snug text-driftwood-faint">
        These switches decide what the app offers. They can&apos;t stop anyone
        taking a screenshot of a photo they can see. Guests see a change within
        a minute.
      </p>
    </div>
  );
}

function Row({
  title,
  body,
  action,
  primary,
  busy,
  disabled,
  onClick,
}: {
  title: string;
  body: string;
  action: string;
  primary: boolean;
  busy: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div>
        <p className="font-sans text-[14px] font-medium text-driftwood">{title}</p>
        <p className="mt-0.5 font-sans text-[12px] leading-snug text-driftwood-soft">{body}</p>
      </div>
      <button
        type="button"
        disabled={disabled}
        onClick={onClick}
        className={`shrink-0 rounded-pill px-4 py-2 font-sans text-[13px] font-medium transition-colors disabled:opacity-50 ${
          primary ? "bg-deeptide text-foam" : "border border-deeptide/30 text-deeptide"
        }`}
      >
        {busy ? "Saving…" : action}
      </button>
    </div>
  );
}
