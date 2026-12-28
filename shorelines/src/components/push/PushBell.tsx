"use client";

/**
 * The bell in the corner of every guest screen with a tab bar (AppShell): the
 * way to change notification choices after the opt-in card is gone — poll
 * results and song requests, one toggle each. Photos-of-you is stored but not
 * offered yet (see functions/src/notifications.ts).
 *
 * Also keeps an "on" device's server entry current (`resync`): a new token, a
 * new uid after verifying a number, or a language switch.
 *
 * Renders nothing when NEXT_PUBLIC_FIREBASE_VAPID_KEY is unset, or where the
 * browser can't do push at all.
 */

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { AnimatePresence, motion } from "motion/react";
import { Bell, BellOff } from "lucide-react";
import { onAuthStateChanged } from "firebase/auth";
import { getFirebase } from "@/lib/firebase/client";
import { NO_PREFS, PUSH_ENABLED, bellVisible, withPref } from "@/lib/push/state";
import { changePrefs, resync, usePush } from "@/lib/push/usePush";

export function PushBell({ className = "" }: { className?: string }) {
  const t = useTranslations("push");
  const locale = useLocale();
  const push = usePush();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const subscribed = push.local.decision === "on" && push.permission === "granted";

  // Re-save when the signed-in account changes or the language does.
  useEffect(() => {
    if (!subscribed) return;
    const { auth } = getFirebase();
    return onAuthStateChanged(auth, () => void resync(locale));
  }, [subscribed, locale]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: PointerEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!PUSH_ENABLED || !bellVisible(PUSH_ENABLED, push.support)) return null;

  const prefs = subscribed ? push.local.prefs : NO_PREFS;
  const blocked = push.permission === "denied";
  const iosApp = (navigator as { standalone?: boolean }).standalone === true;

  const rows: { type: "polls" | "songs"; label: string }[] = [
    { type: "polls", label: t("bell.polls") },
    { type: "songs", label: t("bell.songs") },
  ];

  return (
    <div ref={rootRef} className={`relative ${className}`}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("bell.open")}
        className="flex size-9 items-center justify-center rounded-full bg-[rgba(255,249,240,0.92)] text-deeptide shadow-[0_1px_2px_rgba(51,48,43,0.08),0_6px_16px_-8px_rgba(51,48,43,0.35)] transition-transform active:scale-95"
      >
        {subscribed ? (
          <Bell size={17} strokeWidth={1.7} aria-hidden />
        ) : (
          <BellOff size={17} strokeWidth={1.7} aria-hidden />
        )}
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            role="dialog"
            aria-label={t("bell.title")}
            initial={{ opacity: 0, scale: 0.92, y: -6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.94, y: -4 }}
            transition={{ type: "spring", stiffness: 420, damping: 32 }}
            style={{ transformOrigin: "top right" }}
            className="absolute right-0 top-[calc(100%+8px)] z-40 w-[264px] overflow-hidden rounded-card bg-card p-4 text-left shadow-[0_14px_32px_rgba(15,62,64,0.22)]"
          >
            <p className="font-sans text-[10.5px] font-semibold uppercase tracking-[0.24em] text-deeptide">
              {t("bell.title")}
            </p>

            {push.support === "ios-install" ? (
              <p className="mt-2 font-sans text-[12.5px] leading-[1.5] text-driftwood-soft">
                {t("card.iosBody")}
              </p>
            ) : blocked ? (
              <>
                <p className="mt-2 font-sans text-[13px] font-medium text-driftwood">
                  {t("card.deniedTitle")}
                </p>
                <p className="mt-1 font-sans text-[12.5px] leading-[1.5] text-driftwood-soft">
                  {iosApp ? t("card.deniedBodyIos") : t("card.deniedBody")}
                </p>
              </>
            ) : (
              <>
                <p className="mt-2 font-sans text-[12.5px] text-driftwood-soft">{t("bell.intro")}</p>
                <div className="mt-1.5 flex flex-col divide-y divide-hairline/60">
                  {rows.map(({ type, label }) => {
                    const checked = prefs[type];
                    return (
                      <button
                        key={type}
                        type="button"
                        role="switch"
                        aria-checked={checked}
                        disabled={push.busy}
                        onClick={() => void changePrefs(withPref(prefs, type, !checked), locale)}
                        className="flex items-center justify-between gap-3 py-2.5 text-left disabled:opacity-60"
                      >
                        <span className="font-sans text-[13.5px] text-driftwood">{label}</span>
                        <span
                          aria-hidden
                          className={`relative h-[22px] w-[38px] flex-none rounded-full transition-colors ${
                            checked ? "bg-deeptide" : "bg-driftwood/20"
                          }`}
                        >
                          <span
                            className={`absolute top-[3px] size-4 rounded-full bg-foam shadow-sm transition-[left] ${
                              checked ? "left-[19px]" : "left-[3px]"
                            }`}
                          />
                        </span>
                      </button>
                    );
                  })}
                </div>
                {push.error ? (
                  <p role="alert" className="mt-2 font-sans text-[12px] leading-[1.5] text-coral-ink">
                    {t("bell.failed")}
                  </p>
                ) : null}
              </>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
