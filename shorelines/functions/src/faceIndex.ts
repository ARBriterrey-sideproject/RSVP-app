/**
 * The face index behind "Your photos" — docs/Face_Search_Build.md (v3, opt-in).
 *
 * What the collection holds changed in v3 (the lawyer's advice, 26 Dec 2026):
 * it now holds **only the faces of adults who opted in**, one face per guest,
 * made from the selfie they took when they switched face search on.
 * `ExternalImageId` is the guest's uid. Faces in gallery photos are never
 * stored: each photo's adult faces are cropped out and compared with the
 * collection one at a time, and a face that matches nobody leaves nothing
 * behind.
 *
 * Two implementations of one small interface:
 *
 * - `RekognitionFaceIndex` — Amazon Rekognition.
 * - `FakeFaceIndex` — used under the Functions emulator, which must stay
 *   offline (the `demo-` project rule). It is NOT face recognition: an image's
 *   "face" is its average colour, and a search matches by colour distance.
 *   That is enough to exercise every path — enrolment, children left out,
 *   both confidence tiers, "no face", deletion — with plain-colour fixtures.
 *
 * Selfies and photos pass through here only as bytes in memory.
 */

import {
  DeleteFacesCommand,
  DetectFacesCommand,
  IndexFacesCommand,
  InvalidParameterException,
  ListFacesCommand,
  RekognitionClient,
  SearchFacesByImageCommand,
} from "@aws-sdk/client-rekognition";
import type { Firestore } from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";
import sharp from "sharp";
import { faceMinAge, isMinorFace, type AgeRangeLike } from "./faceAge";

/** Where a face sits in a photo, as fractions of its width and height. */
export interface FaceBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface DetectResult {
  /** Adult faces only. A child's face is never returned, so never compared. */
  adults: FaceBox[];
  /** How many faces were estimated to be under the minimum age. A count only. */
  minorsSkipped: number;
}

export interface EnrolResult {
  faceId: string;
  /** Rekognition's age estimate for the selfie, so the caller can refuse a child's. */
  ageRange: AgeRangeLike | null;
}

export interface FaceMatch {
  /** The opted-in guest's uid (the face's ExternalImageId). */
  uid: string;
  /** The guest's stored face, so a caller can check it is the one on record. */
  faceId: string;
  similarity: number;
}

export interface StoredFace {
  faceId: string;
  uid: string | null;
}

/**
 * Some faces could not be confirmed deleted. `pendingFaceIds` is exactly the
 * set still there; the hourly sweep in faceSearch.ts deletes any face that no
 * opted-in guest's record names, so nothing depends on the caller retrying.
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

export interface FaceIndex {
  /**
   * Finds the faces in a gallery photo with an age estimate each, and returns
   * the adults' positions. Stores nothing. `key` is the photo id, used only by
   * the emulator's stand-in.
   */
  detect(key: string, jpeg: Buffer): Promise<DetectResult>;
  /**
   * Stores the largest face in a selfie as the guest's face. `null` when the
   * selfie has no usable face.
   */
  enrol(uid: string, jpeg: Buffer): Promise<EnrolResult | null>;
  /**
   * Compares the largest face in `crop` (one face cut out of a gallery photo)
   * with the stored faces. `null` when the crop holds no usable face.
   */
  searchFace(key: string, crop: Buffer, threshold: number): Promise<FaceMatch[] | null>;
  /** Throws `FaceDeletionError` naming every id not confirmed gone. */
  deleteFaces(faceIds: string[]): Promise<void>;
  /** Every face in the collection, for the sweep. */
  listFaces(): Promise<StoredFace[]>;
  /** Empties the collection: the retention date, or a test reset. */
  deleteAll(): Promise<void>;
}

