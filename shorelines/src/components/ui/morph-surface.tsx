"use client";

import { useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import { cn } from "cn";

/**
 * A card that expands in place rather than navigating away.
 *
 * Hand-written rather than pulled from cult-ui: that registry's components
 * assume shadcn's base token set (`bg-background`, `text-muted-foreground`),
 * which this project's `@theme` deliberately does not define — see the
 * palette note in globals.css. (The registry was also returning 429 at the
 * time, so there was nothing to re-tokenise even had we wanted to.)
 */
export function MorphSurface({
  trigger,
  children,
  className,
  defaultOpen = false,
}: {
  trigger: ReactNode;
  children: ReactNode;
  className?: string;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <motion.div
      layout
      className={cn(
        "overflow-hidden rounded-card border border-driftwood/[0.08] bg-foam",
        className
      )}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full px-5 py-4.5 text-left font-sans"
      >
        {trigger}
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.22, ease: [0.4, 0, 0.2, 1] }}
          >
            <div className="px-5 pb-4.5 font-sans">{children}</div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
