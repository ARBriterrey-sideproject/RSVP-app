"use client";

/**
 * The venue QR's landing — `/join`.
 *
 * Not an RSVP and not a form: the QR codes around the venue exist to get a
 * guest into the live features (chat, photos, polls, memories, song requests).
 * It used to ask for Google or a phone number first; since 29 Dec 2026 it asks
 * for nothing (owner's call — the sign-in was keeping guests out). The page
 * makes sure this browser has a session (an anonymous one if it has none),
 * checks the guest in as a walk-in for the polls of whatever is on now, and
 * moves on to `next`. A guest who signed in before keeps that session.
 *
 * Navigation is driven by the auth listener alone, so a guest who arrives
 * already holding a session and one who needs a fresh anonymous session
 * converge on the same path.
 */

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { signInAnonymously } from "firebase/auth";
import { motion } from "motion/react";
import { AppShell } from "@/components/layout/AppShell";
import { Palm } from "@/components/motifs";
import { Eyebrow } from "@/components/rsvp/ui";
import { COUPLE, type Tier } from "@/content/wedding";
import { venueCheckIn } from "@/lib/firebase/polls";
import { getFirebase } from "@/lib/firebase/client";
import { watchGuestSession } from "@/lib/firebase/guestSession";

export function JoinScreen({ next, tier }: { next: string; tier: Tier }) {
  const t = useTranslations("join");
  const router = useRouter();
  const [failed, setFailed] = useState(false);
  const navigated = useRef(false);

  useEffect(() => {
    const { auth } = getFirebase();
    // If the silent sign-in hasn't landed in a while, the network is the
    // likely cause: offer a retry rather than a spinner forever.
    const slow = setTimeout(() => setFailed(true), 12_000);
    const unsubscribe = watchGuestSession(auth, (user) => {
      if (!user || navigated.current) return;
      navigated.current = true;
      clearTimeout(slow);
      // Polls bookkeeping must never keep a guest out of the party: go on
      // whether or not the check-in lands, and don't wait long for it.
      const go = () => router.replace(next);
      const timer = setTimeout(go, 2_000);
      venueCheckIn()
        .catch(() => {})
        .finally(() => {
          clearTimeout(timer);
          go();
        });
    });
    return () => {
      clearTimeout(slow);
      unsubscribe();
    };
  }, [next, router]);

  async function retry() {
    setFailed(false);
    try {
      await signInAnonymously(getFirebase().auth);
    } catch {
      setFailed(true);
    }
  }

  return (
    <AppShell tier={tier} language={false}>
      <div className="flex-1 overflow-y-auto px-6 pb-10 pt-16">
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5, ease: "easeOut" }}
          className="text-center"
        >
          <Palm className="mx-auto h-14 w-14" short />
          <Eyebrow className="mt-3">
            {COUPLE.partnerA} &amp; {COUPLE.partnerB}
          </Eyebrow>
          {failed ? (
            <div className="mt-6">
              <p className="font-sans text-sm text-coral-ink">{t("errors.network")}</p>
              <button
                type="button"
                onClick={() => void retry()}
                className="mt-4 rounded-pill bg-coral px-6 py-3 font-sans text-[15px] font-medium text-foam"
              >
                {t("continue")}
              </button>
            </div>
          ) : (
            <p className="mt-6 font-sans text-sm text-driftwood-faint">{t("checking")}</p>
          )}
        </motion.div>
      </div>
    </AppShell>
  );
}
