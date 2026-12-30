/**
 * The ceremony stream when it runs on Facebook Live.
 *
 * Facebook has no id-only embed: its player takes the video's *address* and
 * refuses some of the addresses its own apps hand out. `/watch/live/?v=…` (the
 * address bar during a live) renders "unavailable" where `/watch/?v=…` for the
 * same video plays, so anything carrying a numeric id is rewritten to a form
 * the player takes. Share links (`/share/v/…`, `fb.watch/…`) carry no id at
 * all; the callable follows those to the real address when it saves.
 *
 * Keep the parser in sync with `parseFacebookVideoUrl` in
 * functions/src/facebook.ts, which can't import this file.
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

export function parseFacebookVideo(input: string): FacebookVideo | null {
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
    return href && !href.includes("/plugins/") ? parseFacebookVideo(href) : null;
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

/** Facebook's embedded player for a stored video address. */
export function facebookEmbedSrc(url: string): string {
  const params = new URLSearchParams({
    href: url,
    show_text: "false",
    autoplay: "false",
  });
  return `https://www.facebook.com/plugins/video.php?${params}`;
}
