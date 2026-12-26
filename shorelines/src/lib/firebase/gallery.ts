"use client";

/**
 * The single wedding gallery, client side — docs/Single_Gallery_Plan.md.
 *
 * Guests upload untouched originals to `gallery/{ownerUid}/{photoId}`. A
 * Storage trigger (`processGalleryPhoto`) reads each one's capture time, makes
 * a display copy and a thumbnail, and writes `galleryPhotos/{photoId}`. Every
 * screen reads those docs; nothing here lists the bucket.
 *
 * Which event a photo belongs to is derived from `capturedAt` and the live
 * event times by `groupIntoSections` (src/lib/gallery/sections.ts), unless
 * staff named one when approving it (`eventOverride`).
 *
 * A clear camera time can show a photo automatically. Staff can approve
 * waiting photos once they have an event.
 */

import { ref, uploadBytesResumable, type UploadTaskSnapshot } from "firebase/storage";
import {
  collection,
  doc,
  getDoc,
  onSnapshot,
  query,
  where,
  type DocumentData,
  type QueryConstraint,
  type QueryDocumentSnapshot,
  type Timestamp,
} from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { getFirebase } from "./client";

export type GalleryPhotoStatus = "processing" | "ready" | "failed" | "rejected";

export interface GalleryPhoto {
  id: string;
  ownerUid: string;
  /** Staff use only (export, originals); guests never need it. */
  originalPath: string | null;
  contentType: string | null;
  status: GalleryPhotoStatus;
  rejectedReason: "closed" | "limit" | "too-large" | null;
  uploadedAt: Date | null;
  /** Camera-written EXIF time only; `null` means Uncategorized. */
  capturedAt: Date | null;
  capturedAtOffset: "exif" | "assumed-ist" | null;
  camera: { make: string | null; model: string | null } | null;
  /** Shown automatically or by staff. Guests other than the uploader see nothing else. */
  visible: boolean;
  /** Has a moderation timestamp, including automatic placement. */
  reviewed: boolean;
  /** The event staff named when approving; wins over the camera time. */
  eventOverride: string | null;
  slideshow: boolean;
  duplicateOf: string | null;
  /**
   * Face search: set by `scanGalleryFaces` once a photo is shown. `null`
   * before that (and always, for a photo never shown). "scanned" means every
   * adult face was compared with the opted-in guests' faces; nothing about a
   * face that matched no one is kept.
   */
  faceStatus: "pending" | "scanning" | "scanned" | "no_faces" | "failed" | null;
  /** Adult faces found, the ones compared. */
  faceCount: number | null;
  /** Faces that looked under 18, left out before any comparison. */
  faceMinorsSkipped: number | null;
  /** A guest took it down with "Hide this photo of me". */
  hiddenByGuest: boolean;
  /** "by …" — the sharer's chosen name, or the photographer's. */
  credit: string | null;
  thumbUrl: string | null;
  displayUrl: string | null;
  width: number | null;
  height: number | null;
}

const STATUSES: readonly GalleryPhotoStatus[] = ["processing", "ready", "failed", "rejected"];
const REJECTIONS = ["closed", "limit", "too-large"] as const;
const FACE_STATUSES = ["pending", "scanning", "scanned", "no_faces", "failed"] as const;

function asDate(value: unknown): Date | null {
  const ts = value as Timestamp | null | undefined;
  return ts && typeof ts.toDate === "function" ? ts.toDate() : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function photoFromDoc(doc: QueryDocumentSnapshot<DocumentData>): GalleryPhoto {
  const d = doc.data();
  const camera =
    d.camera && typeof d.camera === "object"
      ? { make: asString(d.camera.make), model: asString(d.camera.model) }
      : null;
  return {
    id: doc.id,
    ownerUid: String(d.ownerUid ?? ""),
    originalPath: asString(d.originalPath),
    contentType: asString(d.contentType),
    status: STATUSES.includes(d.status) ? d.status : "processing",
    rejectedReason: (REJECTIONS as readonly string[]).includes(d.rejectedReason)
      ? d.rejectedReason
      : null,
    uploadedAt: asDate(d.uploadedAt),
    capturedAt: asDate(d.capturedAt),
    capturedAtOffset:
      d.capturedAtOffset === "exif" || d.capturedAtOffset === "assumed-ist"
        ? d.capturedAtOffset
        : null,
    camera,
    visible: d.visible === true,
    reviewed: d.moderatedAt != null,
    eventOverride: asString(d.eventOverride),
    slideshow: d.slideshow === true,
    duplicateOf: asString(d.duplicateOf),
    faceStatus: (FACE_STATUSES as readonly string[]).includes(d.faceStatus) ? d.faceStatus : null,
    faceCount: typeof d.faceCount === "number" ? d.faceCount : null,
    faceMinorsSkipped: typeof d.faceMinorsSkipped === "number" ? d.faceMinorsSkipped : null,
    hiddenByGuest: typeof d.hiddenByGuest === "string",
    credit: asString(d.credit),
    thumbUrl: asString(d.thumbUrl),
    displayUrl: asString(d.displayUrl),
    width: typeof d.width === "number" ? d.width : null,
    height: typeof d.height === "number" ? d.height : null,
  };
}

/**
 * A fresh id per upload *attempt*. The storage rules allow `create` only, so a
 * retry can't reuse the id of an attempt that may have landed; if it did, the
 * server's sha256 check marks the second copy a duplicate.
 */
export function newPhotoId(): string {
  const random = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  return `${Date.now().toString(36)}-${random}`;
}

const EXTENSION_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  heic: "image/heic",
  heif: "image/heif",
  webp: "image/webp",
  gif: "image/gif",
};

