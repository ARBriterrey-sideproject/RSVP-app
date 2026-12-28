"use client";

/**
 * The outer wrapper every guest screen past the landing page uses: a
 * viewport-locked card (`h-dvh`, `overflow-hidden`) rather than a normal
 * scrolling document, because each screen manages its own internal scroll
 * region (and, on `RsvpFlow`/`ChatScreen`/`MemoriesComposer`, a sticky
 * footer). `InviteLanding` is a real scrolling document with no tab bar, so
 * it doesn't use this — see its own full-bleed `<main>`.
 *
 * Screens keep full control of their own header/content/footer markup as
 * `children`; this component only owns the outer shell class string (one
 * copy instead of eight) and the `BottomTabBar` render, since every call
 * site was hand-computing the same `tab`/`tier`/`live` wiring anyway. Pass
 * no `tab` for the two screens reached by link rather than tab (Polls,
 * Memories) and nothing renders.
 *
 * The outer div is full-bleed (no max-width) so background and the
 * desktop top-nav run edge-to-edge; a separate inner wrapper caps
 * `children` at `max-w-content` so prose/forms/lists stay readable on wide
 * viewports. A screen with genuine full-bleed content of its own (only
 * TodayScreen's hero, today) has to explicitly break back out of that cap.
 */

import type { ReactNode } from "react";
import { BottomTabBar, type Tab } from "@/components/nav/BottomTabBar";
import {
  useFamilyCode,
  useFamilyVisit,
  useValidateFamilyCode,
} from "@/components/today/useFamilyVisit";
import { useGuestRsvp } from "@/components/today/useGuestRsvp";
import { PushBell } from "@/components/push/PushBell";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import type { Tier } from "@/content/wedding";

type TabBarProps = {
  active: Tab | "none";
  tier: Tier;
  live?: boolean;
  photosTab?: boolean;
  hideRsvp?: boolean;
};

/**
 * Hides the RSVP tab app-wide on a device that has opened a family invite and
 * has no reply of its own. The reply lookup only runs when a code is
 * remembered — everyone else renders the plain bar with no extra reads.
 */
function FamilyAwareTabBar(props: TabBarProps) {
  const code = useFamilyCode();
  if (!code) return <BottomTabBar {...props} />;
  return <RememberedFamilyTabBar {...props} code={code} />;
}

function RememberedFamilyTabBar({
  code,
  ...props
}: TabBarProps & { code: string }) {
  const guest = useGuestRsvp();
  useValidateFamilyCode(code);
  const view = useFamilyVisit({
    loaded: guest.loaded,
    failed: guest.failed,
    hasReply: guest.perEventAttendance !== null,
  });
  return <BottomTabBar {...props} hideRsvp={props.hideRsvp || view.hideRsvp} />;
}

export function AppShell({
  children,
  tab,
  tier,
  live,
  photosTab,
  hideRsvp,
  bell,
  language = true,
}: {
  children: ReactNode;
  /** `"none"` shows the tab bar with no tab highlighted (see BottomTabBar). */
  tab?: Tab | "none";
  tier?: Tier;
  live?: boolean;
  /** See BottomTabBar: the Photos tab outlives the wedding window. */
  photosTab?: boolean;
  /** See BottomTabBar: leaves the RSVP tab out of the bar. */
  hideRsvp?: boolean;
  /**
   * The notifications bell, top right. Defaults to wherever the tab bar shows
   * (a guest who is in the app, not mid-form); /polls opts in too.
   */
  bell?: boolean;
  /**
   * The language switcher, top right on every guest screen so it is always
   * in the same place. Off only where the screen carries its own in its
   * header (the RSVP wizard, the venue sign-in).
   */
  language?: boolean;
}) {
  const showTabs = Boolean(tab && tier);
  const showBell = bell ?? showTabs;
  return (
    <div className="relative flex h-dvh w-full flex-col overflow-hidden bg-sand">
      {/* Ahead of the capped wrapper: BottomTabBar's mobile nav is `fixed`, so
          DOM order doesn't affect it, but its desktop nav is a normal-flow
          top bar and needs to be the first flex child to land at the top,
          full-bleed rather than capped to the reading column below. */}
      {showTabs ? (
        <FamilyAwareTabBar
          active={tab!}
          tier={tier!}
          live={live}
          photosTab={photosTab}
          hideRsvp={hideRsvp}
        />
      ) : null}
      {/* Over the screen's own header, clear of the notch; on desktop they sit
          at the right end of the top nav. The bell renders nothing until push
          is configured (NEXT_PUBLIC_FIREBASE_VAPID_KEY). */}
      {showBell || language ? (
        <div className="absolute right-4 top-[max(12px,env(safe-area-inset-top))] z-30 flex items-center gap-2 md:top-2.5">
          {language ? <LanguageSwitcher tone="float" /> : null}
          {showBell ? <PushBell /> : null}
        </div>
      ) : null}
      <div className="mx-auto flex min-h-0 w-full max-w-content flex-1 flex-col">
        {children}
      </div>
    </div>
  );
}
