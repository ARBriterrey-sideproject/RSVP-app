"use client";

/**
 * "Your photos" — face search, guest side (docs/Face_Search_Build.md, v3).
 *
 * Opt-in, after the lawyer's advice of 26 Dec 2026:
 *
 * 1. (gone)  — there used to be a phone check first. Since 29 Dec 2026 any
 *              session will do, anonymous included (owner's call): the
 *              opt-in is tied to this browser's session.
 * 2. notice  — the face-search notice, on its own and separate from the event
 *              terms (DPDP), with two choices: "Opt in" and "Delete my data".
 *              Neither needs an email.
 * 3. selfie  — opting in, then one selfie: the only face data kept, and only
 *              for an adult who opted in.
 * 4. mine    — the photos they've been matched in, filling in as the gallery
 *              is checked, with "Delete my data" always to hand.
 *
 * The server checks every step again; this component only decides what to
 * show. Results are one flat grid with no event headings: a guest is shown
 * photos they're in, even from a ceremony outside their invite, and a heading
 * would name that ceremony.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { type User } from "firebase/auth";
import { Baby, CalendarClock, Cloud, Fingerprint, ScanFace, Target, UserCheck } from "lucide-react";
import { tierCode, type Tier } from "@/content/wedding";
import { termsHref } from "@/lib/terms";
import { getFirebase } from "@/lib/firebase/client";
import {
  deleteMyFaceData,
  enrolFace,
  getMyFacePhotos,
  hidePhotoOfMe,
  optInToFaceSearch,
  prepareSelfie,
  refusalOf,
  type FaceSearchRefusal,
  type FoundPhoto,
  type MyFacePhotos,
} from "@/lib/firebase/faceSearch";
import { watchGuestSession } from "@/lib/firebase/guestSession";
import { Lightbox } from "./Lightbox";
import type { DownloadPolicy } from "./PhotoActions";

/** The notice, one short paragraph each, in the order a guest needs them. */
const NOTICE_ITEMS = [
  { key: "what", Icon: Fingerprint },
  { key: "why", Icon: Target },
  { key: "how", Icon: ScanFace },
  { key: "children", Icon: Baby },
  { key: "retain", Icon: CalendarClock },
  { key: "processor", Icon: Cloud },
  { key: "choice", Icon: UserCheck },
] as const;

type Phase = "loading" | "notice" | "selfie" | "mine" | "paused";

export function FindMe({
  tier,
  consentVersion,
  retainUntil,
  childrenContact,
  downloads,
}: {
  tier: Tier;
  /** The couple's download switches, so a match obeys them like the gallery does. */
  downloads: DownloadPolicy;
  consentVersion: string;
  /** ISO date; face data is deleted then. */
  retainUntil: string;
  /** How parents reach Andhan to have their children recognised. May be empty. */
  childrenContact: string;
}) {
  const t = useTranslations("photos.find");
  const locale = useLocale();

  const [phase, setPhase] = useState<Phase>("loading");
  const [mine, setMine] = useState<MyFacePhotos | null>(null);
  const [refusal, setRefusal] = useState<FaceSearchRefusal | "generic" | null>(null);
  const [busy, setBusy] = useState(false);
  const [deletedNote, setDeletedNote] = useState<"deleted" | "nothing" | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await getMyFacePhotos();
      setRefusal(null);
      setMine(result);
      setPhase(result.enrolled ? "mine" : "selfie");
    } catch (error) {
      const reason = refusalOf(error);
      if (reason === "consent_required" || reason === "paused") {
        setRefusal(null);
        setPhase(reason === "paused" ? "paused" : "notice");
      } else {
        setPhase("notice");
        setRefusal(reason ?? "generic");
      }
    }
  }, []);

  // undefined: not known yet. Each session (an anonymous one is made if there
  // is none) loads that guest's own answer.
  const [user, setUser] = useState<User | null | undefined>(undefined);
  useEffect(
    () =>
      watchGuestSession(getFirebase().auth, (next) => {
        setUser(next);
        if (next) {
          setPhase("loading");
          void load();
        }
      }),
    [load]
  );
  const verified = !!user;

  async function optIn() {
    setBusy(true);
    setRefusal(null);
    setDeletedNote(null);
    try {
      await optInToFaceSearch(consentVersion);
      setPhase("selfie");
    } catch (error) {
      setRefusal(refusalOf(error) ?? "generic");
    } finally {
      setBusy(false);
    }
  }

  async function enrol(file: File) {
    setBusy(true);
    setRefusal(null);
    try {
      await enrolFace(await prepareSelfie(file));
      await load();
    } catch (error) {
      const reason = refusalOf(error);
      if (reason === "consent_required") setPhase("notice");
      setRefusal(reason ?? "generic");
    } finally {
      setBusy(false);
    }
  }

  async function deleteData() {
    setBusy(true);
    setRefusal(null);
    try {
      const deleted = await deleteMyFaceData();
      setMine(null);
      setDeletedNote(deleted ? "deleted" : "nothing");
      setPhase((current) => (current === "paused" ? "paused" : "notice"));
    } catch {
      setRefusal("generic");
    } finally {
      setBusy(false);
    }
  }

  const retainLabel = useMemo(() => {
    const date = new Date(`${retainUntil}T12:00:00+05:30`);
    return Number.isNaN(date.getTime())
      ? retainUntil
      : new Intl.DateTimeFormat(locale, {
          day: "numeric",
          month: "long",
          year: "numeric",
          timeZone: "Asia/Kolkata",
        }).format(date);
  }, [retainUntil, locale]);

  if (user === undefined || (verified && phase === "loading")) {
    return <p className="pt-8 text-center font-sans text-sm text-driftwood-faint">{t("loading")}</p>;
  }
  if (!verified) {
    // The silent sign-in hasn't landed (offline): the same wait as loading.
    return <p className="pt-8 text-center font-sans text-sm text-driftwood-faint">{t("loading")}</p>;
  }

  return (
    <div className="pb-4">
      {deletedNote ? (
        <p role="status" className="mb-4 rounded-card bg-shallows/20 px-4 py-3 font-sans text-sm text-deeptide">
          {t(deletedNote === "deleted" ? "deletedNote" : "nothingNote")}
        </p>
      ) : null}

      {phase === "notice" ? (
        <Notice
          tier={tier}
          retainUntil={retainLabel}
          childrenContact={childrenContact}
          busy={busy}
          onOptIn={optIn}
          onDelete={deleteData}
        />
      ) : phase === "selfie" ? (
        <SelfiePicker busy={busy} retainUntil={retainLabel} onPick={enrol} />
      ) : phase === "mine" && mine ? (
        <Mine
          result={mine}
          downloads={downloads}
          busy={busy}
          onRefresh={() => void load()}
          onRetake={() => setPhase("selfie")}
        />
      ) : phase === "paused" ? (
        <p className="rounded-card bg-card px-5 py-4 font-sans text-[13.5px] leading-snug text-driftwood-soft">
          {t("errors.paused")}
        </p>
      ) : null}

      {refusal ? (
        <p role="alert" className="mt-4 rounded-card bg-coral/15 px-4 py-3 font-sans text-sm text-coral-ink">
          {t(`errors.${refusal}`)}
        </p>
      ) : null}

      {phase !== "notice" ? <DeleteMyData busy={busy} onDelete={deleteData} /> : null}
    </div>
  );
}

