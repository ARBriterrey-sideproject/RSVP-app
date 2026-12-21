"use client";

/**
 * React side of `familyVisit.ts`: the remembered code as external state, and
 * the view derived from it.
 *
 * `useSyncExternalStore` (rather than a `useEffect` + `useState`) so the first
 * client render already knows the code — no frame of "Reply now" before the
 * card swaps in — while the server snapshot stays null so hydration agrees.
 */

import { useEffect, useSyncExternalStore } from "react";
import { doc, getDoc } from "firebase/firestore";
import { getFirebase } from "@/lib/firebase/client";
import {
  FAMILY_CODE_EVENT,
  clearFamilyCode,
  familyView,
  readFamilyCode,
} from "@/lib/guest/familyVisit";

function subscribe(onChange: () => void): () => void {
  window.addEventListener(FAMILY_CODE_EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(FAMILY_CODE_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

export function useFamilyCode(): string | null {
  return useSyncExternalStore(subscribe, readFamilyCode, () => null);
}

/** Pass the two facts `useGuestRsvp` already gives each screen. */
export function useFamilyVisit(guest: { loaded: boolean; hasReply: boolean }) {
  const code = useFamilyCode();
  return familyView({ code, loaded: guest.loaded, hasReply: guest.hasReply });
}

/**
 * Drops a remembered code the server no longer knows — a deleted reply, or a
 * code that was never real. Only a *successful* read that finds nothing counts:
 * a thrown read is a venue with no signal, and forgetting the family on that
 * would hand the RSVP tab back to a relative the moment their Wi-Fi dropped.
 */
export function useValidateFamilyCode(code: string | null): void {
  useEffect(() => {
    if (!code) return;
    let live = true;
    (async () => {
      try {
        const { db } = getFirebase();
        const snap = await getDoc(doc(db, "invites", code));
        if (live && !snap.exists()) clearFamilyCode(code);
      } catch {
        // Offline or blocked: keep what we remember.
      }
    })();
    return () => {
      live = false;
    };
  }, [code]);
}
