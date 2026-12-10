"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { X } from "lucide-react";
import { useInstall } from "@/lib/guest/useInstall";
import { BOTTOM_TAB_BAR_HEIGHT } from "@/components/nav/BottomTabBar";

const KEY = "shorelines_install_dismissed";
// A dismissal is a "not now", never a "never": back the next day at the latest.
const SNOOZE_MS = 24 * 60 * 60 * 1000;

function snoozed() {
  try {
    const at = Number(localStorage.getItem(KEY));
    return at > 0 && Date.now() - at < SNOOZE_MS;
  } catch {
    return false;
  }
}

/**
 * A dismissible "keep this on your home screen" banner for guests who have
 * replied. Sits just above the tab bar; only rendered once the browser can
 * actually install (or on iOS/Android without a prompt, where we can only
 * explain the browser menu), is hidden once installed, and stays away for at
 * most a day after a dismissal.
 */
export function InstallBanner({ recoveryCode }: { recoveryCode: string | null }) {
  const t = useTranslations("rsvp.install");
  const { canPrompt, showIOSHint, showAndroidHint, installable, install } =
    useInstall(recoveryCode);
  const [hidden, setHidden] = useState(snoozed);

  if (!recoveryCode || !installable || hidden) return null;

  function dismiss() {
    try {
      localStorage.setItem(KEY, String(Date.now()));
    } catch {}
    setHidden(true);
  }

  return (
    <div
      className="fixed inset-x-0 z-30 px-4"
      style={{ bottom: BOTTOM_TAB_BAR_HEIGHT + 12 }}
    >
      <div
        role="region"
        aria-label={t("title")}
        className="mx-auto flex max-w-content items-start gap-3 rounded-card bg-card p-4 shadow-lg ring-1 ring-hairline"
      >
        <div className="min-w-0 flex-1">
          <p className="font-sans text-[13px] font-semibold text-deeptide">
            {t("title")}
          </p>
          <p className="mt-1 font-sans text-[12.5px] leading-[1.5] text-driftwood-soft">
            {showIOSHint
              ? t("iosBody")
              : showAndroidHint
                ? t("androidBody")
                : t("body")}
          </p>
          {canPrompt && !showIOSHint && (
            <button
              type="button"
              onClick={async () => {
                await install();
                dismiss();
              }}
              className="mt-2 font-sans text-xs font-medium uppercase tracking-[0.14em] text-coral-ink"
            >
              {t("cta")}
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={dismiss}
          aria-label={t("dismiss")}
          className="-m-1 p-1 text-driftwood-soft"
        >
          <X size={16} />
        </button>
      </div>
    </div>
  );
}
