"use client";

/**
 * "Find my photos with a selfie", client side — docs/Face_Search_Build.md.
 * Everything that matters happens in functions/src/faceSearch.ts; this file
 * shrinks the selfie and calls it.
 *
 * The selfie is downscaled here (1280 px, JPEG) and sent as base64 inside the
 * callable — it is never uploaded to Storage and never written anywhere.
 */

import { FirebaseError } from "firebase/app";
import { httpsCallable } from "firebase/functions";
import { getFirebase } from "./client";

export interface FoundPhoto {
  id: string;
  thumbUrl: string | null;
  displayUrl: string | null;
  width: number | null;
  height: number | null;
  capturedAt: string | null;
  eventId: string;
  credit: string | null;
}

export interface FaceSearchResult {
  /** Similarity at or above the server's confident threshold. */
  confident: FoundPhoto[];
  /** Between the floor and the confident threshold: "might be you". */
  possible: FoundPhoto[];
}

/** Why the server refused, when it said; drives the screen the guest sees. */
export type FaceSearchRefusal =
  | "verify_phone"
  | "consent_required"
  | "adult_required"
  | "paused"
  | "no_face"
  | "unreadable"
  | "rate_limited";

const REFUSALS: readonly FaceSearchRefusal[] = [
  "verify_phone",
  "consent_required",
  "adult_required",
  "paused",
  "no_face",
  "unreadable",
  "rate_limited",
];

export function refusalOf(error: unknown): FaceSearchRefusal | null {
  if (!(error instanceof FirebaseError)) return null;
  const reason = (error as FirebaseError & { details?: { reason?: unknown } }).details?.reason;
  return REFUSALS.includes(reason as FaceSearchRefusal) ? (reason as FaceSearchRefusal) : null;
}

/** The long edge the server works at; sending more is wasted upload. */
const SELFIE_LONG_EDGE = 1280;

/**
 * Upright, at most 1280 px, JPEG, as base64 without the data-URL prefix.
 * `imageOrientation: "from-image"` applies the phone's EXIF rotation, so a
 * portrait selfie doesn't reach Rekognition on its side.
 */
export async function prepareSelfie(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  const scale = Math.min(1, SELFIE_LONG_EDGE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("No 2D canvas");
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const dataUrl = canvas.toDataURL("image/jpeg", 0.9);
  return dataUrl.slice(dataUrl.indexOf(",") + 1);
}

export async function findMyPhotos(image: string): Promise<FaceSearchResult> {
  const { functions } = getFirebase();
  const result = await httpsCallable<{ image: string }, FaceSearchResult>(
    functions,
    "findMyPhotos",
    { timeout: 60_000 }
  )({ image });
  return result.data;
}

/**
 * Records agreement to `version` of the consent text, with the guest's
 * confirmation that they are 18 or over (the server refuses without it), or
 * withdraws it.
 */
export async function setFaceSearchConsent(
  consent: { version: string; adult: true } | { withdraw: true }
): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable(functions, "acceptFaceSearchConsent")(consent);
}

/** Takes a photo the guest is in out of the gallery, straight away. */
export async function hidePhotoOfMe(photoId: string): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable(functions, "hidePhotoOfMe")({ photoId });
}

/** Staff's retry for a photo whose face indexing failed. Couple rank. */
export async function reindexGalleryFaces(photoId: string): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable(functions, "reindexGalleryFaces")({ photoId });
}

/**
 * Whether this browser already agreed, for this uid and version — only to
 * skip showing the consent screen twice. The server's record is the one that
 * counts: if it disagrees, the search answers `consent_required` and the
 * screen comes back.
 */
const CONSENT_KEY = "shorelines_face_consent";

export function rememberedConsent(uid: string, version: string): boolean {
  try {
    return localStorage.getItem(CONSENT_KEY) === `${version}:${uid}`;
  } catch {
    return false;
  }
}

export function rememberConsent(uid: string, version: string | null): void {
  try {
    if (version) localStorage.setItem(CONSENT_KEY, `${version}:${uid}`);
    else localStorage.removeItem(CONSENT_KEY);
  } catch {
    // Private mode: the consent screen just shows again next time.
  }
}
