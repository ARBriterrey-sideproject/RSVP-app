/**
 * Facebook Live addresses for the ceremony stream (`updateWeddingLive`).
 *
 * The parser is a copy of src/lib/wedding/facebook.ts, which this package
 * can't import; tests/unit/facebook.test.ts runs both over the same table.
 */

const HOSTS = new Set([
  "facebook.com",
  "www.facebook.com",
  "m.facebook.com",
  "web.facebook.com",
  "mbasic.facebook.com",
]);
const VIDEO_ID = /^\d{6,25}$/;
const SHARE_CODE = /^[A-Za-z0-9_-]{4,40}$/;

export interface FacebookVideo {
  /** The address to store, embed and link to. */
  url: string;
  /** A share link: only the callable can turn it into something that embeds. */
  short: boolean;
}

export function parseFacebookVideoUrl(input: string): FacebookVideo | null {
  let text = input.trim();

  // Facebook's own "Embed" button copies a whole <iframe>; the address is in it.
  if (text.startsWith("<")) {
    const src = /\ssrc="([^"]+)"/i.exec(text)?.[1];
    if (!src) return null;
    text = src.replace(/&amp;/g, "&");
  } else if (/^(www\.|m\.|web\.)?(facebook\.com|fb\.watch)\//i.test(text)) {
    text = `https://${text}`;
  }

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;

  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split("/").filter(Boolean);

  if (host === "fb.watch" || host === "www.fb.watch") {
    return parts.length === 1 && SHARE_CODE.test(parts[0])
      ? { url: `https://fb.watch/${parts[0]}/`, short: true }
      : null;
  }
  if (!HOSTS.has(host)) return null;

  if (parts[0] === "plugins" && parts[1] === "video.php") {
    const href = url.searchParams.get("href");
    return href && !href.includes("/plugins/") ? parseFacebookVideoUrl(href) : null;
  }

  if (parts[0] === "share") {
    const code = parts[parts.length - 1];
    const kind = parts.length === 3 ? parts[1] : null;
    if (parts.length < 2 || parts.length > 3 || !SHARE_CODE.test(code)) return null;
    if (kind !== null && !["v", "r", "p"].includes(kind)) return null;
    return {
      url: `https://www.facebook.com/share/${kind ? `${kind}/` : ""}${code}/`,
      short: true,
    };
  }

  // /{profile}/videos/{id} and /{profile}/videos/{title}/{id}
  const videos = parts.indexOf("videos");
  if (videos === 1) {
    const id = parts.slice(2).reverse().find((part) => VIDEO_ID.test(part));
    const profile = parts[0];
    if (!id || !/^[A-Za-z0-9.\-]{1,100}$/.test(profile)) return null;
    return { url: `https://www.facebook.com/${profile}/videos/${id}/`, short: false };
  }

  // /watch/?v=, /watch/live/?v=, /video.php?v=, /reel/{id}
  const id =
    parts[0] === "watch" || parts[0] === "video.php"
      ? url.searchParams.get("v")
      : parts[0] === "reel"
        ? parts[1]
        : null;
  return id && VIDEO_ID.test(id)
    ? { url: `https://www.facebook.com/watch/?v=${id}`, short: false }
    : null;
}

const HOPS = 5;
const TIMEOUT_MS = 6000;

/**
 * Follow a share link to the video it points at, because Facebook's player
 * takes the real address and not always the short one.
 *
 * Best effort by design: Facebook may answer a server with a login page or
 * nothing at all, and the couple are pasting this with a ceremony under way.
 * Failing to resolve returns the link as given, which still works as the plain
 * "watch it on Facebook" link; the dashboard says so.
 *
 * Every hop is re-checked against the Facebook hosts before it is fetched, so
 * a redirect can't point this server anywhere else.
 */
export async function resolveFacebookVideo(video: FacebookVideo): Promise<string> {
  if (!video.short) return video.url;
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let next = video.url;
  try {
    for (let hop = 0; hop < HOPS; hop++) {
      const response = await fetch(next, {
        redirect: "manual",
        signal,
        headers: { "User-Agent": "Mozilla/5.0", "Accept-Language": "en" },
      });
      const location = response.headers.get("location");
      if (response.status < 300 || response.status >= 400 || !location) break;

      let target = new URL(location, next);
      // A login wall names the page it is guarding.
      const guarded = target.pathname.startsWith("/login")
        ? target.searchParams.get("next")
        : null;
      if (guarded) target = new URL(guarded);

      const host = target.hostname.toLowerCase();
      if (target.protocol !== "https:" || !(HOSTS.has(host) || host === "fb.watch")) break;
      const found = parseFacebookVideoUrl(target.href);
      if (found && !found.short) return found.url;
      next = target.href;
    }
  } catch {
    // Timed out or refused: keep the link as given.
  }
  return video.url;
}
