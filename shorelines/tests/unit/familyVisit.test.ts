import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FAMILY_CODE_EVENT,
  FAMILY_CODE_KEY,
  clearFamilyCode,
  familyView,
  isShareCode,
  readFamilyCode,
  rememberFamilyCode,
} from "@/lib/guest/familyVisit";
import { clearReplied, markReplied } from "@/lib/guest/replied";

const CODE = "3ypbdrehf6";
const OTHER = "abcdefghjk";

/** No jsdom here: a Map-backed Storage and a window that counts events. */
function stubBrowser() {
  const map = new Map<string, string>();
  const events: string[] = [];
  const localStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
  vi.stubGlobal("window", {
    localStorage,
    dispatchEvent: (e: Event) => {
      events.push(e.type);
      return true;
    },
  });
  vi.stubGlobal("document", { cookie: "" });
  return { map, events };
}

describe("family code storage", () => {
  let env: ReturnType<typeof stubBrowser>;
  beforeEach(() => {
    env = stubBrowser();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("remembers a valid code and stores only the code", () => {
    rememberFamilyCode(CODE);
    expect(readFamilyCode()).toBe(CODE);
    expect([...env.map.entries()]).toEqual([[FAMILY_CODE_KEY, CODE]]);
  });

  it("announces a change on this tab, once", () => {
    rememberFamilyCode(CODE);
    rememberFamilyCode(CODE);
    expect(env.events).toEqual([FAMILY_CODE_EVENT]);
  });

  it("rejects anything that isn't a share code", () => {
    for (const bad of ["", "short", "TOOLONGCODE1", "has space!", "UPPERCASE1", "../etc/pw"]) {
      rememberFamilyCode(bad);
    }
    expect(readFamilyCode()).toBeNull();
    expect(isShareCode(CODE)).toBe(true);
    expect(isShareCode(undefined)).toBe(false);
  });

  it("ignores a tampered stored value", () => {
    env.map.set(FAMILY_CODE_KEY, "<script>alert(1)</script>");
    expect(readFamilyCode()).toBeNull();
  });

  it("clears the code", () => {
    rememberFamilyCode(CODE);
    clearFamilyCode();
    expect(readFamilyCode()).toBeNull();
    expect(env.map.size).toBe(0);
  });

  it("clearing a specific code leaves a different family alone", () => {
    rememberFamilyCode(OTHER);
    clearFamilyCode(CODE);
    expect(readFamilyCode()).toBe(OTHER);
    clearFamilyCode(OTHER);
    expect(readFamilyCode()).toBeNull();
  });

  it("is a no-op with no window (server render)", () => {
    vi.unstubAllGlobals();
    expect(readFamilyCode()).toBeNull();
    expect(() => rememberFamilyCode(CODE)).not.toThrow();
    expect(() => clearFamilyCode()).not.toThrow();
  });

  it("survives storage that throws (private mode)", () => {
    vi.stubGlobal("window", {
      get localStorage(): Storage {
        throw new Error("denied");
      },
      dispatchEvent: () => true,
    });
    expect(readFamilyCode()).toBeNull();
    expect(() => rememberFamilyCode(CODE)).not.toThrow();
  });

  it("a reply of the guest's own supersedes the remembered family", () => {
    rememberFamilyCode(CODE);
    markReplied("f");
    expect(readFamilyCode()).toBeNull();
  });

  it("settling to no reply keeps the code (clearReplied is the cookie only)", () => {
    rememberFamilyCode(CODE);
    clearReplied();
    expect(readFamilyCode()).toBe(CODE);
  });
});

describe("familyView", () => {
  it("has a reply of their own → normal UI, whatever code is held", () => {
    expect(familyView({ code: CODE, loaded: true, hasReply: true })).toEqual({
      hideRsvp: false,
      showFamilyCard: false,
      code: null,
    });
  });

  it("has a code and no reply → family card and no RSVP tab", () => {
    expect(familyView({ code: CODE, loaded: true, hasReply: false })).toEqual({
      hideRsvp: true,
      showFamilyCard: true,
      code: CODE,
    });
  });

  it("has neither → normal UI", () => {
    expect(familyView({ code: null, loaded: true, hasReply: false })).toEqual({
      hideRsvp: false,
      showFamilyCard: false,
      code: null,
    });
  });

  it("code held but lookup pending → tab hidden, card waits", () => {
    expect(familyView({ code: CODE, loaded: false, hasReply: false })).toEqual({
      hideRsvp: true,
      showFamilyCard: false,
      code: CODE,
    });
  });

  it("no code and no lookup yet → normal UI", () => {
    expect(familyView({ code: null, loaded: false, hasReply: false }).hideRsvp).toBe(false);
  });
});