/** One gallery face can match more than one guest (relatives who look alike). */
const MAX_MATCHES_PER_FACE = 5;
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
      // Adaptive retry backs off on throttling, the main failure mode when
      // hundreds of photos are checked at once.
      retryMode: "adaptive",
      maxAttempts: 8,
    });
  }

  async detect(_key: string, jpeg: Buffer): Promise<DetectResult> {
    const result = await this.client.send(
      new DetectFacesCommand({ Image: { Bytes: jpeg }, Attributes: ["AGE_RANGE"] })
    );
    const minAge = faceMinAge();
    const adults: FaceBox[] = [];
    let minorsSkipped = 0;
    for (const face of result.FaceDetails ?? []) {
      const box = face.BoundingBox;
      if (!box || box.Width == null || box.Height == null) continue;
      if (isMinorFace(face.AgeRange, minAge)) {
        minorsSkipped += 1;
        continue;
      }
      adults.push({
        left: box.Left ?? 0,
        top: box.Top ?? 0,
        width: box.Width,
        height: box.Height,
      });
    }
    return { adults, minorsSkipped };
  }

  async enrol(uid: string, jpeg: Buffer): Promise<EnrolResult | null> {
    const result = await this.client.send(
      new IndexFacesCommand({
        CollectionId: this.collectionId,
        Image: { Bytes: jpeg },
        ExternalImageId: uid,
        MaxFaces: 1,
        QualityFilter: "AUTO",
        DetectionAttributes: ["AGE_RANGE"],
      })
    );
    const record = result.FaceRecords?.[0];
    const faceId = record?.Face?.FaceId;
    if (!faceId) return null;
    return { faceId, ageRange: record?.FaceDetail?.AgeRange ?? null };
  }

  async searchFace(_key: string, crop: Buffer, threshold: number): Promise<FaceMatch[] | null> {
    try {
      const result = await this.client.send(
        new SearchFacesByImageCommand({
          CollectionId: this.collectionId,
          Image: { Bytes: crop },
          MaxFaces: MAX_MATCHES_PER_FACE,
          FaceMatchThreshold: threshold,
          QualityFilter: "AUTO",
        })
      );
      return (result.FaceMatches ?? []).flatMap((match) =>
        match.Face?.ExternalImageId && match.Face.FaceId
          ? [
              {
                uid: match.Face.ExternalImageId,
                faceId: match.Face.FaceId,
                similarity: match.Similarity ?? 0,
              },
            ]
          : []
      );
    } catch (error) {
      // Rekognition's way of saying "no usable face in that image".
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

  async listFaces(): Promise<StoredFace[]> {
    const out: StoredFace[] = [];
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListFacesCommand({ CollectionId: this.collectionId, MaxResults: 4096, NextToken: token })
      );
      for (const face of page.Faces ?? []) {
        if (face.FaceId) out.push({ faceId: face.FaceId, uid: face.ExternalImageId ?? null });
      }
      token = page.NextToken;
    } while (token);
    return out;
  }

  /**
   * Empties the collection face by face rather than deleting it, so the
   * runtime identity needs no collection-admin rights (ListFaces and
   * DeleteFaces only). An empty collection stores nothing and costs nothing;
   * deleting it afterwards is an admin step (rekognition-collection.mjs).
   */
  async deleteAll(): Promise<void> {
    const faces = await this.listFaces();
    await this.deleteFaces(faces.map((face) => face.faceId));
  }
}

/** Where the emulator's stand-in keeps its "collection". Never deployed to. */
export const FAKE_FACES_COLLECTION = "_fakeFaceIndex";

/**
 * Tests and the emulator say who is in a photo (or a selfie): a doc here keyed
 * by photo id or uid, `{ ages: [32, 7] }`, makes the fake find one face per
 * age, side by side, all with the image's colour. Absent, there is one adult.
 */
export const FAKE_FACE_AGES_COLLECTION = "_fakeFaceAges";
const FAKE_DEFAULT_AGE = 30;

/**
 * Every comparison the fake runs, `{ op: "search", key }`, so tests can prove a
 * child's face was never compared. Emulator only.
 */
export const FAKE_FACE_CALLS_COLLECTION = "_fakeFaceCalls";

/**
 * Emulator-only fault injection: a doc here keyed by uid,
 * `{ failDeletes: 1, mode }`, fails that guest's next `failDeletes` delete
 * calls. "throw" deletes nothing; "partial" deletes the first half.
 */
export const FAKE_FACE_FAULTS_COLLECTION = "_fakeFaceFaults";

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

export class FakeFaceIndex implements FaceIndex {
  constructor(private readonly db: Firestore) {}

  private async ages(key: string): Promise<number[]> {
    const hint = await this.db.collection(FAKE_FACE_AGES_COLLECTION).doc(key).get();
    const ages: unknown = hint.get("ages");
    return Array.isArray(ages) && ages.length ? ages.map(Number) : [FAKE_DEFAULT_AGE];
  }