/**
 * The face-search notice: standalone, itemised, plain words, and both
 * choices on it. Opting in needs the "18 or over" tick; deleting never does.
 */
function Notice({
  tier,
  retainUntil,
  childrenContact,
  busy,
  onOptIn,
  onDelete,
}: {
  tier: Tier;
  /** Already formatted for the guest's language. */
  retainUntil: string;
  childrenContact: string;
  busy: boolean;
  onOptIn: () => void;
  onDelete: () => void;
}) {
  const t = useTranslations("photos.find");
  const [adult, setAdult] = useState(false);
  const [confirming, setConfirming] = useState(false);

  return (
    <section
      aria-labelledby="face-notice-title"
      className="rounded-card border border-driftwood/[0.08] bg-foam px-5 py-5"
    >
      <h2 id="face-notice-title" className="font-serif text-xl text-deeptide">
        {t("notice.title")}
      </h2>
      <p className="mt-1 font-sans text-[12.5px] leading-snug text-driftwood-soft">{t("notice.intro")}</p>

      <ul className="mt-4 space-y-3.5">
        {NOTICE_ITEMS.map(({ key, Icon }) => (
          <li key={key} className="flex gap-3">
            <Icon aria-hidden className="mt-0.5 h-[18px] w-[18px] flex-none text-deeptide/70" />
            <div className="font-sans text-[13.5px] leading-snug">
              <p className="font-medium text-deeptide">{t(`notice.${key}.title`)}</p>
              <p className="mt-0.5 text-driftwood">{t(`notice.${key}.body`, { retainUntil })}</p>
              {key === "children" ? <ChildrenContact contact={childrenContact} /> : null}
            </div>
          </li>
        ))}
      </ul>

      <label className="mt-5 flex items-center gap-3 font-sans text-[14px] leading-snug text-driftwood">
        <input
          type="checkbox"
          checked={adult}
          onChange={(event) => setAdult(event.target.checked)}
          className="h-5 w-5 flex-none accent-deeptide"
        />
        <span>{t("notice.adult")}</span>
      </label>

      <div className="mt-4 flex flex-col gap-2.5">
        <button
          type="button"
          disabled={!adult || busy}
          onClick={onOptIn}
          className="w-full rounded-pill bg-coral py-3.5 font-sans text-[15px] font-medium text-foam transition-colors hover:bg-coral-deep disabled:opacity-50"
        >
          {t("notice.optIn")}
        </button>
        {confirming ? (
          <DeleteConfirm busy={busy} onYes={onDelete} onNo={() => setConfirming(false)} />
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirming(true)}
            className="w-full rounded-pill border border-deeptide/30 py-3 font-sans text-[14px] font-medium text-deeptide disabled:opacity-50"
          >
            {t("deleteData")}
          </button>
        )}
      </div>

      <Link
        href={termsHref(tierCode(tier))}
        target="_blank"
        rel="noopener"
        className="mt-4 block text-center font-sans text-[12px] text-driftwood-faint underline underline-offset-4"
      >
        {t("termsLink")}
      </Link>
    </section>
  );
}

