"use client";

/**
 * The first-press onboarding for the Upload button: four single-line cards on
 * how the gallery works, then the terms card. Shown only until the guest has
 * accepted the terms — the same `terms:v1` tick (and `termsAcceptances/{uid}`
 * record) the old toggle wrote, so a guest who ticked it before never sees
 * this, and one who accepts here never sees it again on this device.
 *
 * Confirming hands control straight back to the caller *inside the click*, so
 * the caller can open the file picker synchronously: iOS Safari only opens a
 * picker from a live user gesture, and awaiting the callable first would lose
 * it. The server record follows on its own (see useTermsGate.accept).
 */

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Camera, Heart, Images, Trophy, X } from "lucide-react";
import { tierCode, type Tier } from "@/content/wedding";
import { CARD_SHADOW } from "@/components/levels";

const STEPS = [
  { key: "share", Icon: Camera },
  { key: "view", Icon: Images },
  { key: "heart", Icon: Heart },
  { key: "likes", Icon: Trophy },
] as const;

export function UploadOnboarding({
  tier,
  ready,
  onClose,
  onAccept,
}: {
  tier: Tier;
  /** The guest's session exists, so acceptance has a uid to be recorded against. */
  ready: boolean;
  onClose: () => void;
  /** Called synchronously from the confirm button's click. */
  onAccept: () => void;
}) {
  const t = useTranslations("photos.onboarding");
  const reduce = useReducedMotion();
  const [step, setStep] = useState(0);
  const [agreed, setAgreed] = useState(false);
  const last = step === STEPS.length;
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    panelRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-tideline/45 sm:items-center">
      <button
        type="button"
        aria-label={t("close")}
        onClick={onClose}
        className="absolute inset-0 cursor-default"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="upload-onboarding-title"
        tabIndex={-1}
        className="relative w-full max-w-[440px] rounded-t-[24px] bg-sand px-6 pt-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] outline-none sm:rounded-[24px]"
      >
        <div className="flex items-center justify-between">
          <h2
            id="upload-onboarding-title"
            className="font-sans text-[10.5px] font-semibold uppercase tracking-[0.24em] text-deeptide"
          >
            {t("eyebrow")}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("close")}
            className="-mr-2 flex h-9 w-9 items-center justify-center rounded-full text-driftwood-soft"
          >
            <X className="h-5 w-5" aria-hidden />
          </button>
        </div>

        <div className="relative mt-4 min-h-[188px]">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={step}
              initial={reduce ? { opacity: 0 } : { opacity: 0, x: 24 }}
              animate={{ opacity: 1, x: 0 }}
              exit={reduce ? { opacity: 0 } : { opacity: 0, x: -24 }}
              transition={{ duration: 0.22, ease: "easeOut" }}
              data-testid="onboarding-card"
              className={`rounded-card bg-card px-5 py-6 ${CARD_SHADOW}`}
            >
              {last ? (
                <TermsCard tier={tier} agreed={agreed} onAgreed={setAgreed} />
              ) : (
                <StepCard
                  Icon={STEPS[step].Icon}
                  line={t(`steps.${STEPS[step].key}`)}
                  index={step}
                />
              )}
            </motion.div>
          </AnimatePresence>
        </div>

        <div className="mt-5 flex justify-center gap-1.5" aria-hidden>
          {[...STEPS, null].map((_, index) => (
            <span
              key={index}
              className={`h-1.5 rounded-full transition-all ${
                index === step ? "w-5 bg-deeptide" : "w-1.5 bg-hairline"
              }`}
            />
          ))}
        </div>

        <div className="mt-5 flex items-center gap-3">
          {step > 0 ? (
            <button
              type="button"
              onClick={() => setStep((s) => s - 1)}
              className="rounded-pill px-4 py-3.5 font-sans text-[14px] font-medium text-deeptide"
            >
              {t("back")}
            </button>
          ) : null}
          {last ? (
            <button
              type="button"
              disabled={!agreed || !ready}
              onClick={onAccept}
              className="flex-1 rounded-pill bg-coral py-3.5 font-sans text-[15px] font-medium text-foam transition-colors hover:bg-coral-deep disabled:opacity-50"
            >
              {t("confirm")}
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

function StepCard({
  Icon,
  line,
  index,
}: {
  Icon: typeof Camera;
  line: string;
  index: number;
}) {
  return (
    <div className="flex flex-col items-center text-center">
      <span className="flex h-14 w-14 items-center justify-center rounded-full bg-deeptide/10 text-deeptide">
        <Icon className="h-6 w-6" aria-hidden />
      </span>
      <span className="mt-2 font-sans text-[11px] font-medium tabular-nums text-driftwood-faint">
        {index + 1} / {STEPS.length}
      </span>
      <p className="mt-3 font-serif text-[22px] leading-snug text-deeptide">{line}</p>
    </div>
  );
}

function TermsCard({
  tier,
  agreed,
  onAgreed,
}: {
  tier: Tier;
  agreed: boolean;
  onAgreed: (value: boolean) => void;
}) {
  const t = useTranslations("photos.onboarding");
  return (
    <div>
      <p className="font-serif text-[22px] leading-snug text-deeptide">{t("termsTitle")}</p>
      <p className="mt-2 font-sans text-[13px] leading-snug text-driftwood-soft">
        {t("termsBody")}
      </p>
      <label className="mt-4 flex items-start gap-3 font-sans text-[14px] leading-snug text-driftwood">
        <input
          type="checkbox"
          checked={agreed}
          onChange={(event) => onAgreed(event.target.checked)}
          className="mt-0.5 h-5 w-5 flex-none accent-deeptide"
        />
        <span>
          {t("termsAgree")}{" "}
          <Link
            href={`/terms?tier=${tierCode(tier)}`}
            className="font-medium text-deeptide underline underline-offset-2"
          >
            {t("termsLink")}
          </Link>
        </span>
      </label>
    </div>
  );
}
