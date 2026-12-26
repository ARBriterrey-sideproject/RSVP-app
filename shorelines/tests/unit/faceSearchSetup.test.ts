import { describe, expect, it } from "vitest";
import * as faceSearch from "../../functions/src/faceSearch";

const KEYS = ["REKOGNITION_ACCESS_KEY_ID", "REKOGNITION_SECRET_ACCESS_KEY"];

const TALKS_TO_REKOGNITION = [
  "scanGalleryFaces",
  "faceSearchHousekeeping",
  "purgeFaceSearchData",
  "acceptFaceSearchConsent",
  "enrolFace",
] as const;

function secretsOf(name: (typeof TALKS_TO_REKOGNITION)[number]): string[] {
  const endpoint = (faceSearch[name] as unknown as {
    __endpoint: { secretEnvironmentVariables?: { key: string }[] };
  }).__endpoint;
  return (endpoint.secretEnvironmentVariables ?? []).map((secret) => secret.key).sort();
}

describe("face search setup", () => {
  // Each of these talks to Rekognition: scanning photos, enrolling a selfie,
  // deleting a withdrawn guest's face, the sweep and the 29 January purge. A
  // function deployed without the keys works in the emulator (which never
  // calls AWS) and fails only when live, and for the deletions that failure
  // would leave a face behind.
  it.each(TALKS_TO_REKOGNITION)("gives %s the Rekognition keys", (name) => {
    expect(secretsOf(name)).toEqual(KEYS);
  });

  it("names the opt-in consent version the client asks for", () => {
    expect(faceSearch.FACE_CONSENT_VERSION).toBe("v3");
  });
});
