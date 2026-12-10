"use client";

import { useState } from "react";
import { updateWeddingLive } from "@/lib/firebase/liveConfig";
import { parseYouTubeId } from "@/lib/wedding/youtube";
import { Field } from "./panelKit";
import { useStaffAuth } from "./StaffAuthProvider";

/**
 * The ceremony's live stream and the chat switch, both in `config/live`.
 * Couple rank (`manageStream`); the server enforces it again, this panel only
 * declines to offer what would be refused.
 */
export function LivestreamPanel({
  videoId,
  chatOpen,
}: {
  videoId: string | null;
  /** `undefined` on the overlay means open. */
  chatOpen: boolean | undefined;
}) {
  const { allows } = useStaffAuth();
  const canManage = allows("manageStream");

  const [liveId, setLiveId] = useState<string | null>(videoId);
  const [liveChatOpen, setLiveChatOpen] = useState(chatOpen !== false);
  const [input, setInput] = useState(videoId ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const trimmed = input.trim();
  const parsed = parseYouTubeId(trimmed);
  const invalid = trimmed !== "" && parsed === null;

  async function run(update: Parameters<typeof updateWeddingLive>[0], apply: () => void) {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      await updateWeddingLive(update);
      apply();
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const buttonClass =
    "rounded-pill px-4 py-2 font-sans text-[13px] font-medium disabled:opacity-40";

  return (
    <div className="mt-4 flex flex-col gap-4">
      <p className="font-sans text-[13px] leading-snug text-driftwood-soft">
        Setting this up for the first time? See the Stream-day guide under Help.
      </p>
      {!canManage ? (
        <p className="font-sans text-[13px] leading-snug text-driftwood-soft">
          Only the couple can change the stream or the chat switch.
        </p>
      ) : null}

      <div className="flex flex-col gap-2.5">
        <Field
          label="YouTube link or video id"
          value={input}
          onChange={(value) => {
            setInput(value);
            setSaved(false);
          }}
          disabled={!canManage || busy}
          placeholder="https://www.youtube.com/live/…"
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
        />
        {invalid ? (
          <p className="font-sans text-[13px] leading-snug text-coral-ink">
            That doesn&apos;t look like a YouTube video link.
          </p>
        ) : parsed ? (
          <p className="font-sans text-[13px] leading-snug text-driftwood-soft">
            Video id <code>{parsed}</code> ·{" "}
            <a
              href={`https://www.youtube.com/watch?v=${parsed}`}
              target="_blank"
              rel="noreferrer"
              className="text-coral-ink underline underline-offset-4"
            >
              Preview
            </a>
          </p>
        ) : null}
        <p className="font-sans text-[13px] leading-snug text-driftwood-soft">
          {liveId ? (
            <>
              Guests currently see stream <code>{liveId}</code>.
            </>
          ) : (
            "No stream is set."
          )}
        </p>
        <div className="flex gap-3">
          <button
            type="button"
            disabled={!canManage || busy || !parsed || parsed === liveId}
            onClick={() =>
              void run({ stream: { videoId: parsed! } }, () => setLiveId(parsed))
            }
            className={`${buttonClass} bg-deeptide text-foam`}
          >
            {busy ? "Saving…" : "Save"}
          </button>
          <button
            type="button"
            disabled={!canManage || busy || !liveId}
            onClick={() =>
              void run({ stream: null }, () => {
                setLiveId(null);
                setInput("");
              })
            }
            className={`${buttonClass} border border-hairline text-driftwood`}
          >
            Clear
          </button>
        </div>
      </div>

      <label className="flex items-center gap-3 rounded-card bg-card px-3.5 py-3">
        <input
          type="checkbox"
          checked={liveChatOpen}
          disabled={!canManage || busy}
          onChange={(event) => {
            const next = event.target.checked;
            void run({ chatOpen: next }, () => setLiveChatOpen(next));
          }}
        />
        <span className="font-sans text-[14px] text-driftwood">
          Chat open
          <span className="block text-xs text-driftwood-soft">
            Untick to stop guests posting. Messages already sent stay.
          </span>
        </span>
      </label>

      {error ? (
        <p className="font-sans text-[13px] leading-snug text-coral-ink">{error}</p>
      ) : null}
      {saved ? (
        <p className="font-sans text-[13px] leading-snug text-palm">
          Saved. Guests see this within a minute.
        </p>
      ) : null}
    </div>
  );
}
