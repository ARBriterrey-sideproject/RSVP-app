/**
 * Pulls an 11-character YouTube video id out of whatever the couple paste:
 * a watch, live, embed or youtu.be link, or the bare id itself. Anything else
 * (another host, a playlist-only link, free text) is `null`, so the dashboard
 * never saves something the callable would refuse.
 */

const ID = /^[A-Za-z0-9_-]{11}$/;
const HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

export function parseYouTubeId(input: string): string | null {
  const text = input.trim();
  if (ID.test(text)) return text;

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;

  const host = url.hostname.toLowerCase();
  let candidate: string | null = null;

  if (host === "youtu.be") {
    candidate = url.pathname.split("/")[1] ?? null;
  } else if (HOSTS.has(host)) {
    const [, kind, id] = url.pathname.split("/");
    if (url.pathname === "/watch") candidate = url.searchParams.get("v");
    else if (kind === "live" || kind === "embed" || kind === "v") candidate = id ?? null;
  }

  return candidate && ID.test(candidate) ? candidate : null;
}
