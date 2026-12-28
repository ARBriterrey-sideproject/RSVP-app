"use client";

/**
 * React side of `familyVisit.ts`: the remembered code as external state, and
 * the view derived from it.
 *
 * `useSyncExternalStore` (rather than a `useEffect` + `useState`) so the first
 * client render already knows the code — no frame of "Reply now" before the
 * card swaps in — while the server snapshot stays null so hydration agrees.
 */

import { useEffect, useState, useSyncExternalStore } from "react";
import { doc, getDoc } from "firebase/firestore";
import { getFirebase } from "@/lib/firebase/client";
import {
  FAMILY_CODE_EVENT,
  LOOKUP_TIMEOUT_MS,
  familyView,
  lookupSettled,
  probeInvite,
  readFamilyCode,
  settleFamilyCode,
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

/**
 * True once `loaded` has stayed false for `LOOKUP_TIMEOUT_MS`. Starts no timer
 * for a lookup that has already settled.
 */
function useLookupTimeout(loaded: boolean): boolean {
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    if (loaded) return;
    const id = window.setTimeout(() => setTimedOut(true), LOOKUP_TIMEOUT_MS);
    return () => window.clearTimeout(id);
  }, [loaded]);
  return timedOut;
}

/**
 * The lookup as a screen should read it: settled by an answer, by a failure, or
 * by running out of patience — never "pending" forever.
 */
export function useLookupSettled(guest: {
  loaded: boolean;
  failed?: boolean;
}): boolean {
  const timedOut = useLookupTimeout(guest.loaded);
  return lookupSettled({
    loaded: guest.loaded,
    failed: guest.failed === true,
    timedOut,
  });
}

/** Pass the facts `useGuestRsvp` already gives each screen. */
export function useFamilyVisit(guest: {
  loaded: boolean;
  hasReply: boolean;
  failed?: boolean;
}) {
  const code = useFamilyCode();
  const settled = useLookupSettled(guest);
  return familyView({ code, loaded: settled, hasReply: guest.hasReply });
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
      const probe = await probeInvite(async () => {
        const { db } = getFirebase();
        return (await getDoc(doc(db, "invites", code))).exists();
      });
      if (live) settleFamilyCode(code, probe);
    })();
    return () => {
      live = false;
    };
  }, [code]);
}
