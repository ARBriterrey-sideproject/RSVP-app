import { afterEach, describe, expect, it, vi } from "vitest";
import { currentInviteTier, inviteTier, tierInUrl } from "@/lib/guest/inviteTier";

/**
 * Which invite a device can honestly say its guest is on
 * (src/lib/guest/inviteTier.ts). The point of every case: `full` is never
 * assumed, because a bare visit and the venue QR both put `?tier=f` in the
 * address bar for someone who may hold a narrower invite.
 */

const at = (path: string) => `https://www.example.com${path}`;
const guest = (current: string, arrival: string | null, replied: "f" | "w" | "r" | null = null) =>
  inviteTier({ replied, current: at(current), arrival: arrival === null ? null : at(arrival) });

describe("tierInUrl", () => {
  it("reads the three letters and nothing else", () => {
    expect(tierInUrl(at("/?tier=f"))).toBe("full");
    expect(tierInUrl(at("/today?tier=w&x=1"))).toBe("wedding_only");
    expect(tierInUrl(at("/rsvp?tier=r"))).toBe("reception_only");
    for (const path of ["/", "/polls", "/?tier=", "/?tier=x", "/?tier=reception_only", "/?tier=toString"]) {
      expect(tierInUrl(at(path)), path).toBeNull();
    }
    expect(tierInUrl(null)).toBeNull();
    expect(tierInUrl("not a url")).toBeNull();
  });
});

describe("inviteTier", () => {
  it("is the invite link they came in on, wherever they've gone since", () => {
    expect(guest("/?tier=r", "/?tier=r")).toBe("reception_only");
    expect(guest("/today?tier=f", "/?tier=f")).toBe("full");
    expect(guest("/polls?tier=w", null)).toBe("wedding_only"); // after a reload
    // The song queue's sign-in link drops the letter and comes back as `f`.
    expect(guest("/today?tier=f", "/?tier=r")).toBe("reception_only");
  });

  it("is unknown when only the app itself said `f`", () => {
    expect(guest("/polls", "/polls")).toBeNull();
    expect(guest("/today?tier=f", "/")).toBeNull(); // a bare visit, then a tab
    expect(guest("/today?tier=f", "/join")).toBeNull(); // the venue QR
    expect(guest("/today?tier=f", null)).toBeNull(); // the same, reloaded
  });

  it("is their own reply's, over any link", () => {
    expect(guest("/today?tier=f", "/?tier=f", "w")).toBe("wedding_only");
    expect(guest("/polls", "/polls", "f")).toBe("full");
  });
});

describe("currentInviteTier", () => {
  afterEach(() => vi.unstubAllGlobals());
  const visit = (page: { now: string; opened: string; type?: string; referrer?: string; cookie?: string }) => {
    vi.stubGlobal("window", { location: { href: at(page.now), origin: at("") } });
    vi.stubGlobal("document", { referrer: page.referrer ?? "", cookie: page.cookie ?? "" });
    vi.stubGlobal("performance", {
      getEntriesByType: () => [{ type: page.type ?? "navigate", name: at(page.opened) }],
    });
    return currentInviteTier();
  };

  it("trusts `f` only on a page opened from outside the app", () => {
    const full = { now: "/today?tier=f", opened: "/today?tier=f" };
    expect(visit(full)).toBe("full");
    expect(visit({ ...full, referrer: "https://web.whatsapp.com/" })).toBe("full");
    expect(visit({ ...full, type: "reload" })).toBeNull();
    expect(visit({ ...full, referrer: at("/join") })).toBeNull();
    expect(visit({ ...full, opened: "/join" })).toBeNull();
  });

  it("reads the reply's letter out of the cookies", () => {
    const page = { now: "/today", opened: "/today" };
    expect(visit({ ...page, cookie: "NEXT_LOCALE=hi; shorelines_replied=r; a=b" })).toBe("reception_only");
    expect(visit({ ...page, cookie: "shorelines_replied=zzz" })).toBeNull();
    expect(visit({ ...page, cookie: "not_shorelines_replied=r" })).toBeNull();
  });
});