/** Andhan's contact, as a link when the config gives one. */
function ChildrenContact({ contact }: { contact: string }) {
  const t = useTranslations("photos.find");
  const value = contact.trim();
  if (!value) return null;
  const href = /^https?:\/\//.test(value)
    ? value
    : value.includes("@")
      ? `mailto:${value}`
      : `tel:${value.replace(/[^\d+]/g, "")}`;
  return (
    <a
      href={href}
      className="mt-1 inline-block font-medium text-deeptide underline underline-offset-4"
      aria-label={t("notice.childrenContactLabel")}
    >
      {value}
    </a>
  );
}

function SelfiePicker({
  busy,
  retainUntil,
  onPick,
}: {
  busy: boolean;
  retainUntil: string;
  onPick: (file: File) => void;
}) {
  const t = useTranslations("photos.find");
  const input = useRef<HTMLInputElement>(null);
  return (
    <section className="rounded-card border border-driftwood/[0.08] bg-foam px-5 py-5">
      <h2 className="font-serif text-xl text-deeptide">{t("selfieTitle")}</h2>
      <p className="mt-1 font-sans text-[13px] leading-snug text-driftwood-soft">{t("selfieIntro")}</p>
      <ul className="mt-2 list-disc pl-5 font-sans text-[13px] leading-relaxed text-driftwood-soft">
        <li>{t("tipLight")}</li>
        <li>{t("tipAlone")}</li>
        <li>{t("tipGlasses")}</li>
      </ul>
      <button
        type="button"
        disabled={busy}
        onClick={() => input.current?.click()}
        className="mt-5 w-full rounded-pill bg-coral py-3.5 font-sans text-[15px] font-medium text-foam disabled:opacity-50"
      >
        {busy ? t("saving") : t("takeSelfie")}
      </button>
      <p className="mt-3 text-center font-sans text-[12px] leading-snug text-driftwood-faint">
        {t("selfieKept", { retainUntil })}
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

function Mine({
  result,
  downloads,
  busy,
  onRefresh,
  onRetake,
}: {
  result: MyFacePhotos;
  downloads: DownloadPolicy;
  busy: boolean;
  onRefresh: () => void;
  onRetake: () => void;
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
      {result.checking ? (
        <p role="status" className="mb-4 rounded-card bg-card px-5 py-4 font-sans text-[13px] leading-snug text-driftwood-soft">
          {t("checking")}
        </p>
      ) : null}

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

      <div className="mt-6 flex gap-3">
        <button
          type="button"
          disabled={busy}
          onClick={onRefresh}
          className="flex-1 rounded-pill border border-deeptide/30 py-3 font-sans text-[14px] font-medium text-deeptide disabled:opacity-50"
        >
          {t("refresh")}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onRetake}
          className="flex-1 rounded-pill border border-deeptide/30 py-3 font-sans text-[14px] font-medium text-deeptide disabled:opacity-50"
        >
          {t("retake")}
        </button>
      </div>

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

/** "Delete my data", under every screen after the notice. Asks once. */
function DeleteMyData({ busy, onDelete }: { busy: boolean; onDelete: () => void }) {
  const t = useTranslations("photos.find");
  const [confirming, setConfirming] = useState(false);
  return (
    <div className="mt-8 text-center">
      {confirming ? (
        <DeleteConfirm busy={busy} onYes={onDelete} onNo={() => setConfirming(false)} />
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={() => setConfirming(true)}
          className="font-sans text-[13px] text-driftwood-soft underline underline-offset-4 disabled:opacity-50"
        >
          {t("deleteData")}
        </button>
      )}
    </div>
  );
}

function DeleteConfirm({ busy, onYes, onNo }: { busy: boolean; onYes: () => void; onNo: () => void }) {
  const t = useTranslations("photos.find");
  return (
    <div className="rounded-card bg-coral/10 px-4 py-3 text-center font-sans text-[13px] leading-snug text-driftwood">
      <p>{t("deleteConfirm")}</p>
      <div className="mt-3 flex justify-center gap-4">
        <button
          type="button"
          disabled={busy}
          onClick={onYes}
          className="rounded-pill bg-coral px-4 py-1.5 font-medium text-foam disabled:opacity-50"
        >
          {t("deleteYes")}
        </button>
        <button type="button" onClick={onNo} className="underline underline-offset-4">
          {t("deleteNo")}
        </button>
      </div>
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
