import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

const nextConfig: NextConfig = {
  // Playwright's baseURL is 127.0.0.1 (see playwright.config.ts); Next 16
  // treats that as cross-origin from the dev server's own "localhost" and
  // silently drops every _next/static chunk request without this, which
  // leaves the page unhydrated with no console error to point at why.
  //
  // The sandboxed browser tool used for manual smoke-testing can't resolve
  // "localhost" back to this host and instead loads pages over the LAN IP,
  // which needs the same allowance.
  allowedDevOrigins: ["127.0.0.1", "192.168.3.4"],

  // Serves Firebase's sign-in pages from this site's own domain, so Google
  // sign-in survives Safari's and Chrome's storage partitioning. Inert until
  // a host is listed in NEXT_PUBLIC_FIREBASE_AUTH_PROXY_HOSTS; see authDomain()
  // in src/lib/firebase/client.ts for why and for the console step. Not under
  // the emulator, whose project has no firebaseapp.com site to proxy.
  async rewrites() {
    const project = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
    if (!project || project.startsWith("demo-")) return [];
    const target = `https://${project}.firebaseapp.com`;
    return [
      { source: "/__/auth/:path*", destination: `${target}/__/auth/:path*` },
      // Hosting's reserved config URLs, so this host answers exactly as
      // firebaseapp.com does (a 404 on a project without Hosting, as staging is).
      { source: "/__/firebase/:path*", destination: `${target}/__/firebase/:path*` },
    ];
  },
};

// Points at src/i18n/request.ts by default. No middleware is registered with
// it, because the locale comes from a cookie rather than a route segment.
export default createNextIntlPlugin()(nextConfig);
