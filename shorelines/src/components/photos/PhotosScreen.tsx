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

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useLocale, useTranslations } from "next-intl";
import { doc, getDoc } from "firebase/firestore";
import { Upload } from "lucide-react";
import { BOTTOM_TAB_BAR_HEIGHT } from "@/components/nav/BottomTabBar";
import { AppShell } from "@/components/layout/AppShell";
import { CARD_SHADOW, SectionHeading } from "@/components/levels";
import { getFirebase } from "@/lib/firebase/client";
import { detectIOS } from "@/lib/guest/platform";
import { watchGuestSession } from "@/lib/firebase/guestSession";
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
import { HeartButton } from "./PhotoActions";
import { useFavourites, type Favourites } from "./useFavourites";
import { useUploadQueue, type QueueItem } from "./useUploadQueue";
import { useTermsGate } from "./TermsGate";
import { UploadOnboarding } from "./UploadOnboarding";

/**
 * One scrolling page, in the order a guest meets it: Upload, then everyone's
 * photos to heart. The gallery's chips are Everyone's, Favourites, "Mine" —
 * the selfie face search — and "Uploaded by me", the photos they shared (with
 * their optional name above them) (GalleryView). Before the couple open the
 * gallery there are no chips, so their uploads sit in a section of their own.
 */

