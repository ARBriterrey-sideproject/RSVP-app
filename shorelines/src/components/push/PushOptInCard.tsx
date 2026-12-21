"use client";

/**
 * "Get a ping for poll results and song requests" — the one-time ask, on the
 * RSVP done screen and on Today/Upcoming. Nothing prompts until the guest
 * taps "Turn on"; "Not now" is remembered on the device and the card doesn't
 * come back (the header bell is the way back in). See src/lib/push/state.ts
 * `cardState` for every case, and functions/src/notifications.ts for what is
 * sent.
 *
 * Renders nothing when NEXT_PUBLIC_FIREBASE_VAPID_KEY is unset.
 */

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { BellRing } from "lucide-react";
import { Card } from "@/components/levels";
import { PUSH_ENABLED, DEFAULT_PREFS, cardState } from "@/lib/push/state";
import {
  closeDeniedNotice,
  notNow,
  openDeniedNotice,
  turnOn,
  usePush,
} from "@/lib/push/usePush";

export function PushOptInCard({ className = "" }: { className?: string }) {
  const t = useTranslations("push.card");
  const locale = useLocale();
  const push = usePush();
  const [confirmed, setConfirmed] = useState(false);

  const computed = cardState({
    enabled: PUSH_ENABLED,
    support: push.support,
    permission: push.permission,
    local: push.local,
  });
  const state = push.deniedNoticeOpen ? "denied" : computed;

  // Shown once: recorded the moment it first appears.
  useEffect(() => {
    if (computed === "denied") openDeniedNotice();
  }, [computed]);

  if (!PUSH_ENABLED) return null;
  if (!confirmed && state === "hidden") return null;

  // iOS Home Screen apps can't open browser site settings; they use iOS Settings.
  const deniedBody = push.support === "supported" && isIOSApp() ? t("deniedBodyIos") : t("deniedBody");

  return (
    <div className={className}>
      <Card role="region" aria-label={t("title")} className="flex items-start gap-3">
        <span
          aria-hidden
          className="mt-0.5 flex size-8 flex-none items-center justify-center rounded-full bg-deeptide/[0.08] text-deeptide"
        >
          <BellRing size={16} strokeWidth={1.6} />
        </span>
        <div className="min-w-0 flex-1 text-left">
          <p className="font-sans text-[13.5px] font-medium leading-[1.4] text-deeptide">
            {state === "denied" ? t("deniedTitle") : t("title")}
          </p>

          {confirmed ? (
            <p role="status" className="mt-1 font-sans text-[12.5px] leading-[1.5] text-driftwood-soft">
              {t("done")}
            </p>
          ) : null}
          {!confirmed && state === "ios-install" ? (
            <p className="mt-1 font-sans text-[12.5px] leading-[1.5] text-driftwood-soft">
              {t("iosBody")}
            </p>
          ) : null}
          {!confirmed && state === "denied" ? (
            <p className="mt-1 font-sans text-[12.5px] leading-[1.5] text-driftwood-soft">
              {deniedBody}
            </p>
          ) : null}
          {!confirmed && push.error ? (
            <p role="alert" className="mt-1 font-sans text-[12px] leading-[1.5] text-coral-ink">
              {t("failed")}
            </p>
          ) : null}

          {!confirmed ? (
            <div className="mt-3 flex items-center gap-4">
              {state === "ask" ? (
                <button
                  type="button"
                  disabled={push.busy}
                  onClick={async () => {
                    const outcome = await turnOn(DEFAULT_PREFS, locale);
                    if (outcome === "on") setConfirmed(true);
                  }}
                  className="rounded-pill bg-deeptide px-4 py-2 font-sans text-[12.5px] font-medium text-foam disabled:opacity-60"
                >
                  {push.busy ? t("turningOn") : t("turnOn")}
                </button>
              ) : null}
              {state === "denied" ? (
                <button
                  type="button"
                  onClick={closeDeniedNotice}
                  className="py-2 font-sans text-[12px] font-medium uppercase tracking-[0.14em] text-coral-ink"
                >
                  {t("ok")}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={push.busy}
                  onClick={notNow}
                  className="py-2 font-sans text-[12.5px] font-medium text-driftwood-soft disabled:opacity-60"
                >
                  {t("notNow")}
                </button>
              )}
            </div>
          ) : null}
        </div>
      </Card>
    </div>
  );
}

function isIOSApp(): boolean {
  return (
    typeof navigator !== "undefined" &&
    (navigator as { standalone?: boolean }).standalone === true
  );
}
