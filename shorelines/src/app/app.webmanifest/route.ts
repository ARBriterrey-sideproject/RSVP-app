import { resolveTier, tierCode } from "@/content/wedding";
import { buildManifest } from "@/lib/guest/manifest";

/**
 * The generic manifest, linked from every page at first paint by
 * `AppManifestLink`. Chrome only treats a site as an installable app — and only
 * fires `beforeinstallprompt`, which is what lets our banner's button install
 * in one tap — when the page it is judging carries a manifest. Before this the
 * only manifest was the per-guest one, written in after a Firestore lookup on
 * two screens, so most page loads looked like a plain website and Chrome's
 * menu offered "Install page as app" (a shortcut) instead.
 *
 * `start_url` keeps the guest's tier letter, so an icon installed before
 * replying reopens the invite they were sent rather than widening to `full`.
 * Once a reply exists, `useInstall` swaps in `/manifest/[code]`, which reopens
 * the reply itself.
 */
export async function GET(request: Request) {
  const tier = new URL(request.url).searchParams.get("tier") ?? undefined;
  const manifest = buildManifest(
    `/?tier=${tierCode(resolveTier(tier))}`,
    "Your invitation, on your home screen."
  );
  return Response.json(manifest, {
    headers: {
      "Content-Type": "application/manifest+json",
      "Cache-Control": "public, max-age=3600",
    },
  });
}
