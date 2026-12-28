import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

/**
 * The push half of public/sw.js, run as the real file in a sandbox with a
 * stand-in for the service worker globals: which links it will open, and which
 * tab a tap is allowed to take over.
 */

const ORIGIN = "https://www.example.com";
const SOURCE = readFileSync(
  fileURLToPath(new URL("../../public/sw.js", import.meta.url)),
  "utf8"
);

interface FakeTab {
  url: string;
  navigate: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
}

function tab(path: string, navigate?: () => Promise<unknown>): FakeTab {
  const self: FakeTab = {
    url: path.startsWith("http") ? path : `${ORIGIN}${path}`,
    focus: vi.fn(async () => self),
    navigate: vi.fn(navigate ?? (async () => self)),
  };
  return self;
}

function loadWorker(tabs: FakeTab[] = []) {
  const handlers = new Map<string, (event: unknown) => void>();
  const showNotification = vi.fn<(title: string, options: Record<string, unknown>) => Promise<void>>(async () => {});
  const openWindow = vi.fn<(url: string) => Promise<null>>(async () => null);
  const self = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener: (type: string, handler: (event: unknown) => void) => handlers.set(type, handler),
    registration: { showNotification },
    clients: { matchAll: async () => tabs, openWindow },
  };
  const context = createContext({ self, URL });
  runInContext(SOURCE, context);

  const dispatch = async (type: string, event: Record<string, unknown>) => {
    const pending: Promise<unknown>[] = [];
    handlers.get(type)!({ ...event, waitUntil: (p: Promise<unknown>) => pending.push(p) });
    await Promise.all(pending);
  };
  return {
    safeLink: (context as unknown as { safeLink: (value: unknown) => string }).safeLink,
    showNotification,
    openWindow,
    push: (payload: unknown) => dispatch("push", { data: { json: () => payload } }),
    click: (link: unknown) =>
      dispatch("notificationclick", { notification: { close: () => {}, data: { link } } }),
  };
}

const OFF_SITE = [
  "/\\evil.com",
  "/\\evil.com/polls",
  "\\\\evil.com",
  "//evil.com",
  "///evil.com",
  "/\t/evil.com",
  "/\n/evil.com",
  "https://evil.com",
  "http://www.example.com/polls",
  "https://www.example.com.evil.com/polls",
  "https://www.example.com@evil.com/polls",
  "javascript:alert(1)",
  "JavaScript:alert(1)",
  "data:text/html,<p>hi</p>",
  "blob:https://www.example.com/abc",
  "https://",
];

describe("safeLink", () => {
  const { safeLink } = loadWorker();

  it("opens this site's own links", () => {
    expect(safeLink("/polls")).toBe(`${ORIGIN}/polls`);
    expect(safeLink("/polls?tier=w")).toBe(`${ORIGIN}/polls?tier=w`);
    expect(safeLink("/today?tier=f#songs")).toBe(`${ORIGIN}/today?tier=f#songs`);
    expect(safeLink(`${ORIGIN}/schedule`)).toBe(`${ORIGIN}/schedule`);
  });

  it.each(OFF_SITE)("falls back to the home page for %j", (link) => {
    expect(safeLink(link)).toBe(`${ORIGIN}/`);
  });

  it("falls back to the home page when there's no link to read", () => {
    for (const link of [undefined, null, 42, {}, ["/polls"]]) expect(safeLink(link)).toBe(`${ORIGIN}/`);
  });

  it("can be applied to its own answer without leaving the site", () => {
    // Ours as a URL, but its path alone (`//evil.com`) would not be.
    const once = safeLink("/.//evil.com");
    expect(new URL(once).origin).toBe(ORIGIN);
    expect(safeLink(once)).toBe(once);
    expect(new URL(safeLink(once)).origin).toBe(ORIGIN);
  });
});

describe("push", () => {
  it("shows the message's own words and stores a safe link", async () => {
    const worker = loadWorker();
    await worker.push({ data: { title: "Poll results are in", body: "Best toast?", link: "/polls?tier=r", tag: "poll-1" } });
    expect(worker.showNotification).toHaveBeenCalledWith(
      "Poll results are in",
      expect.objectContaining({ body: "Best toast?", tag: "poll-1", data: { link: `${ORIGIN}/polls?tier=r` } })
    );
    await worker.push({ data: { title: "x", link: "/\\evil.com" } });
    expect(worker.showNotification.mock.calls[1][1].data).toEqual({ link: `${ORIGIN}/` });
  });

  it("still shows something for a payload it can't read", async () => {
    const worker = loadWorker();
    await worker.push(null);
    expect(worker.showNotification).toHaveBeenCalledWith("Shorelines", expect.objectContaining({ body: "" }));
  });
});

describe("notificationclick", () => {
  it("opens the link when no tab is open, and never an off-site one", async () => {
    const worker = loadWorker();
    await worker.click("/polls?tier=w");
    expect(worker.openWindow).toHaveBeenLastCalledWith(`${ORIGIN}/polls?tier=w`);
    await worker.click("/\\evil.com");
    expect(worker.openWindow).toHaveBeenLastCalledWith(`${ORIGIN}/`);
  });

  it("prefers a tab already on that page, then another reading page", async () => {
    const [today, polls] = [tab("/today?tier=w"), tab("/polls")];
    const worker = loadWorker([today, polls]);
    await worker.click("/polls?tier=w");
    expect(polls.navigate).toHaveBeenCalledWith(`${ORIGIN}/polls?tier=w`);
    expect(polls.focus).toHaveBeenCalled();
    expect(today.navigate).not.toHaveBeenCalled();

    const onlyToday = tab("/today");
    const second = loadWorker([onlyToday]);
    await second.click("/polls");
    expect(onlyToday.navigate).toHaveBeenCalledWith(`${ORIGIN}/polls`);
    expect(second.openWindow).not.toHaveBeenCalled();
  });

  it("never takes over a form, an upload, the dashboard or the DJ display", async () => {
    const busy = ["/rsvp?tier=f", "/memories", "/chat", "/photos", "/join", "/dashboard", "/dashboard/dj"].map((p) => tab(p));
    const worker = loadWorker(busy);
    await worker.click("/polls");
    for (const open of busy) expect(open.navigate).not.toHaveBeenCalled();
    expect(worker.openWindow).toHaveBeenCalledWith(`${ORIGIN}/polls`);
  });

  it("opens the link itself when the tab can't be navigated", async () => {
    for (const navigate of [async () => null, async () => Promise.reject(new TypeError("not controlled"))]) {
      const stuck = tab("/today", navigate);
      const worker = loadWorker([stuck]);
      await worker.click("/polls");
      expect(stuck.focus).not.toHaveBeenCalled();
      expect(worker.openWindow).toHaveBeenCalledWith(`${ORIGIN}/polls`);
    }
  });
});
