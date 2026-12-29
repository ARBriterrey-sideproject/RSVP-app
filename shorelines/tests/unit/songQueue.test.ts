import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SongQueue } from "@/components/today/SongQueue";
import { EVENTS } from "@/content/wedding";

// Vitest runs without a DOM. Run subscriptions during render and deliver
// just the first snapshot so React can render the resulting state.
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useEffect: (subscribe: () => void) => subscribe(),
}));
vi.mock("@/lib/firebase/client", () => ({ getFirebase: () => ({}) }));
const watchSession = vi.hoisted(() => vi.fn());
vi.mock("firebase/auth", () => ({
  onAuthStateChanged: watchSession,
  signInAnonymously: vi.fn(async () => {}),
}));
vi.mock("@/lib/firebase/songRequests", () => ({
  songQueueQuery: vi.fn(),
  myVotesQuery: vi.fn(),
  queuedSongFromDoc: vi.fn(),
}));
vi.mock("@/components/today/SongSearchForm", () => ({
  Artwork: () => null,
  SongSearchForm: () => "ADD A SONG FORM",
}));
const listen = vi.hoisted(() => vi.fn());
vi.mock("firebase/firestore", () => ({ onSnapshot: listen }));

const VERIFIED = { uid: "guest", isAnonymous: false };
const ANONYMOUS = { uid: "visitor", isAnonymous: true };

function queue(user: typeof VERIFIED | null, acceptsRequests = true) {
  watchSession.mockImplementationOnce((_, onUser) => onUser(user));
  return renderToStaticMarkup(createElement(SongQueue, {
    event: EVENTS.find((event) => event.id === "sangeet")!,
    eventLabel: "Sangeet",
    overrideActive: false,
    acceptsRequests,
    t: Object.assign((key: string) => key, { has: () => true }),
  }));
}

beforeEach(() => {
  watchSession.mockReset();
  listen.mockReset();
});

it("distinguishes a failed queue listener from a successful empty snapshot", () => {
  listen.mockImplementationOnce((_, _next, error) => error(new Error("unavailable")));
  const failed = queue(VERIFIED);
  expect(failed).toContain("songRequests.queueError");
  expect(failed).not.toContain("songRequests.queueEmpty");
  listen.mockImplementationOnce((_, next) => next({ docs: [] }));
  expect(queue(VERIFIED)).toContain("songRequests.queueEmpty");
});

describe("who gets the add-a-song form", () => {
  // Guests don't sign in: an anonymous session is as good as a phone number.
  it.each([VERIFIED, ANONYMOUS])("gives any guest the form", (user) => {
    expect(queue(user)).toContain("ADD A SONG FORM");
  });

  it("waits for a session before showing it", () => {
    const html = queue(null);
    expect(html).toContain("songRequests.loading");
    expect(html).not.toContain("ADD A SONG FORM");
  });

  it.each([VERIFIED, ANONYMOUS])("offers nobody a form past the cutoff", (user) => {
    const html = queue(user, false);
    expect(html).toContain("songRequests.closed");
    expect(html).toContain("songRequests.queueHeading");
    expect(html).not.toContain("ADD A SONG FORM");
  });
});
