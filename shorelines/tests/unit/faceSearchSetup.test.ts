import { describe, expect, it } from "vitest";
import * as faceSearch from "../../functions/src/faceSearch";

const KEYS = ["REKOGNITION_ACCESS_KEY_ID", "REKOGNITION_SECRET_ACCESS_KEY"];

function secretsOf(name: "indexGalleryFaces" | "backfillGalleryFaces" | "findMyPhotos"): string[] {
  const endpoint = (faceSearch[name] as unknown as {
    __endpoint: { secretEnvironmentVariables?: { key: string }[] };
  }).__endpoint;
  return (endpoint.secretEnvironmentVariables ?? []).map((secret) => secret.key).sort();
}

describe("face search setup", () => {
  // Each of these talks to Rekognition. A function deployed without the keys
  // works in the emulator (which never calls AWS) and fails only when live.
  it.each(["indexGalleryFaces", "backfillGalleryFaces", "findMyPhotos"] as const)(
    "gives %s the Rekognition keys",
    (name) => {
      expect(secretsOf(name)).toEqual(KEYS);
    }
  );
});