  async detect(key: string, jpeg: Buffer): Promise<DetectResult> {
    if (!(await signature(jpeg))) return { adults: [], minorsSkipped: 0 };
    const ages = await this.ages(key);
    const minAge = faceMinAge();
    const adults: FaceBox[] = [];
    let minorsSkipped = 0;
    ages.forEach((age, i) => {
      if (isMinorFace({ Low: age, High: age }, minAge)) {
        minorsSkipped += 1;
        return;
      }
      // Side by side, each a column of the photo.
      adults.push({ left: i / ages.length, top: 0, width: 1 / ages.length, height: 1 });
    });
    return { adults, minorsSkipped };
  }

  async enrol(uid: string, jpeg: Buffer): Promise<EnrolResult | null> {
    const sig = await signature(jpeg);
    if (!sig) return null;
    const [age] = await this.ages(uid);
    const ref = this.db.collection(FAKE_FACES_COLLECTION).doc();
    await ref.set({ uid, signature: sig });
    return { faceId: ref.id, ageRange: { Low: age, High: age } };
  }

  async searchFace(key: string, crop: Buffer, threshold: number): Promise<FaceMatch[] | null> {
    await this.db.collection(FAKE_FACE_CALLS_COLLECTION).add({
      op: "search",
      key,
      at: FieldValue.serverTimestamp(),
    });
    const sig = await signature(crop);
    if (!sig) return null;
    const all = await this.db.collection(FAKE_FACES_COLLECTION).get();
    return all.docs
      .flatMap((doc) => {
        const score = similarity(sig, doc.get("signature") as number[]);
        return score >= threshold
          ? [{ uid: String(doc.get("uid")), faceId: doc.id, similarity: score }]
          : [];
      })
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, MAX_MATCHES_PER_FACE);
  }

  async deleteFaces(faceIds: string[]): Promise<void> {
    if (!faceIds.length) return;
    const refs = faceIds.map((id) => this.db.collection(FAKE_FACES_COLLECTION).doc(id));
    const docs = await this.db.getAll(...refs);
    const fault = await this.takeFault(
      docs.flatMap((doc) => (doc.exists ? [String(doc.get("uid"))] : []))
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

  async listFaces(): Promise<StoredFace[]> {
    const all = await this.db.collection(FAKE_FACES_COLLECTION).get();
    return all.docs.map((doc) => ({
      faceId: doc.id,
      uid: typeof doc.get("uid") === "string" ? (doc.get("uid") as string) : null,
    }));
  }

  async deleteAll(): Promise<void> {
    await this.db.recursiveDelete(this.db.collection(FAKE_FACES_COLLECTION));
  }

  /** Consumes one injected failure for any of these guests, if one is set. */
  private async takeFault(uids: string[]): Promise<"throw" | "partial" | null> {
    for (const uid of new Set(uids)) {
      const ref = this.db.collection(FAKE_FACE_FAULTS_COLLECTION).doc(uid);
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

/** Faces smaller than this (in the working copy) are too small to compare well. */
export const MIN_FACE_PX = 40;

/**
 * Cuts one face out of the working copy, with room around it so the face is
 * whole and clearly the largest in the crop (SearchFacesByImage compares the
 * largest face it finds). Small faces are scaled up so Rekognition can find
 * them; that adds no detail, but it stops a findable face being skipped.
 */
export async function cropFace(
  jpeg: Buffer,
  size: { width: number; height: number },
  box: FaceBox
): Promise<Buffer> {
  const pad = 0.4;
  const x0 = Math.max(0, Math.floor((box.left - box.width * pad) * size.width));
  const y0 = Math.max(0, Math.floor((box.top - box.height * pad) * size.height));
  const x1 = Math.min(size.width, Math.ceil((box.left + box.width * (1 + pad)) * size.width));
  const y1 = Math.min(size.height, Math.ceil((box.top + box.height * (1 + pad)) * size.height));
  const width = Math.max(1, x1 - x0);
  const height = Math.max(1, y1 - y0);
  return sharp(jpeg)
    .extract({ left: x0, top: y0, width, height })
    .resize({ width: 320, height: 320, fit: "outside", withoutEnlargement: false })
    .jpeg({ quality: 90 })
    .toBuffer();
}
