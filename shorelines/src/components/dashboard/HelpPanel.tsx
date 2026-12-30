"use client";

import { useMemo, useSyncExternalStore } from "react";
import { useStaffAuth } from "./StaffAuthProvider";

/**
 * The stream-day checklist, in the dashboard so it's on the phone that will be
 * in the couple's hand at the venue. English-only like the rest of the
 * dashboard. Ticks are kept in this browser's localStorage — a convenience,
 * not shared state — so a half-done list survives a reload but nobody else's
 * ticks can mislead you.
 *
 * Items marked `couple` need couple rank (the Livestream panel is
 * `manageStream`); a coordinator still sees them, so they know what is
 * being done and by whom.
 */

interface Item {
  id: string;
  text: string;
  /** Extra detail shown under the line. */
  note?: string;
}
interface Section {
  title: string;
  intro?: string;
  items: Item[];
}

const SECTIONS: Section[] = [
  {
    title: "Streaming on Facebook Live",
    intro: "Use this instead of section 1 when the stream runs from a Facebook profile.",
    items: [
      {
        id: "fb-public",
        text: "Before going live, set the audience to Public.",
        note: "With any other audience, guests see an error instead of the video.",
      },
      { id: "fb-landscape", text: "Hold the phone sideways before you press Go live." },
      {
        id: "fb-paste",
        text: "Once you are live, copy the video's link, open Livestream below, paste it and press Save.",
        note: "The link only exists once you are live. Guests get the video within a minute or two, without reloading.",
      },
      {
        id: "fb-check",
        text: "Check that the video plays in the Livestream panel after saving.",
        note: "If it doesn't, open the live in a browser and paste the address from the address bar.",
      },
      {
        id: "fb-restart",
        text: "If the live drops and you start again, paste the new link.",
        note: "Each live is a new video with its own link.",
      },
    ],
  },
  {
    title: "1. Set up YouTube (days before)",
    intro: "Do this once the app update is live. It takes ten minutes.",
    items: [
      {
        id: "yt-create",
        text: "In YouTube Studio, create a live event (Create → Go live → Schedule stream) and set visibility to Unlisted.",
        note: "Not Public — public streams appear in search and recommendations. Not Private — guests couldn't watch it.",
      },
      {
        id: "yt-embed",
        text: "Open the stream's settings and tick Allow embedding.",
        note: "If this is off, guests see a grey 'video unavailable' box inside the app.",
      },
      {
        id: "yt-paste",
        text: "Copy the stream's watch link, open Livestream below, paste it and press Save.",
        note: "Guests see it within a minute. Only the couple can do this.",
      },
      {
        id: "yt-chat",
        text: "Turn off YouTube's own live chat for this stream.",
        note: "The app has its own moderated chat. Two chats split the room and only ours is moderated.",
      },
    ],
  },
  {
    title: "2. Test on real phones (before the day)",
    intro: "A desktop browser is not a test. Use a real Android and a real iPhone.",
    items: [
      { id: "t-open", text: "Open /live from a private or incognito tab, as a guest who has never visited." },
      { id: "t-play", text: "The video plays inline, and goes fullscreen and back without leaving the app." },
      { id: "t-chat", text: "Chat loads, a message sends, and it appears for a second phone." },
      {
        id: "t-keyboard",
        text: "Typing in the chat box doesn't hide the message you are typing, and the video stays visible.",
      },
      { id: "t-lang", text: "Switch to Hindi and Odia: no text is cut off, nothing shows as a raw key name." },
      { id: "t-offline", text: "Turn on airplane mode mid-stream and check the page recovers when signal returns." },
    ],
  },
  {
    title: "3. Encoder and connection (rehearsal)",
    items: [
      {
        id: "e-who",
        text: "Decide who runs the stream (OBS or the YouTube app) and who watches it.",
        note: "It must not be someone who also has a role in the ceremony.",
      },
      { id: "e-up", text: "Confirm at least 5 Mbps upload at the spot where the camera will stand." },
      {
        id: "e-backup",
        text: "Have a backup hotspot on a different network from the photo relay.",
        note: "Photo uploads can saturate a shared link and freeze the stream.",
      },
      { id: "e-test", text: "Do a 10-minute test stream to the real event and watch it back from /live." },
    ],
  },
  {
    title: "4. On the day",
    items: [
      { id: "d-start", text: "Start streaming about 15 minutes before the ceremony so guests can settle in." },
      { id: "d-mod", text: "Name one person to moderate chat (Live chat panel) for the whole ceremony." },
      {
        id: "d-pause",
        text: "If chat turns ugly, untick Chat open in the Livestream panel.",
        note: "Only the couple rank can do this. Messages already sent stay. Guests see chat as paused.",
      },
      {
        id: "d-end",
        text: "When it's over, press Clear in the Livestream panel to take the video off /live.",
        note: "Leave it in place if you want guests to be able to watch the recording.",
      },
    ],
  },
];

