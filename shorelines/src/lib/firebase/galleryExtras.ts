"use client";

/**
 * Gallery extras, client side — the activity log, favourites, downloads and
 * the couple's activity numbers (docs/face-search/Gallery_Extras.md).
 *
 * The log and favourites are direct Firestore writes, each checked by the
 * "Gallery extras" block in firestore.rules. Downloads of the web-size copy
 * are a plain fetch of a URL the guest already holds; the full-size copy goes
 * through `getGalleryDownload`, which checks the couple's switches itself.
 */

import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  where,
} from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { getFirebase } from "./client";

export type GalleryEventKind =
  | "qr_open"
  | "gallery_open"
  | "view"
  | "favourite"
  | "unfavourite"
  | "download"
  | "upload";

/**
 * Records one gallery action. Fire and forget: it returns nothing to await,
 * and every failure — no session yet, offline, a rule refusal — is swallowed,
 * because analytics must never break the guest action it describes.
 *
 * No IP, user agent, selfie or face data is ever sent; the rules allow only
 * `{uid, kind, photoId, meta, createdAt}`, and `meta` only `src` and `size`.
 */
export function logGalleryEvent(
  kind: GalleryEventKind,
  detail: { photoId?: string; meta?: { src?: string; size?: "web" } } = {}
): void {
  try {
    const { auth, db } = getFirebase();
    const uid = auth.currentUser?.uid;
    if (!uid) return;
    void addDoc(collection(db, "galleryEvents"), {
      uid,
      kind,
      photoId: detail.photoId ?? null,
      meta: detail.meta ?? null,
      createdAt: serverTimestamp(),
    }).catch(() => {});
  } catch {
    // See above: never let logging throw into the caller.
  }
}

/**
 * Logs `kind` at most once per browser tab session, keyed by `key`. Used for
 * the counts that mean "this guest did it at all" — a QR scan, opening the
 * gallery — so moving between tabs doesn't add a row each time. Returns
 * whether it logged, so a caller can tell when the uid wasn't ready yet.
 */
export function logGalleryEventOnce(
  kind: GalleryEventKind,
  key: string,
  detail: Parameters<typeof logGalleryEvent>[1] = {}
): boolean {
  try {
    if (!getFirebase().auth.currentUser) return false;
    const storageKey = `shorelines:gallery:${key}`;
    if (window.sessionStorage.getItem(storageKey)) return true;
    window.sessionStorage.setItem(storageKey, "1");
  } catch {
    // Private mode can refuse sessionStorage; log anyway, once per mount.
  }
  logGalleryEvent(kind, detail);
  return true;
}

function favouriteId(uid: string, photoId: string): string {
  return `${uid}_${photoId}`;
}

/** The guest's own hearts, live, as a set of photo ids. */
export function subscribeFavourites(
  uid: string,
  onIds: (ids: Set<string>) => void,
  onError?: (error: Error) => void
): () => void {
  const { db } = getFirebase();
  return onSnapshot(
    // The uid filter is what the rule's `resource.data.uid == auth.uid` needs
    // to prove the list safe.
    query(collection(db, "galleryFavourites"), where("uid", "==", uid)),
    (snap) => onIds(new Set(snap.docs.map((d) => String(d.get("photoId"))))),
    (error) => onError?.(error)
  );
}

/**
 * Hearts or un-hearts one photo. The doc id is `{uid}_{photoId}`, so a second
 * heart is the same write, not a second row. Rejects when the rules refuse
 * (the photo was hidden a moment ago), so the caller can roll back.
 */
export async function setFavourite(
  uid: string,
  photoId: string,
  on: boolean
): Promise<void> {
  const { db } = getFirebase();
  const ref = doc(db, "galleryFavourites", favouriteId(uid, photoId));
  if (on) {
    await setDoc(ref, { uid, photoId, createdAt: serverTimestamp() });
  } else {
    await deleteDoc(ref);
  }
  logGalleryEvent(on ? "favourite" : "unfavourite", { photoId });
}

