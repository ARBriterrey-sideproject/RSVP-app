"use client";

import { useState } from "react";
import { updateWeddingLive } from "@/lib/firebase/liveConfig";
import type { LiveStream } from "@/content/overlay";
import { facebookEmbedSrc, parseFacebookVideo } from "@/lib/wedding/facebook";
import { parseYouTubeId } from "@/lib/wedding/youtube";
import { Field } from "./panelKit";
import { useStaffAuth } from "./StaffAuthProvider";

function parseStream(input: string): LiveStream | null {
  const facebook = parseFacebookVideo(input);
  if (facebook) return { kind: "facebook", url: facebook.url };
  const videoId = parseYouTubeId(input);
  return videoId ? { kind: "youtube", videoId } : null;
}

function addressOf(stream: LiveStream | null): string | undefined {
  if (!stream) return undefined;
  return stream.kind === "facebook"
    ? stream.url
    : `https://www.youtube.com/watch?v=${stream.videoId}`;
}

/**
 * The ceremony's live stream and the chat switch, both in `config/live`.
 * Couple rank (`manageStream`); the server enforces it again, this panel only
 * declines to offer what would be refused.
 */
export function LivestreamPanel({
  stream,
  chatOpen,
}: {
  stream: LiveStream | null;
  /** `undefined` on the overlay means open. */
  chatOpen: boolean | undefined;
}) {
  const { allows } = useStaffAuth();
  const canManage = allows("manageStream");

  const [live, setLive] = useState(stream);
  const [liveChatOpen, setLiveChatOpen] = useState(chatOpen !== false);
  const [input, setInput] = useState(addressOf(stream) ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const trimmed = input.trim();
  const parsed = parseStream(trimmed);

  function save(next: LiveStream) {
    return next.kind === "youtube"
      ? run({ stream: { videoId: next.videoId } }, () => setLive(next))
      : run({ stream: { facebookUrl: next.url } }, (result) => {
          // A share link comes back as the video it points at.
          const url = result.facebookUrl ?? next.url;
          setLive({ kind: "facebook", url });
          setInput(url);
        });
  }

  async function run(
    update: Parameters<typeof updateWeddingLive>[0],
    apply: (result: Awaited<ReturnType<typeof updateWeddingLive>>) => void
  ) {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      apply(await updateWeddingLive(update));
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
          label="Facebook Live or YouTube link"
          value={input}
          onChange={(value) => {
            setInput(value);
            setSaved(false);
          }}
          disabled={!canManage || busy}
          placeholder="https://www.facebook.com/…/videos/…"
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
        />
        {trimmed !== "" && !parsed ? (
          <p className="font-sans text-[13px] leading-snug text-coral-ink">
            That doesn&apos;t look like a Facebook or YouTube video link. A link to a
            profile won&apos;t work: open the live video itself and copy its link.
          </p>
        ) : null}
        <p className="font-sans text-[13px] leading-snug text-driftwood-soft">
          On Facebook, set the live to Public, or guests can&apos;t play it here.
        </p>
        <div className="flex gap-3">
          <button
            type="button"
            disabled={!canManage || busy || !parsed || addressOf(parsed) === addressOf(live)}
            onClick={() => void save(parsed!)}
            className={`${buttonClass} bg-deeptide text-foam`}
          >
            {busy ? "Saving…" : "Save"}
          </button>
          <button
            type="button"
            disabled={!canManage || busy || !live}
            onClick={() =>
              void run({ stream: null }, () => {
                setLive(null);
                setInput("");
              })
            }
            className={`${buttonClass} border border-hairline text-driftwood`}
          >
            Clear
          </button>
        </div>

        {live ? (
          <div className="flex flex-col gap-2">
            <p className="font-sans text-[13px] leading-snug text-driftwood-soft">
              Guests see this on /live. Check that it plays here.
            </p>
            {live.kind === "facebook" && parseFacebookVideo(live.url)?.short ? (
              <p className="font-sans text-[13px] leading-snug text-coral-ink">
                This is a share link, and Facebook&apos;s player may refuse it. If the
                video below doesn&apos;t play, open the live in a browser and paste the
                address from the address bar instead.
              </p>
            ) : null}
            <div className="aspect-video w-full overflow-hidden rounded-card bg-card">
              <iframe
                key={addressOf(live)}
                className="size-full"
                src={
                  live.kind === "facebook"
                    ? facebookEmbedSrc(live.url)
                    : `https://www.youtube-nocookie.com/embed/${live.videoId}`
                }
                title="Stream preview"
                allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
                allowFullScreen
                referrerPolicy="strict-origin-when-cross-origin"
              />
            </div>
            <a
              href={addressOf(live)}
              target="_blank"
              rel="noreferrer"
              className="break-all font-sans text-[13px] text-coral-ink underline underline-offset-4"
            >
              {addressOf(live)}
            </a>
          </div>
        ) : (
          <p className="font-sans text-[13px] leading-snug text-driftwood-soft">
            No stream is set. Guests see “The live stream starts soon”.
          </p>
        )}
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
          Saved. Guests see this within a minute or two.
        </p>
      ) : null}
    </div>
  );
}
