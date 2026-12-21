/**
 * The face index behind "Find my photos" — docs/Face_Search_Build.md, built
 * from docs/rekognition-face-search-setup.md.
 *
 * Two implementations of one small interface:
 *
 * - `RekognitionFaceIndex` — Amazon Rekognition. A collection holds face
 *   feature vectors only, never our photos. `ExternalImageId` is our photoId,
 *   so a match maps straight back to a `galleryPhotos` doc.
 * - `FakeFaceIndex` — used under the Functions emulator, which must stay
 *   offline (the `demo-` project rule). It is NOT face recognition: each image
 *   gets one "face" whose signature is its average colour, and a search
 *   matches by colour distance. That is enough to exercise every path —
 *   indexing, the two confidence tiers, "no face", deletion — against the
 *   emulator and in tests, with fixtures of plain colours.
 *
 * Selfies never pass through anything here except as bytes in memory.
 */

import {
  DeleteFacesCommand,
  IndexFacesCommand,
  InvalidParameterException,
  RekognitionClient,
  SearchFacesByImageCommand,
} from "@aws-sdk/client-rekognition";
import type { Firestore } from "firebase-admin/firestore";
import sharp from "sharp";
import { faceMinAge, isMinorFace } from "./faceAge";

export interface IndexedFace {
  faceId: string;
  confidence: number;
}

export interface FaceMatchResult {
  photoId: string;
  similarity: number;
}

export interface IndexResult {
  /** Adult faces kept in the collection. Empty means none were usable. */
  faces: IndexedFace[];
  /**
   * How many faces were estimated to be under the minimum age and deleted
   * again before this returned. A count only — nothing about them is kept.
   */
  minorsSkipped: number;
}

export interface FaceIndex {
  /**
   * Indexes one photo's faces, keeping only adults (docs: consent D3). A
   * child's face is never left in the collection and never returned.
   */
  index(photoId: string, jpeg: Buffer): Promise<IndexResult>;
  /**
   * Photos whose faces match the largest face in `jpeg`, at or above
   * `threshold` (0–100). `null` when the selfie has no usable face.
   */
  search(jpeg: Buffer, threshold: number): Promise<FaceMatchResult[] | null>;
  deleteFaces(faceIds: string[]): Promise<void>;
}

/** Rekognition's own ceiling per IndexFaces call. */
const MAX_FACES_PER_PHOTO = 100;
/** Per SearchFacesByImage call; one guest rarely appears in more. */
const MAX_MATCHES = 1000;
/** DeleteFaces takes at most this many ids per call. */
const DELETE_BATCH = 4096;

export class RekognitionFaceIndex implements FaceIndex {
  private readonly client: RekognitionClient;

  constructor(
    private readonly collectionId: string,
    options: { region: string; accessKeyId: string; secretAccessKey: string }
  ) {
    this.client = new RekognitionClient({
      region: options.region,
      credentials: {
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
      },
      // Adaptive retry backs off on throttling, which is the main failure
      // mode when hundreds of photos are approved at once.
      retryMode: "adaptive",
      maxAttempts: 8,
    });
  }

  async index(photoId: string, jpeg: Buffer): Promise<IndexResult> {
    const result = await this.client.send(
      new IndexFacesCommand({
        CollectionId: this.collectionId,
        Image: { Bytes: jpeg },
        ExternalImageId: photoId,
        MaxFaces: MAX_FACES_PER_PHOTO,
        QualityFilter: "AUTO",
        // IndexFaces can't skip faces, so ask for the age estimate and delete
        // the children's faces below. (The client retries throttling itself.)
        DetectionAttributes: ["AGE_RANGE"],
      })
    );
    const minAge = faceMinAge();
    const faces: IndexedFace[] = [];
    const minorIds: string[] = [];
    for (const record of result.FaceRecords ?? []) {
      const faceId = record.Face?.FaceId;
      if (!faceId) continue;
      if (isMinorFace(record.FaceDetail?.AgeRange, minAge)) minorIds.push(faceId);
      else faces.push({ faceId, confidence: record.Face?.Confidence ?? 0 });
    }
    // If this throws, the caller marks the photo failed/pending and retries;
    // the retry re-indexes from scratch. Nothing about the minors is recorded.
    if (minorIds.length) await this.deleteFaces(minorIds);
    return { faces, minorsSkipped: minorIds.length };
  }

  async search(jpeg: Buffer, threshold: number): Promise<FaceMatchResult[] | null> {
    try {
      const result = await this.client.send(
        new SearchFacesByImageCommand({
          CollectionId: this.collectionId,
          Image: { Bytes: jpeg },
          MaxFaces: MAX_MATCHES,
          FaceMatchThreshold: threshold,
          QualityFilter: "AUTO",
        })
      );
      return (result.FaceMatches ?? []).flatMap((match) =>
        match.Face?.ExternalImageId
          ? [{ photoId: match.Face.ExternalImageId, similarity: match.Similarity ?? 0 }]
          : []
      );
    } catch (error) {
      // Rekognition's way of saying "no usable face in that selfie".
      if (error instanceof InvalidParameterException) return null;
      throw error;
    }
  }