/**
 * A link to a full-size copy, when the couple allow it. Rejects with
 * `failed-precondition` ("downloads_off") when they don't, and `unavailable`
 * when no full-size copy can be made (HEIC, mostly). Logs the download
 * server-side.
 */
export async function getGalleryDownloadUrl(photoId: string): Promise<string> {
  const { functions } = getFirebase();
  const result = await httpsCallable<{ photoId: string }, { url: string }>(
    functions,
    "getGalleryDownload"
  )({ photoId });
  return result.data.url;
}

/**
 * Saves a photo to the device. Fetches the bytes and hands them to an
 * `<a download>`, because `download` is ignored on a cross-origin link and
 * the browser would just navigate to the image. The fetch needs CORS on the
 * bucket (storage.cors.json — a manual step in production).
 *
 * If the fetch fails for any reason, the photo opens in a new tab instead,
 * where a long-press or right-click still saves it. That can itself be
 * refused as a pop-up once the tap is a few seconds old (Safari is strict
 * about it), so "blocked" tells the caller to offer a plain link the guest
 * can tap.
 */
export async function savePhoto(
  url: string,
  filename: string
): Promise<"saved" | "opened" | "blocked"> {
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(String(response.status));
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Give the browser a moment to start the save before the URL goes.
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
    return "saved";
  } catch {
    // Not "noopener" in the features string: with it, window.open returns
    // null even when the tab opened, and a blocked pop-up can't be told apart.
    const opened = window.open(url, "_blank");
    if (!opened) return "blocked";
    opened.opener = null;
    return "opened";
  }
}

/** A file name a guest will recognise in their downloads folder. */
export function photoFilename(
  couple: { partnerA: string; partnerB: string },
  photoId: string,
  size: "web" | "original"
): string {
  const slug = `${couple.partnerA}-${couple.partnerB}`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "");
  const short = photoId.replace(/[^A-Za-z0-9]/g, "").slice(-8);
  return `${slug || "wedding"}-${short}${size === "original" ? "-full" : ""}.jpg`;
}

/* -------------------------------------------------------------------------
 * The couple's "Gallery activity" panel.
 * ---------------------------------------------------------------------- */

/**
 * Mirrors `GalleryActivity` in functions/src/galleryActivity.ts, plus
 * `generatedAt` — the functions package can't be imported from here, so
 * change both together.
 */
export interface GalleryAnalytics {
  generatedAt: string;
  tiles: {
    guestsViaQr: number;
    guestsOpenedGallery: number;
    guestsDownloaded: number;
    downloads: number;
    downloadsWeb: number;
    downloadsOriginal: number;
    favourites: number;
    guestsFavouriting: number;
    faceSearches: number;
    faceSearchGuests: number;
    faceSearchSuccessRate: number | null;
  };
  days: {
    day: string;
    searches: number;
    searchSuccesses: number;
    uploads: number;
    downloads: number;
  }[];
  topFavourites: {
    photoId: string;
    hearts: number;
    thumbUrl: string | null;
    visible: boolean;
    credit: string | null;
  }[];
  /** Most-loved photographers. Staff-only: guests are never shown it. */
  leaderboard: {
    /** Null for someone who shared without giving a name. */
    name: string | null;
    official: boolean;
    hearts: number;
    fans: number;
    photos: number;
    topThumbUrl: string | null;
  }[];
  pipeline: {
    total: number;
    status: Record<string, number>;
    approved: number;
    awaitingApproval: number;
    hidden: number;
    faceStatus: Record<string, number> | null;
  };
}

/** Couple rank, enforced server-side. */
export async function getGalleryAnalytics(): Promise<GalleryAnalytics> {
  const { functions } = getFirebase();
  const result = await httpsCallable<Record<string, never>, GalleryAnalytics>(
    functions,
    "getGalleryAnalytics"
  )({});
  return result.data;
}
