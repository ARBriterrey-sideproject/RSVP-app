"use client";

/**
 * The photo-terms acceptance behind the Upload button's first-press
 * onboarding (UploadOnboarding). Ported from the retired per-event
 * PhotoUploadScreen's toggle; the record and the `terms:v1` key are unchanged,
 * so a guest who ticked the old toggle is already through.
 *
 * This is a UI gate only: storage.rules deliberately do NOT check
 * `termsAcceptances` (see the note in firestore.rules), so a hand-built upload
 * would still succeed. The server doc is the record that the guest agreed, not
 * an access control. The local copy is read through useSyncExternalStore so the
 * server render (not accepted) and the first client render agree, then it flips
 * once hydrated.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { acceptEventTerms, hasAcceptedEventTerms } from "@/lib/firebase/terms";
import { termsStorageKey } from "@/lib/terms";

// localStorage copy of the terms tick (`terms:v1`), as an external store.
const termsLocalListeners = new Set<() => void>();
function subscribeTermsLocal(listener: () => void) {
  termsLocalListeners.add(listener);
  return () => void termsLocalListeners.delete(listener);
}
function readTermsLocal() {
  try {
    return localStorage.getItem(termsStorageKey()) === "1";
  } catch {
    return false; // storage blocked: the server doc still decides
  }
}
function writeTermsLocal() {
  try {
    localStorage.setItem(termsStorageKey(), "1");
  } catch {}
  termsLocalListeners.forEach((listener) => listener());
}

export type TermsGate = {
  accepted: boolean;
  /**
   * Records acceptance. Synchronous on purpose: the local tick lands at once so
   * the caller can open the file picker inside the same click, and the server
   * record follows. A failed write doesn't lock the guest out — the backfill
   * below retries it on the next visit, exactly as for a tick that outlived
   * its anonymous uid.
   */
  accept: () => void;
};

export function useTermsGate(uid: string | null): TermsGate {
  const localAccepted = useSyncExternalStore(subscribeTermsLocal, readTermsLocal, () => false);
  const [serverAccepted, setServerAccepted] = useState(false);

  // One backfill attempt per uid per mount. The local tick can outlive the
  // server record (a new anonymous uid with localStorage intact, or a write
  // that failed on venue Wi-Fi), which would leave the guest unlocked with no
  // `termsAcceptances/{uid}` behind it.
  const backfilledFor = useRef<string | null>(null);

  useEffect(() => {
    if (!uid) return;
    let cancelled = false;
    hasAcceptedEventTerms(uid)
      .then((accepted) => {
        if (cancelled) return;
        if (accepted) {
          setServerAccepted(true);
          writeTermsLocal();
          return;
        }
        if (readTermsLocal() && backfilledFor.current !== uid) {
          backfilledFor.current = uid;
          // Quiet: a failure must not lock the guest out (the local tick still
          // unlocks the picker); the next mount retries.
          acceptEventTerms().then(
            () => {
              if (!cancelled) setServerAccepted(true);
            },
            () => {}
          );
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [uid]);

  function accept() {
    writeTermsLocal();
    if (uid) backfilledFor.current = uid;
    acceptEventTerms().then(
      () => setServerAccepted(true),
      () => {
        // Allow the next mount's backfill to try again.
        backfilledFor.current = null;
      }
    );
  }

  return { accepted: localAccepted || serverAccepted, accept };
}
