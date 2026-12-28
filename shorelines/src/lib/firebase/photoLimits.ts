import { doc, onSnapshot } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { getFirebase } from "./client";

export interface PhotoLimits {
  maxPerUploader: number;
  maxOriginalMb: number;
  maxOfficialMb: number;
}

/** Mirrors functions/src/cameraRelay.ts. The MB ceilings are hard: storage.rules cap a guest upload at 25 MB, the relay's body at ~32 MB. */
export const PHOTO_LIMITS_DEFAULTS: PhotoLimits = {
  maxPerUploader: 500,
  maxOriginalMb: 25,
  maxOfficialMb: 30,
};
export const PHOTO_LIMITS_CEILING: PhotoLimits = {
  maxPerUploader: 5000,
  maxOriginalMb: 25,
  maxOfficialMb: 30,
};

function pick(v: unknown, max: number, dflt: number): number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= max ? v : dflt;
}

export function subscribePhotoLimits(
  onData: (limits: PhotoLimits) => void,
  onError: (error: Error) => void,
): () => void {
  const { db } = getFirebase();
  return onSnapshot(
    doc(db, "config", "photoLimits"),
    (snap) => {
      const d = snap.data() ?? {};
      onData({
        maxPerUploader: pick(d.maxPerUploader, PHOTO_LIMITS_CEILING.maxPerUploader, PHOTO_LIMITS_DEFAULTS.maxPerUploader),
        maxOriginalMb: pick(d.maxOriginalMb, PHOTO_LIMITS_CEILING.maxOriginalMb, PHOTO_LIMITS_DEFAULTS.maxOriginalMb),
        maxOfficialMb: pick(d.maxOfficialMb, PHOTO_LIMITS_CEILING.maxOfficialMb, PHOTO_LIMITS_DEFAULTS.maxOfficialMb),
      });
    },
    onError,
  );
}

export async function updatePhotoLimits(update: Partial<PhotoLimits>): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable<Partial<PhotoLimits>, { ok: boolean }>(functions, "updatePhotoLimits")(update);
}
