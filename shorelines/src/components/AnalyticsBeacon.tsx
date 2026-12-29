"use client";

import { Analytics, type BeforeSendEvent } from "@vercel/analytics/next";
import { redactAnalyticsUrl } from "@/lib/analytics/redact";

/**
 * Vercel Web Analytics page views, with every URL passed through
 * `redactAnalyticsUrl` first, so recovery and share codes never leave the
 * browser. A client component because `beforeSend` is a function, which a
 * server component (the root layout) can't hand across. Records nothing in
 * development, and nothing until Web Analytics is enabled on the project.
 */
function beforeSend(event: BeforeSendEvent): BeforeSendEvent | null {
  const url = redactAnalyticsUrl(event.url);
  return url ? { ...event, url } : null;
}

export function AnalyticsBeacon() {
  return <Analytics beforeSend={beforeSend} />;
}
