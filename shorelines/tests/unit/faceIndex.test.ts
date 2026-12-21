import { describe, expect, it } from "vitest";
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

const face = (id: string, low: number | null, high: number | null) => ({
  Face: { FaceId: id, Confidence: 99 },
  FaceDetail: low == null || high == null ? {} : { AgeRange: { Low: low, High: high } },
});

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

describe("RekognitionFaceIndex.index", () => {
  const reply =
    (records: unknown[], onDelete: Reply): Reply =>
    (command) =>
      command.constructor.name === "IndexFacesCommand" ? { FaceRecords: records } : onDelete(command);

  it("keeps adults, deletes children, and treats a face with no age estimate as a child", async () => {
    const { index, calls } = indexWith(
      reply([face("adult", 28, 36), face("child", 4, 9), face("unknown", null, null)], (command) => ({
        DeletedFaces: command.input.FaceIds,
      }))
    );
    const result = await index.index("photo-1", Buffer.from("x"));
    expect(result.faces.map((f) => f.faceId)).toEqual(["adult"]);
    expect(result.minorsSkipped).toBe(2);
    const deletion = calls.find((c) => c.constructor.name === "DeleteFacesCommand")!;
    expect(deletion.input.FaceIds).toEqual(["child", "unknown"]);
  });

  it("when a child's face can't be deleted, hands back that id and the adults' for the queue", async () => {
    const { index } = indexWith(
      reply([face("adult", 30, 40), face("kid-1", 5, 8), face("kid-2", 6, 9)], () => ({
        DeletedFaces: ["kid-1"],
        UnsuccessfulFaceDeletions: [{ FaceId: "kid-2", Reasons: ["PROVISIONED_THROUGHPUT_EXCEEDED"] }],
      }))
    );
    const error = (await index.index("photo-1", Buffer.from("x")).catch((e) => e)) as FaceDeletionError;
    expect(error).toBeInstanceOf(FaceDeletionError);
    expect([...error.pendingFaceIds].sort()).toEqual(["adult", "kid-2"]);
  });
});

describe("RekognitionFaceIndex.search", () => {
  it("returns the matched face id alongside the photo, and skips matches missing either", async () => {
    const { index } = indexWith(() => ({
      FaceMatches: [
        { Similarity: 97, Face: { FaceId: "f1", ExternalImageId: "photo-1" } },
        { Similarity: 91, Face: { ExternalImageId: "photo-2" } },
        { Similarity: 90, Face: { FaceId: "f3" } },
      ],
    }));
    expect(await index.search(Buffer.from("x"), 80)).toEqual([
      { photoId: "photo-1", faceId: "f1", similarity: 97 },
    ]);
  });
});
