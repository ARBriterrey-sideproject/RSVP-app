"use client";

/**
 * Guest-facing photo upload — reached from the "photos" tab, not the Today
 * screen, since it's a destination in its own right (CLAUDE.md's nav
 * decision reversing the old "no dead-end tabs" rule for exactly this
 * reason). Upload-only this round: storage.rules denies guests read/list on
 * `photos/`, so there is nothing to browse back — see the "N shared" count
 * below, which is local session state, not a Firestore read, same as
 * MemoriesComposer's `sent` list.
 *
 * Which events a guest may upload to is re-derived from their own `rsvps/{uid}`
 * document (tier, perEventAttendance) exactly the way TodayScreen does it —
 * never trusted from the URL or a prop default.
 */

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslations } from "next-intl";
import { onAuthStateChanged, signInAnonymously } from "firebase/auth";
import { doc, getDoc } from "firebase/firestore";
import { BOTTOM_TAB_BAR_HEIGHT } from "@/components/nav/BottomTabBar";
import { AppShell } from "@/components/layout/AppShell";
import { getFirebase } from "@/lib/firebase/client";
import { uploadPhoto } from "@/lib/firebase/photos";
import { acceptEventTerms, hasAcceptedEventTerms } from "@/lib/firebase/terms";
import { termsStorageKey } from "@/lib/terms";
import { eventsForTier, isTier, tierCode, type Tier } from "@/content/wedding";
import { eventCopy } from "@/i18n/weddingCopy";
import type { WeddingConfig, WeddingEvent } from "@/content/schema";

let signInStarted = false;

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

type UploadState = { fraction: number } | "done" | "error" | null;

