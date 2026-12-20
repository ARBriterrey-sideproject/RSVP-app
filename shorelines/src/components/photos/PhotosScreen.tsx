"use client";

/**
 * The Photos tab: share photos into the single wedding gallery, and — once the
 * couple open it — browse everyone's. Replaces the per-event upload screen
 * (docs/Single_Gallery_Plan.md): there is no event picker any more. The
 * server sorts a photo into an event only when its own capture time says so.
 *
 * Guests are signed in anonymously here if they have no session yet, so
 * nobody is asked for an OTP to share a photo. A guest who verified their
 * number on /rsvp keeps that uid, and "Mine" follows them across devices.
 *
 * Tier and attendance come from the guest's own `rsvps/{uid}` document when
 * there is one, never from the URL alone, exactly as the old screen did.
 */

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { onAuthStateChanged, signInAnonymously } from "firebase/auth";
import { doc, getDoc } from "firebase/firestore";
import { BOTTOM_TAB_BAR_HEIGHT } from "@/components/nav/BottomTabBar";
import { AppShell } from "@/components/layout/AppShell";
import { getFirebase } from "@/lib/firebase/client";
import {
  getGalleryCredit,
  subscribeGallery,
  type GalleryPhoto,
} from "@/lib/firebase/gallery";
import { CreditPrompt } from "./CreditPrompt";
import { logGalleryEventOnce } from "@/lib/firebase/galleryExtras";
import {
  eventsForTier,
  galleryDownloads,
  galleryKeepUntil,
  isTier,
  type Tier,
} from "@/content/wedding";
import type { WeddingConfig } from "@/content/schema";
import { FindMe } from "./FindMe";
import { GalleryView } from "./GalleryView";
import { useFavourites } from "./useFavourites";
import { useUploadQueue, type QueueItem } from "./useUploadQueue";
import { TermsToggle, useTermsGate } from "./TermsGate";

let signInStarted = false;

type View = "gallery" | "share" | "find";

