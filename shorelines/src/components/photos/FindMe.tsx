"use client";

/**
 * "Find my photos with a selfie" — the guest half of docs/Face_Search_Build.md.
 *
 * Four screens, in order: phone (only for an anonymous session — the search
 * is tied to a verified number, like an RSVP), consent (the v1 text, once per
 * uid and version), the selfie, and the results. The server checks every one
 * of those again; this component only decides what to show.
 *
 * Results are one flat grid, newest first, with no event headings: a guest is
 * shown photos they're in, even from a ceremony outside their invite, and a
 * heading would name that ceremony.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { onAuthStateChanged, type User } from "firebase/auth";
import { getFirebase } from "@/lib/firebase/client";
import {
  findMyPhotos,
  hidePhotoOfMe,
  prepareSelfie,
  refusalOf,
  rememberConsent,
  rememberedConsent,
  setFaceSearchConsent,
  type FaceSearchRefusal,
  type FaceSearchResult,
  type FoundPhoto,
} from "@/lib/firebase/faceSearch";
import { StepPhone } from "@/components/rsvp/steps/StepPhone";
import { Lightbox } from "./Lightbox";
import type { DownloadPolicy } from "./PhotoActions";

type Stage = "phone" | "consent" | "selfie" | "searching" | "results";

export function FindMe({
  consentVersion,
  retainUntil,
  contact,
  downloads,
}: {
  /** The couple's download switches, so a match obeys them like the gallery does. */
  downloads: DownloadPolicy;
  consentVersion: string;
  /** ISO date; face data is deleted by then. */
  retainUntil: string;
  /** Who to write to for a data request; empty until the couple confirm one. */
  contact: string;
}) {
  const t = useTranslations("photos.find");
  const locale = useLocale();

  // undefined: not known yet.
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [consented, setConsented] = useState(false);
  useEffect(
    () =>
      onAuthStateChanged(getFirebase().auth, (next) => {
        setUser(next);
        // A new sign-in brings its own answer; this browser's note is only a hint.
        setConsented(!!next && !next.isAnonymous && rememberedConsent(next.uid, consentVersion));
      }),
    [consentVersion]
  );
  const verified = !!user && !user.isAnonymous;

  const [searching, setSearching] = useState(false);
  const [result, setResult] = useState<FaceSearchResult | null>(null);
  const [refusal, setRefusal] = useState<FaceSearchRefusal | "generic" | null>(null);
  const [busy, setBusy] = useState(false);

  const stage: Stage | null =
    user === undefined
      ? null
      : !verified
        ? "phone"
        : !consented
          ? "consent"
          : searching
            ? "searching"
            : result
              ? "results"
              : "selfie";

  async function agree() {
    if (!user) return;
    setBusy(true);
    setRefusal(null);
    try {
      await setFaceSearchConsent({ version: consentVersion });
      rememberConsent(user.uid, consentVersion);
      setConsented(true);
    } catch {
      setRefusal("generic");
    } finally {
      setBusy(false);
    }
  }

  async function withdraw() {
    if (!user) return;
    setBusy(true);
    try {
      await setFaceSearchConsent({ withdraw: true });
      rememberConsent(user.uid, null);
      setConsented(false);
      setResult(null);
    } catch {
      setRefusal("generic");
    } finally {
      setBusy(false);
    }
  }

  async function search(file: File) {
    setRefusal(null);
    setSearching(true);
    try {
      const image = await prepareSelfie(file);
      setResult(await findMyPhotos(image));
    } catch (error) {
      const reason = refusalOf(error);
      if (reason === "consent_required" && user) {
        rememberConsent(user.uid, null);
        setConsented(false);
      }
      setRefusal(reason ?? "generic");
    } finally {
      setSearching(false);
    }
  }

  const retainLabel = useMemo(() => {
    const date = new Date(`${retainUntil}T12:00:00+05:30`);
    return Number.isNaN(date.getTime())
      ? retainUntil
      : new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", year: "numeric" }).format(date);
  }, [retainUntil, locale]);

  if (stage === null) {
    return <p className="pt-8 text-center font-sans text-sm text-driftwood-faint">{t("loading")}</p>;
  }

  return (
    <div className="pb-4">
      {stage === "phone" ? (
        <StepPhone title={t("phoneTitle")} intro={t("phoneIntro")} showLanguageSwitcher={false} />
      ) : stage === "consent" ? (
        <section className="rounded-card border border-driftwood/[0.08] bg-foam px-5 py-5">
          <h2 className="font-serif text-xl text-deeptide">{t("consentTitle")}</h2>
          <p className="mt-2 font-sans text-[13.5px] leading-relaxed text-driftwood">
            {t("consentBody", { retainUntil: retainLabel, contact: contact || t("contactFallback") })}
          </p>
          <div className="mt-5 flex flex-col gap-2.5">
            <button
              type="button"
              onClick={agree}
              disabled={busy}
              className="w-full rounded-pill bg-coral py-3.5 font-sans text-[15px] font-medium text-foam disabled:opacity-60"
            >
              {t("agree")}
            </button>
          </div>
          <p className="mt-3 text-center font-sans text-[12px] leading-snug text-driftwood-faint">
            {t("declineNote")}
          </p>
        </section>
      ) : stage === "searching" ? (
        <p className="pt-10 text-center font-sans text-sm text-driftwood-soft" role="status">
          {t("searching")}
        </p>
      ) : stage === "selfie" ? (
        <SelfiePicker onPick={search} />
      ) : (
        <Results result={result!} downloads={downloads} onAgain={() => setResult(null)} />
      )}

      {refusal ? (
        <p role="alert" className="mt-4 rounded-card bg-coral/15 px-4 py-3 font-sans text-sm text-coral-ink">
          {t(`errors.${refusal}`)}
        </p>
      ) : null}

      {verified && consented && stage !== "searching" ? (
        <button
          type="button"
          onClick={withdraw}
          disabled={busy}
          className="mx-auto mt-8 block font-sans text-[12px] text-driftwood-faint underline underline-offset-4"
        >
          {t("withdraw")}
        </button>
      ) : null}
    </div>
  );
}

