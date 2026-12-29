import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { TodayScreen } from "@/components/today/TodayScreen";
import { getWeddingConfig } from "@/content/wedding";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => Object.assign((key: string) => key, { has: () => false }),
}));
vi.mock("@/components/today/useGuestRsvp", () => ({
  useGuestRsvp: () => ({ loaded: true, verified: false }),
}));
vi.mock("@/components/layout/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/components/today/InstallBanner", () => ({ InstallBanner: () => null }));
vi.mock("@/components/push/PushOptInCard", () => ({ PushOptInCard: () => null }));
vi.mock("@/components/auth/GuestSignOut", () => ({ GuestSignOut: () => null }));

function today(time: string, override = false, off: string[] = []) {
  return renderToStaticMarkup(createElement(TodayScreen, {
    config: getWeddingConfig(),
    tier: "full",
    initialNow: new Date(`2026-12-29T${time}:00+05:30`),
    songRequestsOverride: override,
    songQueueOffEventIds: off,
  }));
}

it("links to /songs during Sangeet only with the override and queue enabled", () => {
  expect(today("19:00", true)).toContain('href="/songs?tier=f"');
  expect(today("19:00")).not.toContain('href="/songs?tier=f"');
  expect(today("19:00", true, ["sangeet"])).not.toContain('href="/songs?tier=f"');
});

it.each(["11:00", "19:00"])("offers signed-out guests exactly one poll link at %s", (time) => {
  expect(today(time).match(/href="\/polls\?tier=f"/g)).toHaveLength(1);
});
