import { describe, expect, it } from "vitest";
import { FEEDBACK_COMMENT_MAX } from "../../src/lib/feedback";
import { adminDb, callFunction, forgedToken, freshUid } from "./env";

/**
 * submitFeedback: the only write path into `feedback`. Guests no longer sign
 * in, so an anonymous session has to be enough.
 */

const ANON = { firebase: { sign_in_provider: "anonymous", identities: {} } };
const entry = (uid: string) => adminDb().collection("feedback").doc(uid);

describe("submitFeedback", () => {
  it("refuses an unauthenticated caller", async () => {
    const res = await callFunction("submitFeedback", { rating: 5 });
    expect(res.status).toBe(401);
  });

  it("refuses a photographer", async () => {
    const uid = freshUid("feedback");
    const res = await callFunction("submitFeedback", { rating: 5 }, forgedToken(uid, { role: "photographer" }));
    expect(res.status).toBe(403);
    expect((await entry(uid).get()).exists).toBe(false);
  });

  it("saves a rating and a trimmed comment from an anonymous session", async () => {
    const uid = freshUid("feedback");
    const res = await callFunction(
      "submitFeedback",
      { rating: 4, comment: "  Loved the photos  ", ownerUid: "someone-else" },
      forgedToken(uid, ANON)
    );
    expect(res.status).toBe(200);
    const doc = await entry(uid).get();
    expect(doc.get("rating")).toBe(4);
    expect(doc.get("comment")).toBe("Loved the photos");
    expect(doc.get("ownerUid")).toBe(uid);
    expect(doc.get("createdAt")).toBeTruthy();
    await doc.ref.delete();
  });

  it("edits the first answer when sent again, keeping when it was first sent", async () => {
    const uid = freshUid("feedback");
    const token = forgedToken(uid, ANON);
    await callFunction("submitFeedback", { rating: 2, comment: "Slow" }, token);
    const first = await entry(uid).get();
    const res = await callFunction("submitFeedback", { rating: 5 }, token);
    expect(res.status).toBe(200);
    const second = await entry(uid).get();
    expect(second.get("rating")).toBe(5);
    expect(second.get("comment")).toBeNull();
    expect(second.get("createdAt").isEqual(first.get("createdAt"))).toBe(true);
    await second.ref.delete();
  });

  it.each([undefined, null, 0, 6, 3.5, "5"])("refuses a rating of %s", async (rating) => {
    const uid = freshUid("feedback");
    const res = await callFunction("submitFeedback", { rating }, forgedToken(uid, ANON));
    expect(res.status).toBe(400);
    expect((await entry(uid).get()).exists).toBe(false);
  });

  it("takes a comment at the limit the form allows and refuses one past it", async () => {
    const uid = freshUid("feedback");
    const token = forgedToken(uid, ANON);
    const over = await callFunction("submitFeedback", { rating: 3, comment: "a".repeat(FEEDBACK_COMMENT_MAX + 1) }, token);
    expect(over.status).toBe(400);
    const at = await callFunction("submitFeedback", { rating: 3, comment: "a".repeat(FEEDBACK_COMMENT_MAX) }, token);
    expect(at.status).toBe(200);
    await entry(uid).delete();
  });
});
