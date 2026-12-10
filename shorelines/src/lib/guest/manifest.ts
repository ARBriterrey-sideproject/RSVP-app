import { APP_NAME } from "@/content/wedding";

/**
 * The one shape both web app manifests share: the generic one every page links
 * from first paint (`/app.webmanifest`) and the per-guest one `useInstall`
 * swaps in once a reply has loaded (`/manifest/[code]`).
 *
 * `id` is fixed so the two describe the *same* app — swapping the link's href
 * changes where the icon opens, never which app Chrome thinks it is.
 */
export function buildManifest(startUrl: string, description: string) {
  return {
    id: "/",
    name: APP_NAME,
    short_name: APP_NAME,
    description,
    start_url: startUrl,
    scope: "/",
    display: "standalone",
    background_color: "#fbf6ee",
    theme_color: "#1f6f73",
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
  };
}
