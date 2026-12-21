"use client";

/**
 * The first-visit onboarding for a family invite (`/i/[code]`): four
 * single-line cards, the same kind of run as the photo-upload onboarding and
 * built from the same pieces (`OnboardingCard`, `StepCard`, `ProgressDots`).
 *
 * Shown once per device, not once per link: a relative who opens a second
 * family's invite on the same phone already knows what the page is. Dismissal
 * — skipping, finishing, Escape or tapping outside — is remembered in
 * `localStorage`. It can be skipped at any card, because the page behind it is
 * the whole point and the onboarding is only ever a courtesy.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { CalendarDays, HeartHandshake, QrCode, SquarePlus, X } from "lucide-react";
import { OnboardingCard, ProgressDots, StepCard } from "@/components/photos/OnboardingParts";

const STORAGE_KEY = "shorelines:family-invite-onboarded:v1";

const STEPS = [
  { key: "replied", Icon: HeartHandshake },
  { key: "nothing", Icon: CalendarDays },
  { key: "qr", Icon: QrCode },
  { key: "home", Icon: SquarePlus },
] as const;

/** `localStorage` can throw (private mode, storage blocked); fail towards showing. */
function alreadySeen(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function remember() {
  try {
    window.localStorage.setItem(STORAGE_KEY, "1");
  } catch {
    // Not remembered: the guest simply sees it again next time.
  }
}

export function FamilyInviteOnboarding({ host }: { /** First named person on the reply, if any. */ host?: string }) {
  // Read after mount, never during render: the server can't know, and a
  // first-render read would hydrate differently from the markup it was sent.
  const [open, setOpen] = useState(false);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- localStorage only exists on the client
    if (!alreadySeen()) setOpen(true);
  }, []);

  const close = useCallback(() => {
    remember();
    setOpen(false);
  }, []);

  if (!open) return null;
  return <Run host={host} onClose={close} />;
}

function Run({ host, onClose }: { host?: string; onClose: () => void }) {
  const t = useTranslations("shared.onboarding");
  const [step, setStep] = useState(0);
  const last = step === STEPS.length - 1;
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    panelRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const current = STEPS[step];
  const line =
    current.key === "replied"
      ? host
        ? t("steps.replied", { name: host })
        : t("steps.repliedAnonymous")
      : t(`steps.${current.key}`);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-tideline/45 sm:items-center">
      <button
        type="button"
        aria-label={t("skip")}
        onClick={onClose}
        className="absolute inset-0 cursor-default"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="family-invite-onboarding-title"
        tabIndex={-1}
        className="relative w-full max-w-[440px] rounded-t-[24px] bg-sand px-6 pt-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] outline-none sm:rounded-[24px]"
      >
        <div className="flex items-center justify-between">
          <h2
            id="family-invite-onboarding-title"
            className="font-sans text-[10.5px] font-semibold uppercase tracking-[0.24em] text-deeptide"
          >
            {t("eyebrow")}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("skip")}
            className="-mr-2 flex h-9 w-9 items-center justify-center rounded-full text-driftwood-soft"
          >
            <X className="h-5 w-5" aria-hidden />
          </button>
        </div>

        <div className="relative mt-4 min-h-[188px]">
          <OnboardingCard step={step}>
            <StepCard Icon={current.Icon} line={line} index={step} total={STEPS.length} />
          </OnboardingCard>
        </div>

        <ProgressDots count={STEPS.length} active={step} />

        <div className="mt-5 flex items-center gap-3">
          {step > 0 ? (
            <button
              type="button"
              onClick={() => setStep((s) => s - 1)}
              className="rounded-pill px-4 py-3.5 font-sans text-[14px] font-medium text-deeptide"
            >
              {t("back")}
            </button>
          ) : (
            <button
              type="button"
              onClick={onClose}
              className="rounded-pill px-4 py-3.5 font-sans text-[14px] font-medium text-driftwood-soft"
            >
              {t("skip")}
            </button>
          )}
          {last ? (
            <button
              type="button"
              onClick={onClose}
              className="flex-1 rounded-pill bg-coral py-3.5 font-sans text-[15px] font-medium text-foam transition-colors hover:bg-coral-deep"
            >
              {t("seeInvitation")}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setStep((s) => s + 1)}
              className="flex-1 rounded-pill bg-deeptide py-3.5 font-sans text-[15px] font-medium text-foam transition-colors hover:bg-deeptide-deep"
            >
              {t("next")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