  async deleteFaces(faceIds: string[]): Promise<void> {
    for (let i = 0; i < faceIds.length; i += DELETE_BATCH) {
      await this.client.send(
        new DeleteFacesCommand({
          CollectionId: this.collectionId,
          FaceIds: faceIds.slice(i, i + DELETE_BATCH),
        })
      );
    }
  }
}

/** Where the emulator's stand-in keeps its "collection". Never deployed to. */
export const FAKE_FACES_COLLECTION = "_fakeFaceIndex";

/**
 * An image's stand-in "face": its average colour. A near-white image has no
 * face, so tests and the browser can exercise the "retake your selfie" path.
 */
async function signature(jpeg: Buffer): Promise<[number, number, number] | null> {
  const stats = await sharp(jpeg).removeAlpha().stats();
  const [r, g, b] = stats.channels.map((channel) => channel.mean);
  if (r > 245 && g > 245 && b > 245) return null;
  return [r, g, b];
}

/** Identical colours score 100; 20 units apart about 90; 40 apart about 80. */
function similarity(a: readonly number[], b: readonly number[]): number {
  const distance = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  return Math.max(0, 100 - distance / 2);
}

/**
 * Tests and the emulator can say who is in a photo: a doc here, keyed by
 * photoId, `{ ages: [32, 7] }`, makes the fake find one face per age (all with
 * the image's colour). Absent, a photo has one adult face. Same age rule as
 * production, so the delete-the-children path is exercised end to end.
 */
export const FAKE_FACE_AGES_COLLECTION = "_fakeFaceAges";
const FAKE_DEFAULT_AGE = 30;

export class FakeFaceIndex implements FaceIndex {
  constructor(private readonly db: Firestore) {}

  async index(photoId: string, jpeg: Buffer): Promise<IndexResult> {
    const sig = await signature(jpeg);
    if (!sig) return { faces: [], minorsSkipped: 0 };
    const hint = await this.db.collection(FAKE_FACE_AGES_COLLECTION).doc(photoId).get();
    const ages: unknown = hint.get("ages");
    const list = Array.isArray(ages) ? ages.map(Number) : [FAKE_DEFAULT_AGE];
    const minAge = faceMinAge();
    const faces: IndexedFace[] = [];
    let minorsSkipped = 0;
    for (const age of list) {
      // Rekognition's real call indexes then deletes; mirror that order so a
      // minor is never left in the collection, even briefly after returning.
      const ref = this.db.collection(FAKE_FACES_COLLECTION).doc();
      await ref.set({ photoId, signature: sig });
      if (isMinorFace({ Low: age, High: age }, minAge)) {
        await ref.delete();
        minorsSkipped += 1;
      } else {
        faces.push({ faceId: ref.id, confidence: 99 });
      }
    }
    return { faces, minorsSkipped };
  }

  async search(jpeg: Buffer, threshold: number): Promise<FaceMatchResult[] | null> {
    const sig = await signature(jpeg);
    if (!sig) return null;
    const all = await this.db.collection(FAKE_FACES_COLLECTION).get();
    return all.docs.flatMap((doc) => {
      const score = similarity(sig, doc.get("signature") as number[]);
      return score >= threshold
        ? [{ photoId: String(doc.get("photoId")), similarity: score }]
        : [];
    });
  }

  async deleteFaces(faceIds: string[]): Promise<void> {
    const batch = this.db.batch();
    for (const id of faceIds) batch.delete(this.db.collection(FAKE_FACES_COLLECTION).doc(id));
    await batch.commit();
  }
}

/**
 * The working copy sent to Rekognition: upright, JPEG, under its 5 MB
 * inline-bytes limit, and large enough that small faces in group shots
 * survive (long edge 3,000 px, per the setup doc §4.1).
 */
const REKOGNITION_MAX_BYTES = 5 * 1024 * 1024;

export async function workingCopy(original: Buffer, longEdge = 3000): Promise<Buffer> {
  for (const [edge, quality] of [
    [longEdge, 88],
    [longEdge, 76],
    [longEdge, 64],
    [2200, 75],
  ] as const) {
    const out = await sharp(original, { failOn: "none" })
      .rotate()
      .resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality, mozjpeg: true })
      .toBuffer();
    if (out.length <= REKOGNITION_MAX_BYTES) return out;
  }
  throw new Error("Could not make a working copy under 5 MB");
}
