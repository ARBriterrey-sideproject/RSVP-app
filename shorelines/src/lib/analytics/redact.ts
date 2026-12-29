/**
 * What Vercel Web Analytics may learn about a page URL.
 *
 * Several URLs in this app carry credentials, so the URL is rebuilt from an
 * allow-list rather than scrubbed of known-bad parts:
 *
 * - `/rsvp?recover=<code>` signs whoever holds it in as that guest.
 * - `/i/<shareCode>` is a family's read-only invite; the code is the credential.
 * - `/manifest/<recoveryCode>` embeds the same recovery code.
 *
 * The query string is dropped except `tier`, whose values (`f` / `w` / `r`)
 * are already public and say which invite link brought the visit. The hash
 * goes too. A share-code path collapses to `/i/[code]`; the manifest and the
 * auth proxy (`/__/auth/*`) aren't page views and are not sent at all.
 */
const TIER_VALUE = /^[a-z_]{1,20}$/;

export function redactAnalyticsUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }

  const path = url.pathname;
  if (path.startsWith("/manifest/") || path.startsWith("/__/")) return null;
  const safePath = path.startsWith("/i/") ? "/i/[code]" : path;

  const tier = url.searchParams.get("tier");
  const query = tier && TIER_VALUE.test(tier) ? `?tier=${tier}` : "";
  return `${url.origin}${safePath}${query}`;
}