const LIMITS = [
  "An unlisted link can be passed on by anyone who has it. The app doesn't hide the video ID from someone who opens developer tools. It keeps the stream out of search and out of YouTube's own pages, nothing more.",
  "Chat is moderated, not pre-approved. A profanity filter catches obvious words, and two reports hide a message automatically. A moderator should still be watching.",
  "Photos can appear automatically when the camera time matches just one event and it isn’t hidden. Photographers and coordinators can hide shown photos. The couple can bring them back.",
  "Remote guests can't see polls, by design.",
];

const KEY = "shorelines.helpChecklist.v1";

const listeners = new Set<() => void>();
function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
function readRaw(): string {
  try {
    return window.localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

export function HelpPanel() {
  const { allows } = useStaffAuth();
  const canManage = allows("manageStream");
  // localStorage as an external store: null on the server (and first paint),
  // the raw string once mounted. Avoids setState-in-effect and hydration drift.
  const raw = useSyncExternalStore(subscribe, readRaw, () => null);
  const ready = raw !== null;
  const done = useMemo<Record<string, boolean>>(() => {
    try {
      return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
    } catch {
      return {};
    }
  }, [raw]);

  function toggle(id: string) {
    const next = { ...done, [id]: !done[id] };
    try {
      window.localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      // Ticks just won't persist.
    }
    listeners.forEach((l) => l());
  }

  const total = SECTIONS.reduce((n, s) => n + s.items.length, 0);
  const count = SECTIONS.reduce(
    (n, s) => n + s.items.filter((item) => done[item.id]).length,
    0,
  );

  return (
    <div className="mt-4 flex flex-col gap-5">
      <p className="font-sans text-[13px] leading-snug text-driftwood-soft">
        {ready ? `${count} of ${total} done.` : " "}{" "}
        {canManage
          ? "You can change the stream and chat switch in the Livestream panel."
          : "The stream link and chat switch are changed by the couple; you can moderate chat."}{" "}
        Ticks are saved on this device only.
      </p>

      {SECTIONS.map((section) => (
        <section key={section.title}>
          <h3 className="font-sans text-[14px] font-medium text-deeptide">
            {section.title}
          </h3>
          {section.intro ? (
            <p className="mt-1 font-sans text-xs leading-snug text-driftwood-soft">
              {section.intro}
            </p>
          ) : null}
          <ul className="mt-2 flex flex-col gap-2">
            {section.items.map((item) => (
              <li key={item.id}>
                <label className="flex items-start gap-3 rounded-card bg-card px-3.5 py-3">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={Boolean(done[item.id])}
                    onChange={() => toggle(item.id)}
                  />
                  <span
                    className={`font-sans text-[13.5px] leading-snug ${
                      done[item.id] ? "text-driftwood-faint line-through" : "text-driftwood"
                    }`}
                  >
                    {item.text}
                    {item.note ? (
                      <span className="mt-1 block text-xs no-underline text-driftwood-soft">
                        {item.note}
                      </span>
                    ) : null}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </section>
      ))}

      <section>
        <h3 className="font-sans text-[14px] font-medium text-deeptide">
          Worth knowing
        </h3>
        <ul className="mt-2 flex list-disc flex-col gap-1.5 pl-5">
          {LIMITS.map((line) => (
            <li
              key={line}
              className="font-sans text-[13px] leading-snug text-driftwood-soft"
            >
              {line}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
