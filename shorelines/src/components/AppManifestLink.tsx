"use client";

import { useSearchParams } from "next/navigation";

/**
 * Links the generic manifest from every page, carrying the tier letter from the
 * URL so an icon installed before replying keeps the guest's invite. React 19
 * hoists the `<link>` into `<head>` during server rendering, so Chrome sees it
 * in the first HTML rather than after hydration. See `/app.webmanifest`.
 *
 * `useInstall` rewrites this same tag's href to the per-guest manifest once a
 * reply has loaded, and puts it back on unmount.
 */
export function AppManifestLink() {
  const tier = useSearchParams().get("tier");
  const href = tier
    ? `/app.webmanifest?tier=${encodeURIComponent(tier)}`
    : "/app.webmanifest";
  return <link rel="manifest" href={href} />;
}
