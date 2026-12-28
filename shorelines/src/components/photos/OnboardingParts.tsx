"use client";

/**
 * The pieces the single-line onboarding runs share: the sliding card, the
 * icon + "n / total" + one serif line that goes on it, and the progress dots.
 * Used by the upload onboarding (UploadOnboarding) and the face-search consent
 * (FindMe) so both read as the same kind of thing.
 */

import type { ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import type { LucideIcon } from "lucide-react";
import { CARD_SHADOW } from "@/components/levels";

/** One card of the run, sliding in from the right and out to the left. */
export function OnboardingCard({ step, children }: { step: number; children: ReactNode }) {
  const reduce = useReducedMotion();
  return (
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
        {children}
      </motion.div>
    </AnimatePresence>
  );
}

export function StepCard({
  Icon,
  line,
  index,
  total,
}: {
  Icon: LucideIcon;
  line: string;
  index: number;
  total: number;
}) {
  return (
    <div className="flex flex-col items-center text-center">
      <span className="flex h-14 w-14 items-center justify-center rounded-full bg-deeptide/10 text-deeptide">
        <Icon className="h-6 w-6" aria-hidden />
      </span>
      <span className="mt-2 font-sans text-[11px] font-medium tabular-nums text-driftwood-faint">
        {index + 1} / {total}
      </span>
      <p className="mt-3 font-serif text-[22px] leading-snug text-deeptide">{line}</p>
    </div>
  );
}

/** `count` dots, the one at `active` stretched. */
export function ProgressDots({ count, active }: { count: number; active: number }) {
  return (
    <div className="mt-5 flex justify-center gap-1.5" aria-hidden>
      {Array.from({ length: count }, (_, index) => (
        <span
          key={index}
          className={`h-1.5 rounded-full transition-all ${
            index === active ? "w-5 bg-deeptide" : "w-1.5 bg-hairline"
          }`}
        />
      ))}
    </div>
  );
}
