import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { SongQueue } from "@/components/today/SongQueue";
import { EVENTS } from "@/content/wedding";

// Vitest runs without a DOM. Run subscriptions during render and deliver
// just the first snapshot so React can render the resulting state.
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useEffect: (subscribe: () => void) => subscribe(),
}));
vi.mock("@/lib/firebase/client", () => ({ getFirebase: () => ({}) }));
vi.mock("firebase/auth", () => ({ onAuthStateChanged: vi.fn() }));
vi.mock("@/lib/firebase/songRequests", () => ({ songQueueQuery: vi.fn(), queuedSongFromDoc: vi.fn() }));
const listen = vi.hoisted(() => vi.fn());
vi.mock("firebase/firestore", () => ({ onSnapshot: listen }));

function queue() {
  return renderToStaticMarkup(createElement(SongQueue, {
    event: EVENTS.find((event) => event.id === "sangeet")!,
    eventLabel: "Sangeet",
    overrideActive: false,
    defaultOpen: true,
    t: Object.assign((key: string) => key, { has: () => true }),
  }));
}

it("distinguishes a failed queue listener from a successful empty snapshot", () => {
  listen.mockImplementationOnce((_, _next, error) => error(new Error("unavailable")));
  const failed = queue();
  expect(failed).toContain("songRequests.queueError");
  expect(failed).not.toContain("songRequests.queueEmpty");
  listen.mockImplementationOnce((_, next) => next({ docs: [] }));
  expect(queue()).toContain("songRequests.queueEmpty");
});
