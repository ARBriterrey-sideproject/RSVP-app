/**
 * Children's faces are never findable (consent decision D3; India's DPDP Act
 * wants a parent's consent to process a child's data, and the app only
 * collects an adult's).
 *
 * Rekognition can't skip faces at IndexFaces time, so each photo is indexed
 * with age estimates and the faces judged to be under `minAge` are deleted
 * straight afterwards. This is the pure half of that: the decision itself.
 */

export interface AgeRangeLike {
  Low?: number | undefined;
  High?: number | undefined;
}

/** Faces whose estimated age midpoint is below this are not kept. */
export const DEFAULT_FACE_MIN_AGE = 18;

/** `FACE_MIN_AGE` from the environment; anything unusable falls back to 18. */
export function faceMinAge(raw: string | undefined = process.env.FACE_MIN_AGE): number {
  const n = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(n) && n > 0 ? n : DEFAULT_FACE_MIN_AGE;
}

/**
 * Whether a face should be dropped. The midpoint of Rekognition's estimated
 * range, not its lower bound: the ranges are wide (a 16-24 estimate is an
 * adult more often than not) but a 10-18 one is a child.
 *
 * Fails closed: a face with no age estimate at all is treated as a minor,
 * because a missing estimate is not evidence of adulthood.
 */
export function isMinorFace(
  ageRange: AgeRangeLike | null | undefined,
  minAge: number = DEFAULT_FACE_MIN_AGE
): boolean {
  const low = ageRange?.Low;
  const high = ageRange?.High;
  if (typeof low !== "number" && typeof high !== "number") return true;
  const mid = ((typeof low === "number" ? low : (high as number)) + (typeof high === "number" ? high : (low as number))) / 2;
  return mid < minAge;
}