export function PhotosScreen({
  tier,
  config,
  uploadsOpen,
  galleryOpen,
  faceSearchOpen = false,
  live,
  fromQr = false,
}: {
  tier: Tier;
  config: WeddingConfig;
  uploadsOpen: boolean;
  galleryOpen: boolean;
  /** "Find my photos with a selfie" — only ever while the gallery is open. */
  faceSearchOpen?: boolean;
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
  // The name above their photos: undefined while loading.
  const [credit, setCredit] = useState<string | null | undefined>(undefined);
  const [rsvpName, setRsvpName] = useState<string | null>(null);

  useEffect(() => {
    const { auth } = getFirebase();
    return watchGuestSession(auth, async (user) => {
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

  const showFind = galleryOpen && faceSearchOpen;

  const queue = useUploadQueue(uploadsOpen ? uid : null);

  const [mine, setMine] = useState<GalleryPhoto[] | null>(null);
  useEffect(() => {
    if (!uid) return;
    return subscribeGallery({ kind: "mine", uid }, setMine, () => setMine([]));
  }, [uid]);

  const [everyone, setEveryone] = useState<GalleryPhoto[] | null>(null);
  const [galleryError, setGalleryError] = useState(false);
  useEffect(() => {
    if (!uid || !galleryOpen) return;
    return subscribeGallery({ kind: "guest" }, setEveryone, () => setGalleryError(true));
  }, [uid, galleryOpen]);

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
    if (!uid || !galleryOpen) return;
    logGalleryEventOnce("gallery_open", "gallery_open", fromQr ? { meta: { src: "qr" } } : {});
  }, [uid, galleryOpen, fromQr]);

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

  const hasMine = (mine?.length ?? 0) > 0 || queue.items.length > 0;

  const myUploads = hasMine ? (
    <div data-testid="my-photos">
      {uid && uploadsOpen ? (
        <div className="mb-3">
          <CreditPrompt
            key={uid}
            credit={credit}
            suggested={rsvpName}
            onSaved={setCredit}
          />
        </div>
      ) : null}
      <MyPhotos mine={mine ?? []} favourites={favourites} />
    </div>
  ) : null;

  return (
    <AppShell tab="photos" tier={effectiveTier} live={live} photosTab>
      <header className="flex-none px-6 pt-8 pb-3">
        <h1 className="font-serif text-2xl text-deeptide">{t("title")}</h1>
        <p className="mt-1 font-sans text-[13px] leading-snug text-driftwood-soft">
          {uploadsOpen ? (galleryOpen ? t("intro") : t("introUploadsOnly")) : t("introClosed")}
        </p>
        {galleryOpen && keepUntilLabel ? (
          <p className="mt-1 font-sans text-[12px] leading-snug text-driftwood-faint">
            {t("keepUntil", { date: keepUntilLabel })}
          </p>
        ) : null}

      </header>

      <div
        className="flex-1 overflow-y-auto px-6"
        style={{ paddingBottom: BOTTOM_TAB_BAR_HEIGHT + 24 }}
      >
        <>
          {uploadsOpen ? (
            <UploadCard
              queue={queue}
              uid={uid}
              tier={effectiveTier}
              termsAccepted={terms.accepted}
              acceptTerms={terms.accept}
            />
          ) : (
            <p className="rounded-card bg-card px-5 py-4 font-sans text-[13px] leading-snug text-driftwood-soft">
              {t("share.closed")}
            </p>
          )}

          {myUploads && !galleryOpen ? (
            <section className="pt-9">
              <SectionHeading>{t("mine.title")}</SectionHeading>
              {myUploads}
            </section>
          ) : null}

          {galleryOpen ? (
            <section className="pt-9">
              <SectionHeading>{t("gallery.title")}</SectionHeading>
              <p className="-mt-1 mb-3 font-sans text-[12.5px] leading-snug text-driftwood-soft">
                {t("gallery.heartHint")}
              </p>
              <GalleryView
                photos={everyone}
                events={tierEvents}
                allEvents={config.events}
                error={galleryError}
                photographerUrl={config.photos?.photographerGalleryUrl}
                favourites={favourites}
                downloads={downloads}
                mine={
                  showFind ? (
                    <FindMe
                      tier={effectiveTier}
                      downloads={downloads}
                      consentVersion={config.photos?.faceSearch?.consentVersion ?? "v3"}
                      retainUntil={config.photos?.faceSearch?.retainUntil ?? ""}
                      childrenContact={config.photos?.faceSearch?.childrenContact ?? ""}
                    />
                  ) : undefined
                }
                uploads={myUploads ?? undefined}
              />
            </section>
          ) : (
            <p className="mt-6 text-center font-sans text-[12.5px] leading-snug text-driftwood-faint">
              {t("share.galleryLater")}
            </p>
          )}
        </>
      </div>
    </AppShell>
  );
}

/**
 * iPhone and iPad only. Safari's photo menu is the system's: Photo Library,
 * Take Photo, Choose Files (plus a recent Files provider such as Google
 * Drive). Google Photos for iOS is not a Files provider, so no web page can
 * offer it there, and guests whose pictures live only in Google Photos look
 * for it in vain. Android's own picker already lists Google Photos.
 */
const noSubscribe = () => () => {};
function useIsIOS(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => detectIOS(navigator.userAgent, navigator.maxTouchPoints),
    () => false
  );
}

function UploadCard({
  queue,
  uid,
  tier,
  termsAccepted,
  acceptTerms,
}: {
  queue: ReturnType<typeof useUploadQueue>;
  uid: string | null;
  tier: Tier;
  termsAccepted: boolean;
  acceptTerms: () => void;
}) {
  const t = useTranslations("photos");
  const { items, add, retryFailed, clearFinished, online, pending, counts } = queue;
  const inputRef = useRef<HTMLInputElement>(null);
  const [onboarding, setOnboarding] = useState(false);
  const ios = useIsIOS();

  return (
    <div className={`rounded-card bg-card px-5 py-5 ${CARD_SHADOW}`}>
      <button
        type="button"
        disabled={!uid}
        onClick={() => {
          if (termsAccepted) inputRef.current?.click();
          else setOnboarding(true);
        }}
        className="flex w-full items-center justify-center gap-2.5 rounded-pill bg-coral py-4 font-sans text-[16px] font-medium text-foam transition-colors hover:bg-coral-deep disabled:opacity-50"
      >
        <Upload className="h-5 w-5" aria-hidden />
        {t("share.upload")}
      </button>
      <p className="mt-2.5 text-center font-sans text-[12px] leading-snug text-driftwood-faint">
        {t("share.hint")}
      </p>
      {ios ? (
        <p
          data-testid="ios-google-photos"
          className="mt-2 text-center font-sans text-[12px] leading-snug text-driftwood-soft"
        >
          {t("share.iosGooglePhotos")}
        </p>
      ) : null}
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        multiple
        disabled={!termsAccepted}
        className="hidden"
        data-testid="photo-picker"
        onChange={(event) => {
          if (event.target.files?.length) add(event.target.files);
          event.target.value = "";
        }}
      />

      {onboarding ? (
        <UploadOnboarding
          tier={tier}
          ready={uid !== null}
          onClose={() => setOnboarding(false)}
          onAccept={() => {
            acceptTerms();
            setOnboarding(false);
            // Still inside the click: the picker opens on iOS too. The input
            // is enabled by the time React re-renders, but this click lands
            // first — so lift the attribute directly.
            const input = inputRef.current;
            if (input) {
              input.disabled = false;
              input.click();
            }
          }}
        />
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
  );
}

function MyPhotos({ mine, favourites }: { mine: GalleryPhoto[]; favourites: Favourites }) {
  if (mine.length === 0) return null;
  return (
    <ul className="grid grid-cols-3 gap-1.5">
      {[...mine]
        .sort((a, b) => (b.uploadedAt?.getTime() ?? 0) - (a.uploadedAt?.getTime() ?? 0))
        .map((photo) => (
          <MyPhoto key={photo.id} photo={photo} favourites={favourites} />
        ))}
    </ul>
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

function MyPhoto({ photo, favourites }: { photo: GalleryPhoto; favourites: Favourites }) {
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
      ) : (
        // In the gallery, so anyone — its owner included — can heart it. The
        // rules refuse a heart on a photo that isn't visible, hence the gate.
        <HeartButton
          tone="tile"
          on={favourites.isFavourite(photo.id)}
          onToggle={() => favourites.toggle(photo.id)}
          className="absolute right-1 bottom-1 h-7 w-7"
        />
      )}
    </li>
  );
}