export function PhotosScreen({
  tier,
  config,
  uploadsOpen,
  galleryOpen,
  faceSearchOpen = false,
  initialView,
  live,
  fromQr = false,
}: {
  tier: Tier;
  config: WeddingConfig;
  uploadsOpen: boolean;
  galleryOpen: boolean;
  /** "Find my photos with a selfie" — only ever while the gallery is open. */
  faceSearchOpen?: boolean;
  initialView: View;
  /**
   * Whether the wedding window is open. This screen outlives it, so the tab
   * bar can't assume it — Chat must drop out after the weekend.
   */
  live: boolean;
  /** Arrived from the printed table-card QR (`/photos?src=qr`). */
  fromQr?: boolean;
}) {
  const t = useTranslations("photos");

  const [uid, setUid] = useState<string | null>(null);
  const [storedTier, setStoredTier] = useState<Tier | null>(null);
  const effectiveTier = storedTier ?? tier;
  // "by …" under their photos: undefined while loading.
  const [credit, setCredit] = useState<string | null | undefined>(undefined);
  const [rsvpName, setRsvpName] = useState<string | null>(null);

  useEffect(() => {
    const { auth } = getFirebase();
    if (!auth.currentUser && !signInStarted) {
      signInStarted = true;
      void signInAnonymously(auth);
    }
    return onAuthStateChanged(auth, async (user) => {
      setUid(user?.uid ?? null);
      setCredit(undefined);
      if (!user) return;
      const [snap, name] = await Promise.all([
        getDoc(doc(getFirebase().db, "rsvps", user.uid)).catch(() => null),
        getGalleryCredit(user.uid).catch(() => null),
      ]);
      setCredit(name);
      const stored = snap?.exists() ? snap.data() : null;
      if (stored && isTier(stored.tier)) setStoredTier(stored.tier);
      const first = Array.isArray(stored?.party) ? stored.party[0]?.name : null;
      setRsvpName(typeof first === "string" && first.trim() ? first.trim() : null);
    });
  }, []);

  const views: View[] = [
    ...(galleryOpen ? (["gallery"] as const) : []),
    ...(galleryOpen && faceSearchOpen ? (["find"] as const) : []),
    ...(uploadsOpen ? (["share"] as const) : []),
  ];
  const [view, setView] = useState<View>(
    !galleryOpen ? "share" : !uploadsOpen ? "gallery" : initialView
  );

  const queue = useUploadQueue(uploadsOpen ? uid : null);

  const [mine, setMine] = useState<GalleryPhoto[] | null>(null);
  useEffect(() => {
    if (!uid) return;
    return subscribeGallery({ kind: "mine", uid }, setMine, () => setMine([]));
  }, [uid]);

  const [everyone, setEveryone] = useState<GalleryPhoto[] | null>(null);
  const [galleryError, setGalleryError] = useState(false);
  useEffect(() => {
    if (!uid || !galleryOpen || view !== "gallery") return;
    return subscribeGallery({ kind: "guest" }, setEveryone, () => setGalleryError(true));
  }, [uid, galleryOpen, view]);

  const favourites = useFavourites(uid);
  const terms = useTermsGate(uid);
  const downloads = useMemo(() => galleryDownloads(config), [config]);

  // Activity counts (docs/face-search/Gallery_Extras.md): once per tab
  // session, and only once a uid exists — anonymous sign-in may still be
  // under way on first render.
  useEffect(() => {
    if (!uid || !fromQr) return;
    logGalleryEventOnce("qr_open", "qr_open", { meta: { src: "qr" } });
  }, [uid, fromQr]);
  useEffect(() => {
    if (!uid || !galleryOpen || view !== "gallery") return;
    logGalleryEventOnce("gallery_open", "gallery_open", fromQr ? { meta: { src: "qr" } } : {});
  }, [uid, galleryOpen, view, fromQr]);

  const locale = useLocale();
  const keepUntilLabel = useMemo(() => {
    const day = galleryKeepUntil(config);
    if (!day) return null;
    const date = new Date(`${day}T12:00:00+05:30`);
    return Number.isNaN(date.getTime())
      ? null
      : new Intl.DateTimeFormat(locale, {
          day: "numeric",
          month: "long",
          year: "numeric",
          timeZone: "Asia/Kolkata",
        }).format(date);
  }, [config, locale]);

  const tierEvents = useMemo(
    () => eventsForTier(effectiveTier, config),
    [effectiveTier, config]
  );

  return (
    <AppShell tab="photos" tier={effectiveTier} live={live} photosTab>
      <header className="flex-none px-6 pt-8 pb-3">
        <h1 className="font-serif text-2xl text-deeptide">{t("title")}</h1>
        <p className="mt-1 font-sans text-[13px] leading-snug text-driftwood-soft">
          {uploadsOpen ? t("intro") : t("introClosed")}
        </p>
        {galleryOpen && keepUntilLabel ? (
          <p className="mt-1 font-sans text-[12px] leading-snug text-driftwood-faint">
            {t("keepUntil", { date: keepUntilLabel })}
          </p>
        ) : null}

        {views.length > 1 ? (
          <div className="mt-4 inline-flex rounded-pill bg-shell p-1">
            {views.map((option) => (
              <button
                key={option}
                type="button"
                onClick={() => setView(option)}
                aria-pressed={view === option}
                className={`rounded-pill px-4 py-1.5 font-sans text-[13px] font-medium transition-colors ${
                  view === option ? "bg-deeptide text-foam" : "text-deeptide"
                }`}
              >
                {option === "gallery"
                  ? t("tabGallery")
                  : option === "find"
                    ? t("tabFind")
                    : t("tabShare")}
              </button>
            ))}
          </div>
        ) : null}
      </header>

      <div
        className="flex-1 overflow-y-auto px-6"
        style={{ paddingBottom: BOTTOM_TAB_BAR_HEIGHT + 24 }}
      >
        {view === "find" && galleryOpen && faceSearchOpen ? (
          <FindMe
            downloads={downloads}
            consentVersion={config.photos?.faceSearch?.consentVersion ?? "v1"}
            retainUntil={config.photos?.faceSearch?.retainUntil ?? ""}
            contact={config.photos?.faceSearch?.contact ?? ""}
          />
        ) : view === "gallery" && galleryOpen ? (
          <GalleryView
            photos={everyone}
            events={tierEvents}
            allEvents={config.events}
            uid={uid}
            error={galleryError}
            photographerUrl={config.photos?.photographerGalleryUrl}
            favourites={favourites}
            downloads={downloads}
          />
        ) : (
          <SharePanel
            uploadsOpen={uploadsOpen}
            galleryOpen={galleryOpen}
            queue={queue}
            mine={mine}
            termsToggle={<TermsToggle gate={terms} uid={uid} tier={effectiveTier} />}
            termsAccepted={terms.accepted}
            creditPrompt={
              uid && uploadsOpen ? (
                <CreditPrompt
                  key={uid}
                  uid={uid}
                  credit={credit}
                  suggested={rsvpName}
                  onSaved={setCredit}
                />
              ) : null
            }
          />
        )}
      </div>
    </AppShell>
  );
}