// `config` is the live one, so an event hidden from the dashboard isn't
// offered as an album here either.
export function PhotoUploadScreen({
  tier,
  config,
}: {
  tier: Tier;
  config: WeddingConfig;
}) {
  const t = useTranslations("photos");
  const tWedding = useTranslations("wedding");

  const [uid, setUid] = useState<string | null>(null);
  const [storedTier, setStoredTier] = useState<Tier | null>(null);
  const [perEventAttendance, setPerEventAttendance] = useState<Record<
    string,
    boolean
  > | null>(null);

  const effectiveTier = storedTier ?? tier;

  useEffect(() => {
    const { auth } = getFirebase();
    if (!auth.currentUser && !signInStarted) {
      signInStarted = true;
      void signInAnonymously(auth);
    }
    return onAuthStateChanged(auth, async (user) => {
      setUid(user?.uid ?? null);
      if (!user) return;
      const { db } = getFirebase();
      const snap = await getDoc(doc(db, "rsvps", user.uid));
      if (!snap.exists()) return;
      const stored = snap.data();
      if (isTier(stored.tier)) setStoredTier(stored.tier);
      if (stored.perEventAttendance && typeof stored.perEventAttendance === "object") {
        setPerEventAttendance(stored.perEventAttendance as Record<string, boolean>);
      }
    });
  }, []);

  const eligible = useMemo(
    () => eventsForTier(effectiveTier, config),
    [effectiveTier, config]
  );
  const attending = useMemo(
    () =>
      perEventAttendance
        ? eligible.filter((event) => perEventAttendance[event.id] === true)
        : eligible,
    [eligible, perEventAttendance]
  );

  const [selected, setSelected] = useState<WeddingEvent | null>(null);
  const active = selected ?? attending[0] ?? null;

  const [upload, setUpload] = useState<UploadState>(null);
  const [sharedCount, setSharedCount] = useState(0);

  // Terms gate. This is a UI gate only: storage.rules deliberately do NOT
  // check `termsAcceptances` (see the note in firestore.rules), so a
  // hand-built upload would still succeed. The server doc is the record that
  // the guest ticked, not an access control. The local copy is read through
  // useSyncExternalStore so the server render (unticked) and the first client
  // render agree, then it flips once hydrated.
  const localAccepted = useSyncExternalStore(
    subscribeTermsLocal,
    readTermsLocal,
    () => false
  );
  const [serverAccepted, setServerAccepted] = useState(false);
  const [termsSaving, setTermsSaving] = useState(false);
  const [termsError, setTermsError] = useState(false);
  const termsAccepted = localAccepted || serverAccepted;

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

  async function acceptTerms() {
    setTermsSaving(true);
    setTermsError(false);
    try {
      await acceptEventTerms();
      setServerAccepted(true);
      writeTermsLocal();
    } catch {
      setTermsError(true);
    } finally {
      setTermsSaving(false);
    }
  }

  async function handleFiles(fileList: FileList | null) {
    if (!fileList || !uid || !active || !termsAccepted) return;
    const files = Array.from(fileList);
    if (files.length === 0) return;
    setUpload({ fraction: 0 });
    let succeeded = 0;
    let failed = false;
    for (const file of files) {
      try {
        await uploadPhoto(active.id, uid, file, (fraction) =>
          setUpload({ fraction })
        );
        succeeded += 1;
      } catch {
        failed = true;
      }
    }
    setSharedCount((count) => count + succeeded);
    setUpload(failed ? "error" : "done");
  }

  return (
    <AppShell tab="photos" tier={effectiveTier}>
      <header className="flex-none px-6 pt-8 pb-3">
        <h1 className="font-serif text-2xl text-deeptide">{t("title")}</h1>
        <p className="mt-1 font-sans text-[13px] leading-snug text-driftwood-soft">
          {t("intro")}
        </p>
      </header>

      <div
        className="flex-1 overflow-y-auto px-6"
        style={{ paddingBottom: BOTTOM_TAB_BAR_HEIGHT + 24 }}
      >
        {attending.length === 0 ? (
          <p className="pt-8 text-center font-sans text-sm text-driftwood-faint">
            {t("noEvents")}
          </p>
        ) : (
          <>
            <div className="flex flex-wrap gap-2">
              {attending.map((event) => (
                <button
                  key={event.id}
                  type="button"
                  onClick={() => {
                    setSelected(event);
                    setUpload(null);
                  }}
                  className={`rounded-pill px-3.5 py-2 font-sans text-[13px] font-medium transition-colors ${
                    active?.id === event.id
                      ? "bg-deeptide text-foam"
                      : "border border-deeptide/30 text-deeptide"
                  }`}
                >
                  {eventCopy(tWedding, event).name}
                </button>
              ))}
            </div>

            {active ? (
              <div className="mt-6 rounded-card border border-driftwood/[0.08] bg-foam px-5 py-5">
                <p className="font-sans text-[13.5px] font-medium leading-snug text-driftwood">
                  {t("uploadFor", { event: eventCopy(tWedding, active).name })}
                </p>

                <div className="mt-4">
                  <label className="flex items-start gap-3 font-sans text-[13px] leading-snug text-driftwood">
                    <input
                      type="checkbox"
                      role="switch"
                      checked={termsAccepted}
                      // Acceptance is a record, not a preference: once ticked
                      // the switch stays on.
                      disabled={!uid || termsSaving || termsAccepted}
                      onChange={(event) => {
                        if (event.target.checked) void acceptTerms();
                      }}
                      className="mt-0.5 h-4 w-4 flex-none accent-deeptide"
                    />
                    <span>
                      {termsSaving ? t("termsSaving") : t("termsLabel")}{" "}
                      <Link
                        href={`/terms?tier=${tierCode(effectiveTier)}`}
                        className="font-medium text-deeptide underline underline-offset-2"
                      >
                        {t("termsLink")}
                      </Link>
                    </span>
                  </label>
                  {termsError ? (
                    <p role="alert" className="mt-2 font-sans text-[13px] text-coral-ink">
                      {t("termsFailed")}
                    </p>
                  ) : null}
                </div>

                <label
                  aria-disabled={!termsAccepted}
                  className={`mt-4 flex flex-col items-center justify-center rounded-card border border-dashed border-hairline-dashed px-4 py-8 text-center ${
                    termsAccepted ? "cursor-pointer" : "cursor-not-allowed opacity-50"
                  }`}
                >
                  <span className="font-sans text-[13px] font-medium text-deeptide">
                    {t("choosePhoto")}
                  </span>
                  <input
                    type="file"
                    accept="image/*"
                    multiple
                    disabled={!termsAccepted}
                    className="hidden"
                    onChange={(event) => void handleFiles(event.target.files)}
                  />
                </label>
                {!termsAccepted ? (
                  <p className="mt-2 text-center font-sans text-[12.5px] text-driftwood-faint">
                    {t("termsNeeded")}
                  </p>
                ) : null}

                {upload && typeof upload === "object" ? (
                  <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-driftwood/10">
                    <div
                      className="h-full rounded-full bg-deeptide transition-[width]"
                      style={{ width: `${Math.round(upload.fraction * 100)}%` }}
                    />
                  </div>
                ) : null}
                {upload === "done" ? (
                  <p className="mt-3 font-sans text-[13px] text-palm">{t("sent")}</p>
                ) : null}
                {upload === "error" ? (
                  <p className="mt-3 font-sans text-[13px] text-coral-ink">
                    {t("sendFailed")}
                  </p>
                ) : null}
              </div>
            ) : null}

            {sharedCount > 0 ? (
              <p className="mt-5 text-center font-sans text-[12.5px] text-driftwood-faint">
                {t("sharedCount", { count: sharedCount })}
              </p>
            ) : null}
          </>
        )}
      </div>
    </AppShell>
  );
}
