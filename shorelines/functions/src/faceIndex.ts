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
import { logger } from "firebase-functions/v2";
import type { Firestore } from "firebase-admin/firestore";
import sharp from "sharp";
import { faceMinAge, isMinorFace } from "./faceAge";

export interface IndexedFace {
  faceId: string;
  confidence: number;
}

export interface FaceMatchResult {
  photoId: string;
  /** The matched face itself, so a caller can check it is one we recorded. */
  faceId: string;
  similarity: number;
}

/**
 * Some faces could not be confirmed deleted from the collection.
 * `pendingFaceIds` is exactly the set still to be deleted — the caller must
 * persist it (faceDeletionQueue) before giving up, because nothing else
 * remembers those ids: they are biometric pointers (a child's, possibly)
 * that the collection holds and `galleryFaces` does not.
 */
export class FaceDeletionError extends Error {
  constructor(
    readonly pendingFaceIds: string[],
    readonly cause?: unknown
  ) {
    super(`${pendingFaceIds.length} face(s) could not be deleted from the face index`);
    this.name = "FaceDeletionError";
  }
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
  /**
   * Deletes the faces. Throws `FaceDeletionError` naming every id that is not
   * confirmed gone (a face already absent counts as gone).
   */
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
    options: { region: string; accessKeyId: string; secretAccessKey: string },
    /** Tests only: a stand-in for the AWS client. */
    client?: Pick<RekognitionClient, "send">
  ) {
    this.client = (client as RekognitionClient | undefined) ?? new RekognitionClient({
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
    let noAgeEstimate = 0;
    for (const record of result.FaceRecords ?? []) {
      const faceId = record.Face?.FaceId;
      if (!faceId) continue;
      const range = record.FaceDetail?.AgeRange;
      if (range?.Low == null || range?.High == null) noAgeEstimate += 1;
      if (isMinorFace(range, minAge)) minorIds.push(faceId);
      else faces.push({ faceId, confidence: record.Face?.Confidence ?? 0 });
    }
    if (noAgeEstimate) {
      // Treated as a child (fail closed) — worth knowing if it ever isn't rare.
      logger.warn("Rekognition returned faces with no age estimate; treated as minors", {
        photoId,
        count: noAgeEstimate,
      });
    }
    if (minorIds.length) {
      try {
        await this.deleteFaces(minorIds);
      } catch (error) {
        // Whatever was indexed in this call is now unrecorded: the children's
        // faces that survived, and the adults' too (the caller will discard
        // this attempt and index again). Hand every one of them back.
        const stuck = error instanceof FaceDeletionError ? error.pendingFaceIds : minorIds;
        throw new FaceDeletionError([...stuck, ...faces.map((face) => face.faceId)], error);
      }
    }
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
          && match.Face.FaceId
          ? [
              {
                photoId: match.Face.ExternalImageId,
                faceId: match.Face.FaceId,
                similarity: match.Similarity ?? 0,
              },
            ]
          : []
      );
    } catch (error) {
      // Rekognition's way of saying "no usable face in that selfie".
      if (error instanceof InvalidParameterException) return null;
      throw error;
    }
  }

  async deleteFaces(faceIds: string[]): Promise<void> {
    const pending: string[] = [];
    let cause: unknown;
    for (let i = 0; i < faceIds.length; i += DELETE_BATCH) {
      const batch = faceIds.slice(i, i + DELETE_BATCH);
      try {
        const response = await this.client.send(
          new DeleteFacesCommand({ CollectionId: this.collectionId, FaceIds: batch })
        );
        // A 200 does not mean every face went: read what was refused. A face
        // that is already not there is what we wanted, so it counts as gone.
        const gone = new Set(response.DeletedFaces ?? []);
        for (const refused of response.UnsuccessfulFaceDeletions ?? []) {
          if (refused.FaceId && refused.Reasons?.includes("FACE_NOT_FOUND")) gone.add(refused.FaceId);
        }
        const left = batch.filter((id) => !gone.has(id));
        if (left.length) {
          pending.push(...left);
          cause ??= new Error(
            `DeleteFaces left ${left.length} of ${batch.length}: ` +
              JSON.stringify((response.UnsuccessfulFaceDeletions ?? []).slice(0, 3))
          );
        }
      } catch (error) {
        pending.push(...batch);
        cause ??= error;
      }
    }
    if (pending.length) throw new FaceDeletionError(pending, cause);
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

/**
 * Emulator-only fault injection, so tests can make a delete fail the way
 * Rekognition can: a doc here keyed by photoId, `{ failDeletes: 1, mode }`,
 * fails that photo's next `failDeletes` delete calls. "throw" deletes
 * nothing and throws; "partial" deletes the first half and reports the rest
 * as refused. Data-driven because the emulator runs in another process.
 */
export const FAKE_FACE_FAULTS_COLLECTION = "_fakeFaceFaults";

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
    const minorIds: string[] = [];
    // Rekognition's real call indexes everything, then the minors are deleted
    // in a second step; mirror that so the delete can fail in between.
    for (const age of list) {
      const ref = this.db.collection(FAKE_FACES_COLLECTION).doc();
      await ref.set({ photoId, signature: sig });
      if (isMinorFace({ Low: age, High: age }, minAge)) minorIds.push(ref.id);
      else faces.push({ faceId: ref.id, confidence: 99 });
    }
    if (minorIds.length) {
      try {
        await this.deleteFaces(minorIds);
      } catch (error) {
        const stuck = error instanceof FaceDeletionError ? error.pendingFaceIds : minorIds;
        throw new FaceDeletionError([...stuck, ...faces.map((face) => face.faceId)], error);
      }
    }
    return { faces, minorsSkipped: minorIds.length };
  }

  async search(jpeg: Buffer, threshold: number): Promise<FaceMatchResult[] | null> {
    const sig = await signature(jpeg);
    if (!sig) return null;
    const all = await this.db.collection(FAKE_FACES_COLLECTION).get();
    return all.docs.flatMap((doc) => {
      const score = similarity(sig, doc.get("signature") as number[]);
      return score >= threshold
        ? [{ photoId: String(doc.get("photoId")), faceId: doc.id, similarity: score }]
        : [];
    });
  }

  async deleteFaces(faceIds: string[]): Promise<void> {
    if (!faceIds.length) return;
    const refs = faceIds.map((id) => this.db.collection(FAKE_FACES_COLLECTION).doc(id));
    const docs = await this.db.getAll(...refs);
    const fault = await this.takeFault(
      docs.flatMap((doc) => (doc.exists ? [String(doc.get("photoId"))] : []))
    );
    let deletable = faceIds;
    if (fault === "throw") deletable = [];
    else if (fault === "partial") deletable = faceIds.slice(0, Math.floor(faceIds.length / 2));
    const batch = this.db.batch();
    for (const id of deletable) batch.delete(this.db.collection(FAKE_FACES_COLLECTION).doc(id));
    await batch.commit();
    if (deletable.length < faceIds.length) {
      const left = faceIds.filter((id) => !deletable.includes(id));
      throw new FaceDeletionError(left, new Error(`injected ${fault} delete failure`));
    }
  }

  /** Consumes one injected failure for any of these photos, if one is set. */
  private async takeFault(photoIds: string[]): Promise<"throw" | "partial" | null> {
    for (const photoId of new Set(photoIds)) {
      const ref = this.db.collection(FAKE_FACE_FAULTS_COLLECTION).doc(photoId);
      const mode = await this.db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const remaining = Number(snap.get("failDeletes") ?? 0);
        if (!snap.exists || remaining <= 0) return null;
        tx.update(ref, { failDeletes: remaining - 1 });
        return snap.get("mode") === "partial" ? ("partial" as const) : ("throw" as const);
      });
      if (mode) return mode;
    }
    return null;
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