function SharePanel({
  uploadsOpen,
  galleryOpen,
  queue,
  mine,
  creditPrompt,
  termsToggle,
  termsAccepted,
}: {
  creditPrompt: ReactNode;
  termsToggle: ReactNode;
  termsAccepted: boolean;
  uploadsOpen: boolean;
  galleryOpen: boolean;
  queue: ReturnType<typeof useUploadQueue>;
  mine: GalleryPhoto[] | null;
}) {
  const t = useTranslations("photos");
  const { items, add, retryFailed, clearFinished, online, pending, counts } = queue;

  return (
    <>
      {creditPrompt}
      {uploadsOpen ? (
        <div className="rounded-card border border-driftwood/[0.08] bg-foam px-5 py-5">
          {termsToggle}
          <label
            aria-disabled={!termsAccepted}
            className={`flex flex-col items-center justify-center rounded-card border border-dashed border-hairline-dashed px-4 py-8 text-center ${
              termsAccepted ? "cursor-pointer" : "cursor-not-allowed opacity-50"
            }`}
          >
            <span className="font-sans text-[14px] font-medium text-deeptide">
              {t("share.choose")}
            </span>
            <span className="mt-1.5 font-sans text-[12px] leading-snug text-driftwood-faint">
              {t("share.hint")}
            </span>
            <input
              type="file"
              accept="image/*"
              multiple
              disabled={!termsAccepted}
              className="hidden"
              onChange={(event) => {
                if (!termsAccepted) return;
                if (event.target.files?.length) add(event.target.files);
                event.target.value = "";
              }}
            />
          </label>
          {!termsAccepted ? (
            <p className="mt-2 text-center font-sans text-[12.5px] text-driftwood-faint">
              {t("termsNeeded")}
            </p>
          ) : null}

          {!online ? (
            <p className="mt-3 font-sans text-[13px] leading-snug text-coral-ink">
              {t("share.offline")}
            </p>
          ) : null}

          {items.length > 0 ? (
            <>
              <div className="mt-4 flex items-baseline justify-between font-sans text-[13px]">
                <span className="font-medium text-driftwood">
                  {t("share.progress", { done: counts.done, total: counts.total })}
                </span>
                {counts.failed > 0 ? (
                  <button
                    type="button"
                    onClick={retryFailed}
                    className="font-medium text-coral-ink underline underline-offset-4"
                  >
                    {t("share.retryFailed")}
                  </button>
                ) : !pending ? (
                  <button
                    type="button"
                    onClick={clearFinished}
                    className="text-driftwood-soft underline underline-offset-4"
                  >
                    {t("share.clear")}
                  </button>
                ) : null}
              </div>
              {pending ? (
                <p className="mt-1 font-sans text-[12px] leading-snug text-driftwood-faint">
                  {t("share.keepOpen")}
                </p>
              ) : null}
              <ul className="mt-3 flex flex-col gap-2">
                {items.map((item) => (
                  <QueueRow key={item.key} item={item} />
                ))}
              </ul>
            </>
          ) : null}
        </div>
      ) : (
        <p className="rounded-card bg-card px-5 py-4 font-sans text-[13px] leading-snug text-driftwood-soft">
          {t("share.closed")}
        </p>
      )}

      {!galleryOpen ? (
        <p className="mt-4 text-center font-sans text-[12.5px] leading-snug text-driftwood-faint">
          {t("share.galleryLater")}
        </p>
      ) : null}

      {mine && mine.length > 0 ? (
        <section className="mt-7">
          <h2 className="font-serif text-xl text-deeptide">{t("mine.title")}</h2>
          <ul className="mt-3 grid grid-cols-3 gap-1.5">
            {[...mine]
              .sort(
                (a, b) =>
                  (b.uploadedAt?.getTime() ?? 0) - (a.uploadedAt?.getTime() ?? 0)
              )
              .map((photo) => (
                <MyPhoto key={photo.id} photo={photo} />
              ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

function QueueRow({ item }: { item: QueueItem }) {
  const t = useTranslations("photos.share");
  const label =
    item.refusal === "too-large"
      ? t("refusedLarge")
      : item.refusal === "not-an-image"
        ? t("refusedType")
        : t(`status.${item.status}`);
  const tone =
    item.status === "failed"
      ? "text-coral-ink"
      : item.status === "done"
        ? "text-palm"
        : "text-driftwood-soft";

  return (
    <li className="flex items-center gap-3">
      <span className="h-10 w-10 flex-none overflow-hidden rounded-[6px] bg-shell">
        {item.preview ? (
          // eslint-disable-next-line @next/next/no-img-element -- a local object URL
          <img src={item.preview} alt="" className="h-full w-full object-cover" />
        ) : null}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-sans text-[12.5px] text-driftwood">
          {item.file.name}
        </span>
        {item.status === "uploading" ? (
          <span className="mt-1 block h-1 overflow-hidden rounded-full bg-driftwood/10">
            <span
              className="block h-full rounded-full bg-deeptide transition-[width]"
              style={{ width: `${Math.round(item.fraction * 100)}%` }}
            />
          </span>
        ) : (
          <span className={`mt-0.5 block font-sans text-[11.5px] ${tone}`}>{label}</span>
        )}
      </span>
    </li>
  );
}

function MyPhoto({ photo }: { photo: GalleryPhoto }) {
  const t = useTranslations("photos.mine");
  const note =
    photo.status === "processing"
      ? t("preparing")
      : photo.status === "failed"
        ? t("noPreview")
        : photo.status === "rejected"
          ? t(`rejected.${photo.rejectedReason ?? "closed"}`)
          : photo.duplicateOf
            ? t("duplicate")
            : !photo.visible
              ? photo.reviewed
                ? t("notShown")
                : t("awaiting")
              : null;

  return (
    <li className="relative aspect-square overflow-hidden rounded-[6px] bg-shell">
      {photo.thumbUrl ? (
        // eslint-disable-next-line @next/next/no-img-element -- token URLs from Storage
        <img
          src={photo.thumbUrl}
          alt=""
          loading="lazy"
          className="h-full w-full object-cover"
        />
      ) : null}
      {note ? (
        <span className="absolute inset-x-0 bottom-0 bg-driftwood/70 px-1.5 py-1 text-center font-sans text-[10.5px] leading-tight text-foam">
          {note}
        </span>
      ) : null}
    </li>
  );
}
