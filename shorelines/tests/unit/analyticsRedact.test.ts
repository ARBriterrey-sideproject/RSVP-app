import { describe, expect, it } from "vitest";
import { redactAnalyticsUrl } from "@/lib/analytics/redact";

const O = "https://www.amrutashubham.com";

describe("redactAnalyticsUrl", () => {
  it("keeps a plain page as it is", () => {
    expect(redactAnalyticsUrl(`${O}/schedule`)).toBe(`${O}/schedule`);
  });

  it("keeps the tier code, which is already public", () => {
    expect(redactAnalyticsUrl(`${O}/?tier=w`)).toBe(`${O}/?tier=w`);
  });

  it("drops a recovery code from the query", () => {
    expect(redactAnalyticsUrl(`${O}/rsvp?recover=ABCDEFGHJKMNPQRSTUVW&tier=f`)).toBe(
      `${O}/rsvp?tier=f`
    );
    expect(redactAnalyticsUrl(`${O}/rsvp?recover=ABCDEFGHJKMNPQRSTUVW`)).toBe(`${O}/rsvp`);
  });

  it("drops every other parameter and the hash", () => {
    expect(redactAnalyticsUrl(`${O}/today?asOf=2026-12-29&invite=1#x`)).toBe(`${O}/today`);
  });

  it("refuses a tier value that isn't a short code", () => {
    expect(redactAnalyticsUrl(`${O}/?tier=${"x".repeat(40)}`)).toBe(`${O}/`);
    expect(redactAnalyticsUrl(`${O}/?tier=a%20b`)).toBe(`${O}/`);
  });

  it("collapses a family share code", () => {
    expect(redactAnalyticsUrl(`${O}/i/K7Q2M9XPLT`)).toBe(`${O}/i/[code]`);
  });

  it("does not send the manifest or the auth proxy", () => {
    expect(redactAnalyticsUrl(`${O}/manifest/ABCDEFGHJKMNPQRSTUVW`)).toBeNull();
    expect(redactAnalyticsUrl(`${O}/__/auth/handler?apiKey=x`)).toBeNull();
  });

  it("leaves paths that only start with i alone", () => {
    expect(redactAnalyticsUrl(`${O}/icons/icon-192.png`)).toBe(`${O}/icons/icon-192.png`);
  });

  it("sends nothing for an unparseable URL", () => {
    expect(redactAnalyticsUrl("not a url")).toBeNull();
  });
});