/**
 * Some Android pickers hand over a File with an empty `type`; the storage rule
 * requires `image/*`, so fall back on the extension before giving up.
 */
export function imageContentType(file: File): string | null {
  if (file.type.startsWith("image/")) return file.type;
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return EXTENSION_TYPES[ext] ?? null;
}

/** 25 MB, matching storage.rules and the trigger. */
export const MAX_GALLERY_BYTES = 25 * 1024 * 1024;

/**
 * Uploads one original. Resumable, so a short signal drop mid-file picks up
 * where it left off rather than starting again.
 */
export async function uploadGalleryPhoto(
  ownerUid: string,
  file: File,
  onProgress?: (fraction: number) => void
): Promise<string> {
  const contentType = imageContentType(file);
  if (!contentType) throw new Error("not-an-image");
  if (file.size >= MAX_GALLERY_BYTES) throw new Error("too-large");

  const { storage } = getFirebase();
  const photoId = newPhotoId();
  const task = uploadBytesResumable(
    ref(storage, `gallery/${ownerUid}/${photoId}`),
    file,
    { contentType }
  );

  await new Promise<void>((resolve, reject) => {
    task.on(
      "state_changed",
      (snapshot: UploadTaskSnapshot) =>
        onProgress?.(
          snapshot.totalBytes ? snapshot.bytesTransferred / snapshot.totalBytes : 0
        ),
      reject,
      () => resolve()
    );
  });
  return photoId;
}

/**
 * The four reads, each shaped to match one branch of the `galleryPhotos` rule
 * exactly — a query the rule can't prove safe is refused whole, so these
 * filters are not optional.
 */
export type GalleryFeed =
  | { kind: "guest" }
  | { kind: "mine"; uid: string }
  | { kind: "slideshow" }
  | { kind: "all" };

function feedConstraints(feed: GalleryFeed): QueryConstraint[] {
  switch (feed.kind) {
    case "guest":
      return [where("visible", "==", true), where("status", "==", "ready")];
    case "mine":
      return [where("ownerUid", "==", feed.uid)];
    case "slideshow":
      return [
        where("slideshow", "==", true),
        where("visible", "==", true),
        where("status", "==", "ready"),
      ];
    case "all":
      return [];
  }
}

/** Live: new uploads appear without a refresh. Returns the unsubscribe. */
export function subscribeGallery(
  feed: GalleryFeed,
  onPhotos: (photos: GalleryPhoto[]) => void,
  onError?: (error: Error) => void
): () => void {
  const { db } = getFirebase();
  return onSnapshot(
    query(collection(db, "galleryPhotos"), ...feedConstraints(feed)),
    (snap) => onPhotos(snap.docs.map(photoFromDoc)),
    (error) => onError?.(error)
  );
}

export type GalleryAction = "approve" | "hide" | "star" | "unstar" | "delete";

/**
 * Couple rank, except reviewers can hide shown photos. `eventId` only means something with
 * "approve": it names (or re-names) the event the photo is shown under.
 */
export async function moderateGalleryPhoto(
  photoId: string,
  action: GalleryAction,
  eventId?: string
): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable<
    { photoId: string; action: GalleryAction; eventId?: string },
    unknown
  >(functions, "moderateGalleryPhoto")({ photoId, action, ...(eventId ? { eventId } : {}) });
}

/** A link to the untouched original. Couple, admin or a granted coordinator. */
export async function getGalleryOriginalUrl(photoId: string): Promise<string> {
  const { functions } = getFirebase();
  const result = await httpsCallable<{ photoId: string }, { url: string }>(
    functions,
    "getGalleryOriginal"
  )({ photoId });
  return result.data.url;
}

/**
 * The name shown under this guest's photos ("by …"), or null if they haven't
 * chosen one. Readable only by the guest themself (firestore.rules).
 */
export async function getGalleryCredit(uid: string): Promise<string | null> {
  const { db } = getFirebase();
  const snap = await getDoc(doc(db, "galleryCredits", uid));
  const name = snap.exists() ? snap.get("name") : null;
  return typeof name === "string" && name ? name : null;
}

/**
 * Sets the name (or clears it, with ""), and rewrites it on every photo the
 * guest has already shared. Server-side: galleryCredits.ts.
 */
export async function setGalleryCredit(name: string): Promise<string | null> {
  const { functions } = getFirebase();
  const result = await httpsCallable<{ name: string }, { name: string | null }>(
    functions,
    "setGalleryCredit"
  )({ name });
  return result.data.name;
}

export const MAX_CREDIT_LENGTH = 40;
