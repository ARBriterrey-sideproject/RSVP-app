import { afterEach, describe, expect, it, vi } from "vitest";
import { facebookEmbedSrc, parseFacebookVideo } from "@/lib/wedding/facebook";
import {
  parseFacebookVideoUrl,
  resolveFacebookVideo,
} from "../../functions/src/facebook";

const ID = "10153231379946729";
const PROFILE = `https://www.facebook.com/some.profile/videos/${ID}/`;
const WATCH = `https://www.facebook.com/watch/?v=${ID}`;

// The parser exists twice (the functions package can't import the app's), so
// both copies answer to the same table.
describe.each([
  ["app", parseFacebookVideo],
  ["functions", parseFacebookVideoUrl],
])("Facebook video links (%s)", (_name, parse) => {
  it.each([
    [`https://www.facebook.com/some.profile/videos/${ID}/`, PROFILE],
    [`https://m.facebook.com/some.profile/videos/${ID}/?ref=share`, PROFILE],
    [`https://www.facebook.com/some.profile/videos/our-wedding/${ID}/`, PROFILE],
    [`facebook.com/some.profile/videos/${ID}`, PROFILE],
    [`https://www.facebook.com/watch/live/?v=${ID}&ref=watch_permalink`, WATCH],
    [`https://www.facebook.com/watch/?v=${ID}`, WATCH],
    [`https://www.facebook.com/video.php?v=${ID}`, WATCH],
    [`https://www.facebook.com/reel/${ID}`, WATCH],
    [
      `<iframe src="https://www.facebook.com/plugins/video.php?height=314&amp;href=${encodeURIComponent(PROFILE)}&amp;show_text=false" width="560"></iframe>`,
      PROFILE,
    ],
  ])("reads %s", (input, url) => {
    expect(parse(input)).toEqual({ url, short: false });
  });

  it.each([
    ["https://www.facebook.com/share/v/1AbCdEfGhi/?mibextid=x", "https://www.facebook.com/share/v/1AbCdEfGhi/"],
    ["https://www.facebook.com/share/1AbCdEfGhi/", "https://www.facebook.com/share/1AbCdEfGhi/"],
    ["https://fb.watch/aBcD_12-xy/", "https://fb.watch/aBcD_12-xy/"],
  ])("marks %s as a share link", (input, url) => {
    expect(parse(input)).toEqual({ url, short: true });
  });

  it.each([
    "",
    "hello",
    "https://www.facebook.com/some.profile",
    "https://www.facebook.com/share/x/1AbCdEfGhi/",
    `https://facebook.com.example.com/some.profile/videos/${ID}/`,
    `https://example.com/watch/?v=${ID}`,
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "javascript:alert(1)",
  ])("rejects %j", (input) => {
    expect(parse(input)).toBeNull();
  });
});

it("builds a player address that carries the video's own", () => {
  const src = new URL(facebookEmbedSrc(PROFILE));
  expect(src.origin + src.pathname).toBe("https://www.facebook.com/plugins/video.php");
  expect(src.searchParams.get("href")).toBe(PROFILE);
});

describe("resolveFacebookVideo", () => {
  const short = { url: "https://www.facebook.com/share/v/1AbCdEfGhi/", short: true };
  const redirect = (location: string) =>
    ({ status: 302, headers: new Headers({ location }) }) as Response;

  afterEach(() => vi.unstubAllGlobals());

  it("follows a share link to the video", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(redirect(`${PROFILE}?rdid=x`)));
    expect(await resolveFacebookVideo(short)).toBe(PROFILE);
  });

  it("reads the address behind a login page", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        redirect(`https://www.facebook.com/login/?next=${encodeURIComponent(PROFILE)}`)
      )
    );
    expect(await resolveFacebookVideo(short)).toBe(PROFILE);
  });

  it("never fetches outside Facebook, and keeps the link when it can't resolve", async () => {
    const fetchMock = vi.fn().mockResolvedValue(redirect("http://169.254.169.254/latest/"));
    vi.stubGlobal("fetch", fetchMock);
    expect(await resolveFacebookVideo(short)).toBe(short.url);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("timed out")));
    expect(await resolveFacebookVideo(short)).toBe(short.url);
  });

  it("doesn't fetch an address that is already the video", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await resolveFacebookVideo({ url: PROFILE, short: false })).toBe(PROFILE);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
