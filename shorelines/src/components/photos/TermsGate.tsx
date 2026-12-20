"use client";

/**
 * The event-terms toggle above the photo picker (ported from the retired
 * per-event PhotoUploadScreen when the single gallery replaced it).
 *
 * This is a UI gate only: storage.rules deliberately do NOT check
 * `termsAcceptances` (see the note in firestore.rules), so a hand-built upload
 * would still succeed. The server doc is the record that the guest ticked, not
 * an access control. The local copy is read through useSyncExternalStore so the
 * server render (unticked) and the first client render agree, then it flips
 * once hydrated.
 */

import Link from "next/link";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslations } from "next-intl";
import { acceptEventTerms, hasAcceptedEventTerms } from "@/lib/firebase/terms";
import { termsStorageKey } from "@/lib/terms";
import { tierCode, type Tier } from "@/content/wedding";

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
  saving: boolean;
  failed: boolean;
  accept: () => Promise<void>;
};

export function useTermsGate(uid: string | null): TermsGate {
  const localAccepted = useSyncExternalStore(subscribeTermsLocal, readTermsLocal, () => false);
  const [serverAccepted, setServerAccepted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  // One backfill attempt per uid per mount. The local tick can outlive the
  // server record (a new anonymous uid with localStorage intact), which would
  // leave the guest unlocked with no `termsAcceptances/{uid}` behind it.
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

  async function accept() {
    setSaving(true);
    setFailed(false);
    try {
      await acceptEventTerms();
      setServerAccepted(true);
      writeTermsLocal();
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return { accepted: localAccepted || serverAccepted, saving, failed, accept };
}

export function TermsToggle({
  gate,
  uid,
  tier,
}: {
  gate: TermsGate;
  uid: string | null;
  tier: Tier;
}) {
  const t = useTranslations("photos");
  return (
    <div className="mb-4">
      <label className="flex items-start gap-3 font-sans text-[13px] leading-snug text-driftwood">
        <input
          type="checkbox"
          role="switch"
          checked={gate.accepted}
          // Acceptance is a record, not a preference: once ticked the switch
          // stays on.
          disabled={!uid || gate.saving || gate.accepted}
          onChange={(event) => {
            if (event.target.checked) void gate.accept();
          }}
          className="mt-0.5 h-4 w-4 flex-none accent-deeptide"
        />
        <span>
          {gate.saving ? t("termsSaving") : t("termsLabel")}{" "}
          <Link
            href={`/terms?tier=${tierCode(tier)}`}
            className="font-medium text-deeptide underline underline-offset-2"
          >
            {t("termsLink")}
          </Link>
        </span>
      </label>
      {gate.failed ? (
        <p role="alert" className="mt-2 font-sans text-[13px] text-coral-ink">
          {t("termsFailed")}
        </p>
      ) : null}
    </div>
  );
}
