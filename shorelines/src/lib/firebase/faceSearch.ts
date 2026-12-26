"use client";

/**
 * "Your photos" (face search, v3: opt-in), client side —
 * docs/Face_Search_Build.md. Everything that matters happens in
 * functions/src/faceSearch.ts; this file shrinks the selfie and calls it.
 *
 * The selfie is downscaled here (1280 px, JPEG) and sent as base64 inside the
 * callable. It is never uploaded to Storage and never written anywhere: the
 * server keeps only the face data Rekognition makes from it, for guests who
 * opted in.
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

export interface MyFacePhotos {
  /** Whether the guest has taken their selfie since opting in. */
  enrolled: boolean;
  /** The gallery is still being checked for them (new or catch-up). */
  checking: boolean;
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
  | "minor_face"
  | "unreadable"
  | "rate_limited";

const REFUSALS: readonly FaceSearchRefusal[] = [
  "verify_phone",
  "consent_required",
  "adult_required",
  "paused",
  "no_face",
  "minor_face",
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

/** Opts in to `version` of the notice, with the guest's 18-or-over confirmation. */
export async function optInToFaceSearch(version: string): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable(functions, "acceptFaceSearchConsent")({ version, adult: true });
}

/**
 * "Delete my data": withdraws consent and deletes the guest's face data,
 * matches and records at once. Resolves with whether there was anything.
 */
export async function deleteMyFaceData(): Promise<boolean> {
  const { functions } = getFirebase();
  const result = await httpsCallable<{ withdraw: true }, { deleted?: boolean }>(
    functions,
    "acceptFaceSearchConsent"
  )({ withdraw: true });
  return result.data.deleted === true;
}

/** Stores the opted-in guest's face from one selfie (replacing any earlier one). */
export async function enrolFace(image: string): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable<{ image: string }, { ok: true }>(functions, "enrolFace", {
    timeout: 60_000,
  })({ image });
}

/** The photos the guest has been matched in so far. */
export async function getMyFacePhotos(): Promise<MyFacePhotos> {
  const { functions } = getFirebase();
  const result = await httpsCallable<Record<string, never>, MyFacePhotos>(
    functions,
    "getMyFacePhotos"
  )({});
  return result.data;
}

/** Takes a photo the guest is in out of the gallery, straight away. */
export async function hidePhotoOfMe(photoId: string): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable(functions, "hidePhotoOfMe")({ photoId });
}

/** Staff's "check again" for a photo. Couple rank. */
export async function rescanGalleryFaces(photoId: string): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable(functions, "rescanGalleryFaces")({ photoId });
}
