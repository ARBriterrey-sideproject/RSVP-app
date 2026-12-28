import { describe, expect, it } from "vitest";
import { TERMS_VERSION } from "../../src/lib/terms";
import { adminDb, callFunction, forgedToken, freshUid } from "./env";

/**
 * acceptEventTerms — the server-side record behind the "I accept the terms"
 * toggle on /photos. Anonymous sessions are allowed (photos never asks a guest
 * to verify a number); the version must be the one the build ships.
 */

const ANON = { firebase: { sign_in_provider: "anonymous", identities: {} } };

describe("acceptEventTerms", () => {
  it("refuses an unauthenticated caller", async () => {
    const res = await callFunction("acceptEventTerms", { version: 1 });
    expect(res.status).toBe(401);
    expect(res.error?.status).toBe("UNAUTHENTICATED");
  });

  it("accepts exactly the version the client ships (the two constants agree)", async () => {
    const uid = freshUid("terms");
    const res = await callFunction("acceptEventTerms", { version: TERMS_VERSION }, forgedToken(uid, ANON));
    expect(res.status).toBe(200);
    await adminDb().collection("termsAcceptances").doc(uid).delete();
  });

  it("records {version, acceptedAt} for an anonymous session", async () => {
    const uid = freshUid("terms");
    const res = await callFunction("acceptEventTerms", { version: 1 }, forgedToken(uid, ANON));
    expect(res.status).toBe(200);
    expect(res.result).toEqual({ ok: true });

    const doc = await adminDb().collection("termsAcceptances").doc(uid).get();
    expect(doc.exists).toBe(true);
    expect(doc.get("version")).toBe(1);
    expect(doc.get("acceptedAt")).toBeTruthy();
    await doc.ref.delete();
  });

  it("is idempotent: a second call succeeds and keeps one document", async () => {
    const uid = freshUid("terms");
    const token = forgedToken(uid, ANON);
    const first = await callFunction("acceptEventTerms", { version: 1 }, token);
    const second = await callFunction("acceptEventTerms", { version: 1 }, token);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.result).toEqual({ ok: true });

    const doc = await adminDb().collection("termsAcceptances").doc(uid).get();
    expect(doc.get("version")).toBe(1);
    await doc.ref.delete();
  });

  it("rejects a version other than the one the build ships", async () => {
    const uid = freshUid("terms");
    const res = await callFunction("acceptEventTerms", { version: 99 }, forgedToken(uid, ANON));
    expect(res.status).toBe(400);
    expect(res.error?.status).toBe("INVALID_ARGUMENT");
    const doc = await adminDb().collection("termsAcceptances").doc(uid).get();
    expect(doc.exists).toBe(false);
  });

  it("rejects a missing or non-numeric version", async () => {
    const uid = freshUid("terms");
    for (const data of [{}, { version: "1" }, null]) {
      const res = await callFunction("acceptEventTerms", data, forgedToken(uid, ANON));
      expect(res.error?.status).toBe("INVALID_ARGUMENT");
    }
  });
});