function SelfiePicker({ onPick }: { onPick: (file: File) => void }) {
  const t = useTranslations("photos.find");
  const input = useRef<HTMLInputElement>(null);
  return (
    <section className="rounded-card border border-driftwood/[0.08] bg-foam px-5 py-5">
      <h2 className="font-serif text-xl text-deeptide">{t("selfieTitle")}</h2>
      <ul className="mt-2 list-disc pl-5 font-sans text-[13px] leading-relaxed text-driftwood-soft">
        <li>{t("tipLight")}</li>
        <li>{t("tipAlone")}</li>
        <li>{t("tipGlasses")}</li>
      </ul>
      <button
        type="button"
        onClick={() => input.current?.click()}
        className="mt-5 w-full rounded-pill bg-coral py-3.5 font-sans text-[15px] font-medium text-foam"
      >
        {t("takeSelfie")}
      </button>
      <p className="mt-3 text-center font-sans text-[12px] leading-snug text-driftwood-faint">
        {t("notSaved")}
      </p>
      <input
        ref={input}
        type="file"
        accept="image/*"
        // The front camera where the phone offers it; a file picker elsewhere.
        capture="user"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) onPick(file);
        }}
      />
    </section>
  );
}

function Results({
  result,
  downloads,
  onAgain,
}: {
  result: FaceSearchResult;
  downloads: DownloadPolicy;
  onAgain: () => void;
}) {
  const t = useTranslations("photos.find");
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<{ list: "confident" | "possible"; index: number } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [hideError, setHideError] = useState(false);

  const byTime = (a: FoundPhoto, b: FoundPhoto) => (b.capturedAt ?? "").localeCompare(a.capturedAt ?? "");
  const confident = result.confident.filter((p) => !hidden.has(p.id)).sort(byTime);
  const possible = result.possible.filter((p) => !hidden.has(p.id)).sort(byTime);
  const openList = open ? (open.list === "confident" ? confident : possible) : [];

  async function hide(photoId: string) {
    setHideError(false);
    try {
      await hidePhotoOfMe(photoId);
      setHidden((prev) => new Set(prev).add(photoId));
      setConfirming(null);
      setOpen(null);
    } catch {
      setHideError(true);
    }
  }

  return (
    <div>
      {confident.length === 0 && possible.length === 0 ? (
        <p className="rounded-card bg-card px-5 py-4 font-sans text-[13.5px] leading-snug text-driftwood-soft">
          {t("none")}
        </p>
      ) : null}

      {confident.length > 0 ? (
        <section>
          <h2 className="font-serif text-xl text-deeptide">{t("foundTitle", { count: confident.length })}</h2>
          <Grid photos={confident} onOpen={(index) => setOpen({ list: "confident", index })} />
        </section>
      ) : null}

      {possible.length > 0 ? (
        <section className="mt-7">
          <h2 className="font-serif text-xl text-deeptide">{t("possibleTitle")}</h2>
          <p className="mt-1 font-sans text-[12.5px] leading-snug text-driftwood-soft">{t("possibleIntro")}</p>
          <Grid photos={possible} onOpen={(index) => setOpen({ list: "possible", index })} />
        </section>
      ) : null}

      {hidden.size > 0 ? (
        <p className="mt-5 font-sans text-[12.5px] leading-snug text-driftwood-soft">
          {t("hiddenNote", { count: hidden.size })}
        </p>
      ) : null}

      <button
        type="button"
        onClick={onAgain}
        className="mt-6 w-full rounded-pill border border-deeptide/30 py-3 font-sans text-[14px] font-medium text-deeptide"
      >
        {t("again")}
      </button>

      {open && openList.length > 0 ? (
        <Lightbox
          photos={openList}
          index={Math.min(open.index, openList.length - 1)}
          onIndex={(index) => {
            setConfirming(null);
            setOpen({ list: open.list, index });
          }}
          onClose={() => {
            setConfirming(null);
            setOpen(null);
          }}
          downloads={downloads}
          extra={(photo) =>
            confirming === photo.id ? (
              <div className="flex flex-col items-center gap-2 text-center font-sans text-[13px] text-foam">
                <span>{t("hideConfirm")}</span>
                <span className="flex gap-4">
                  <button
                    type="button"
                    onClick={() => hide(photo.id)}
                    className="rounded-pill bg-coral px-4 py-1.5 font-medium"
                  >
                    {t("hideYes")}
                  </button>
                  <button type="button" onClick={() => setConfirming(null)} className="underline underline-offset-4">
                    {t("hideNo")}
                  </button>
                </span>
                {hideError ? <span className="text-coral">{t("errors.generic")}</span> : null}
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirming(photo.id)}
                className="rounded-pill border border-foam/40 px-4 py-1.5 font-sans text-[13px] text-foam"
              >
                {t("hide")}
              </button>
            )
          }
        />
      ) : null}
    </div>
  );
}

function Grid({ photos, onOpen }: { photos: FoundPhoto[]; onOpen: (index: number) => void }) {
  return (
    <ul className="mt-3 grid grid-cols-3 gap-1.5">
      {photos.map((photo, index) => (
        <li key={photo.id} className="aspect-square overflow-hidden rounded-[6px] bg-shell">
          <button type="button" onClick={() => onOpen(index)} className="h-full w-full">
            {photo.thumbUrl ? (
              // eslint-disable-next-line @next/next/no-img-element -- token URLs from Storage
              <img src={photo.thumbUrl} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover" />
            ) : null}
          </button>
        </li>
      ))}
    </ul>
  );
}
