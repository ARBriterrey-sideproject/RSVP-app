import { describe, expect, it } from "vitest";
import { InvalidParameterException } from "../../functions/node_modules/@aws-sdk/client-rekognition";
import { FaceDeletionError, RekognitionFaceIndex } from "../../functions/src/faceIndex";

/**
 * RekognitionFaceIndex against a scripted stand-in for the AWS client: what
 * matters here is how it reads DeleteFaces' answer, because a 200 with
 * UnsuccessfulFaceDeletions used to look like success.
 */

type Command = { constructor: { name: string }; input: Record<string, unknown> };
type Reply = (command: Command) => unknown;

function indexWith(reply: Reply) {
  const calls: Command[] = [];
  const client = {
    send: async (command: Command) => {
      calls.push(command);
      return reply(command);
    },
  };
  const index = new RekognitionFaceIndex(
    "col",
    { region: "ap-south-1", accessKeyId: "x", secretAccessKey: "y" },
    client as never
  );
  return { index, calls };
}

describe("RekognitionFaceIndex.deleteFaces", () => {
  it("resolves when every face is reported deleted", async () => {
    const { index } = indexWith(() => ({ DeletedFaces: ["a", "b"], UnsuccessfulFaceDeletions: [] }));
    await expect(index.deleteFaces(["a", "b"])).resolves.toBeUndefined();
  });

  it("counts a face that is already gone as deleted", async () => {
    const { index } = indexWith(() => ({
      DeletedFaces: ["a"],
      UnsuccessfulFaceDeletions: [{ FaceId: "b", Reasons: ["FACE_NOT_FOUND"] }],
    }));
    await expect(index.deleteFaces(["a", "b"])).resolves.toBeUndefined();
  });

  it("throws, naming the refused ids, when the response lists UnsuccessfulFaceDeletions", async () => {
    const { index } = indexWith(() => ({
      DeletedFaces: ["a"],
      UnsuccessfulFaceDeletions: [{ FaceId: "b", Reasons: ["ASSOCIATED_TO_AN_EXISTING_USER"] }],
    }));
    const error = await index.deleteFaces(["a", "b"]).catch((e) => e);
    expect(error).toBeInstanceOf(FaceDeletionError);
    expect((error as FaceDeletionError).pendingFaceIds).toEqual(["b"]);
  });

  it("throws when the count doesn't add up, even with nothing listed as refused", async () => {
    const { index } = indexWith(() => ({ DeletedFaces: ["a"] }));
    const error = await index.deleteFaces(["a", "b", "c"]).catch((e) => e);
    expect(error).toBeInstanceOf(FaceDeletionError);
    expect((error as FaceDeletionError).pendingFaceIds).toEqual(["b", "c"]);
  });

  it("throws with every id of a batch the call rejected, keeping the cause", async () => {
    const boom = new Error("throttled");
    const { index } = indexWith(() => {
      throw boom;
    });
    const error = (await index.deleteFaces(["a", "b"]).catch((e) => e)) as FaceDeletionError;
    expect(error.pendingFaceIds).toEqual(["a", "b"]);
    expect(error.cause).toBe(boom);
  });
});

describe("RekognitionFaceIndex.detect", () => {
  const detail = (low: number | null, high: number | null, box = true) => ({
    ...(box ? { BoundingBox: { Left: 0.1, Top: 0.2, Width: 0.3, Height: 0.4 } } : {}),
    ...(low == null || high == null ? {} : { AgeRange: { Low: low, High: high } }),
  });

  it("asks for ages, keeps adults' boxes only, and treats a face with no age estimate as a child", async () => {
    const { index, calls } = indexWith(() => ({
      FaceDetails: [detail(28, 36), detail(4, 9), detail(null, null), detail(30, 40, false)],
    }));
    const result = await index.detect("photo-1", Buffer.from("x"));
    expect(result.adults).toEqual([{ left: 0.1, top: 0.2, width: 0.3, height: 0.4 }]);
    expect(result.minorsSkipped).toBe(2);
    // Detection only: nothing is stored, so there is nothing to delete.
    expect(calls.map((c) => c.constructor.name)).toEqual(["DetectFacesCommand"]);
    expect(calls[0].input.Attributes).toEqual(["AGE_RANGE"]);
    expect(calls[0].input).not.toHaveProperty("CollectionId");
  });
});

describe("RekognitionFaceIndex.enrol", () => {
  it("stores one face under the guest's uid and reports its estimated age", async () => {
    const { index, calls } = indexWith(() => ({
      FaceRecords: [{ Face: { FaceId: "f1" }, FaceDetail: { AgeRange: { Low: 25, High: 31 } } }],
    }));
    expect(await index.enrol("guest-1", Buffer.from("x"))).toEqual({
      faceId: "f1",
      ageRange: { Low: 25, High: 31 },
    });
    expect(calls[0].constructor.name).toBe("IndexFacesCommand");
    expect(calls[0].input).toMatchObject({
      CollectionId: "col",
      ExternalImageId: "guest-1",
      MaxFaces: 1,
      DetectionAttributes: ["AGE_RANGE"],
    });
  });

  it("returns null when the selfie has no usable face", async () => {
    const { index } = indexWith(() => ({ FaceRecords: [] }));
    expect(await index.enrol("guest-1", Buffer.from("x"))).toBeNull();
  });
});

describe("RekognitionFaceIndex.searchFace", () => {
  it("returns the matched guest and face, and skips matches missing either", async () => {
    const { index, calls } = indexWith(() => ({
      FaceMatches: [
        { Similarity: 97, Face: { FaceId: "f1", ExternalImageId: "guest-1" } },
        { Similarity: 91, Face: { ExternalImageId: "guest-2" } },
        { Similarity: 90, Face: { FaceId: "f3" } },
      ],
    }));
    expect(await index.searchFace("photo-1", Buffer.from("x"), 80)).toEqual([
      { uid: "guest-1", faceId: "f1", similarity: 97 },
    ]);
    expect(calls[0].input).toMatchObject({ CollectionId: "col", FaceMatchThreshold: 80 });
  });

  it("reads Rekognition's 'no face in that image' as no comparison, and rethrows anything else", async () => {
    const noFace = indexWith(() => {
      throw new InvalidParameterException({ message: "no face", $metadata: {} });
    });
    expect(await noFace.index.searchFace("photo-1", Buffer.from("x"), 80)).toBeNull();
    const boom = new Error("throttled");
    const failing = indexWith(() => {
      throw boom;
    });
    await expect(failing.index.searchFace("photo-1", Buffer.from("x"), 80)).rejects.toBe(boom);
  });
});

describe("RekognitionFaceIndex.listFaces", () => {
  it("pages through the whole collection, with each face's guest", async () => {
    const { index } = indexWith((command) =>
      command.input.NextToken
        ? { Faces: [{ FaceId: "f3", ExternalImageId: "guest-3" }] }
        : {
            Faces: [{ FaceId: "f1", ExternalImageId: "guest-1" }, { FaceId: "f2" }],
            NextToken: "more",
          }
    );
    expect(await index.listFaces()).toEqual([
      { faceId: "f1", uid: "guest-1" },
      { faceId: "f2", uid: null },
      { faceId: "f3", uid: "guest-3" },
    ]);
  });
});

describe("RekognitionFaceIndex.deleteAll", () => {
  it("empties the collection face by face, needing no collection-admin rights", async () => {
    const { index, calls } = indexWith((command) =>
      command.constructor.name === "ListFacesCommand"
        ? { Faces: [{ FaceId: "f1", ExternalImageId: "guest-1" }, { FaceId: "f2" }] }
        : { DeletedFaces: command.input.FaceIds }
    );
    await index.deleteAll();
    expect(calls.map((c) => c.constructor.name)).toEqual(["ListFacesCommand", "DeleteFacesCommand"]);
    expect(calls[1].input.FaceIds).toEqual(["f1", "f2"]);
  });
});
