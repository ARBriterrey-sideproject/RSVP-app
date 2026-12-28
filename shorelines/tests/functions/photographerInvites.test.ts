import { afterEach, describe, expect, it } from "vitest";
import { adminAuth, adminDb, callFunction, forgedToken, freshUid } from "./env";

const admin = forgedToken("invite-admin", { role: "admin", email: "maker@example.com" });
const refs = new Set<string>();
const users: string[] = [];
function track(path: string) {
  refs.add(path);
  return adminDb().doc(path);
}
afterEach(async () => {
  await Promise.all([...refs].map((path) => adminDb().doc(path).delete()));
  refs.clear();
  await Promise.all(users.splice(0).map((uid) => adminAuth().deleteUser(uid)));
});
async function person() {
  const email = freshUid("photo") + "@example.com";
  const { uid } = await adminAuth().createUser({ email, emailVerified: true });
  users.push(uid);
  const identity = "email:" + email;
  const token = forgedToken(uid, { email, email_verified: true });
  return { uid, email, identity, token, row: track("staffAccess/" + identity) };
}
type Invite = { inviteId: string; token: string; camera: string; expiresAt: string };
async function invite(camera = "blue") {
  const res = await callFunction<Invite>("createPhotographerInvite", { camera }, admin);
  expect(res.status).toBe(200);
  const data = res.result!;
  return { ...data, ref: track("photographerInvites/" + data.inviteId) };
}
const claim = (token: string, user: string) =>
  callFunction("claimPhotographerInvite", { token }, user);
const decide = (identity: string, role: string | null, cameras: string[] = []) =>
  callFunction("decideStaffAccess", { identity, role, cameras }, admin);
async function make(user: string, camera = "blue", manual = false) {
  const result = await callFunction<{ keyId: string; key: string }>(
    manual ? "createRelayKey" : "createMyRelayKey",
    { camera, photographer: camera },
    user,
  );
  expect(result.status).toBe(200);
  return { ...result.result!, ref: track("relayKeys/" + result.result!.keyId) };
}
describe("photographer invites", { timeout: 30000 }, () => {
  it("restricts administration and validates camera names", async () => {
    for (const name of [
      "createPhotographerInvite",
      "listPhotographerInvites",
      "revokePhotographerInvite",
    ]) {
      expect(
        (await callFunction(name, {}, forgedToken("other", { role: "couple" }))).error?.status,
      ).toBe("PERMISSION_DENIED");
    }
    expect(
      (await callFunction("createPhotographerInvite", { camera: "bad/name" }, admin)).error?.status,
    ).toBe("INVALID_ARGUMENT");
  });
  it("returns the secret once, verifies identity and supports safe retries", async () => {
    const a = await person(),
      b = await person(),
      link = await invite();
    expect(link.token).toMatch(/^[A-Za-z0-9]{20}_[a-f0-9]{64}$/);
    const stored = (await link.ref.get()).data()!;
    expect(JSON.stringify(stored)).not.toContain(link.token.split("_")[1]);
    expect(stored.codeHash).toMatch(/^[a-f0-9]{64}$/);
    for (const auth of [
      forgedToken("anon", { firebase: { sign_in_provider: "anonymous" } }),
      forgedToken(a.uid, { email: a.email, email_verified: false }),
    ]) {
      expect((await claim(link.token, auth)).error?.status).toBe("FAILED_PRECONDITION");
    }
    await a.row.set({ status: "pending", requestedAt: new Date(1000) });
    expect((await claim(link.token, a.token)).result).toEqual({
      camera: "blue",
      cameras: ["blue"],
    });
    const row = await a.row.get();
    expect(row.data()).toMatchObject({
      status: "approved",
      role: "photographer",
      uid: a.uid,
      cameras: ["blue"],
      decidedBy: "invite-admin",
    });
    expect(row.get("requestedAt").toMillis()).toBe(1000);
    expect((await adminAuth().getUser(a.uid)).customClaims).toEqual({
      role: "photographer",
      cameras: ["blue"],
    });
    expect((await claim(link.token, a.token)).status).toBe(200);
    const invalid = (await claim("garbage", b.token)).error;
    expect(invalid).toBeDefined();
    expect((await claim(link.token, b.token)).error).toEqual(invalid);
    const list = (
      await callFunction<{ invites: Record<string, unknown>[] }>(
        "listPhotographerInvites",
        {},
        admin,
      )
    ).result!.invites;
    expect(list.find((i) => i.inviteId === link.inviteId)).toMatchObject({
      state: "claimed",
      claimedByIdentity: a.identity,
    });
    expect(JSON.stringify(list)).not.toContain(stored.codeHash);
    expect(JSON.stringify(list)).not.toContain(link.token);
    await decide(a.identity, null);
    expect((await claim(link.token, a.token)).error).toEqual(invalid);
  });
  it("hides invalid, unknown, expired and revoked states", async () => {
    const a = await person(),
      link = await invite(),
      expired = await invite();
    await expired.ref.update({ expiresAt: new Date(0) });
    for (let i = 0; i < 2; i++)
      expect(
        (await callFunction("revokePhotographerInvite", { inviteId: link.inviteId }, admin)).status,
      ).toBe(200);
    const bad = (await claim("bad", a.token)).error;
    expect(bad).toBeDefined();
    for (const token of [link.token, expired.token, "a".repeat(20) + "_" + "0".repeat(64)])
      expect((await claim(token, a.token)).error).toEqual(bad);
  });
  it("has one winner under contention", async () => {
    const link = await invite(),
      a = await person(),
      b = await person();
    const results = await Promise.all([a, b].map((p) => claim(link.token, p.token)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect((await Promise.all([a.row.get(), b.row.get()])).filter((r) => r.exists)).toHaveLength(1);
  });
  it("preserves other roles, pinned accounts, denials and the camera cap", async () => {
    const link = await invite(),
      a = await person();
    const pinned = forgedToken("fixed", { email: "coordinator@example.com", email_verified: true });
    expect((await claim(link.token, pinned)).error?.status).toBe("FAILED_PRECONDITION");
    for (const data of [
      { status: "approved", role: "admin" },
      { status: "denied", role: null },
      {
        status: "approved",
        role: "photographer",
        cameras: Array.from({ length: 10 }, (_, i) => String(i)),
      },
    ]) {
      await a.row.set(data);
      expect((await claim(link.token, a.token)).error).toBeDefined();
      expect((await a.row.get()).data()).toEqual(data);
      expect((await link.ref.get()).get("claimedAt")).toBeNull();
    }
  });
  it("accepts a verified phone and revokes its key on denial", async () => {
    const phone = "+9198" + String(Math.floor(Math.random() * 1e8)).padStart(8, "0");
    const { uid } = await adminAuth().createUser({ phoneNumber: phone });
    users.push(uid);
    const row = track("staffAccess/phone:" + phone);
    const token = forgedToken(uid, { phone_number: phone });
    const link = await invite();
    expect((await claim(link.token, token)).status).toBe(200);
    expect((await row.get()).data()).toMatchObject({
      kind: "phone",
      value: phone,
      role: "photographer",
    });
    const key = await make(token);
    await callFunction("revokePhotographerInvite", { inviteId: link.inviteId }, admin);
    expect((await row.get()).get("status")).toBe("approved");
    expect((await decide("phone:" + phone, null)).status).toBe(200);
    expect((await key.ref.get()).get("revokedAt")).toBeTruthy();
  });

  it("caps open invites and active keys, allowing replacement at capacity", async () => {
    const a = await person();
    expect((await claim((await invite()).token, a.token)).status).toBe(200);
    const own = await make(a.token);
    const batch = adminDb().batch();
    const keys = await adminDb().collection("relayKeys").where("revokedAt", "==", null).get();
    for (let i = keys.size; i < 50; i++) {
      batch.set(track(adminDb().collection("relayKeys").doc().path), {
        revokedAt: null,
        photographer: "other",
      });
    }
    for (let i = 0; i < 50; i++) {
      batch.set(track(adminDb().collection("photographerInvites").doc().path), {
        claimedAt: null,
        revokedAt: null,
        expiresAt: new Date(Date.now() + 60000),
      });
    }
    await batch.commit();
    expect(
      (await callFunction("createPhotographerInvite", { camera: "red" }, admin)).error?.status,
    ).toBe("RESOURCE_EXHAUSTED");
    await a.row.update({ cameras: ["blue", "green"] });
    expect(
      (await callFunction("createMyRelayKey", { camera: "green" }, a.token)).error,
    ).toBeDefined();
    await make(a.token);
    expect((await own.ref.get()).get("revokedAt")).toBeTruthy();
  });

  it("checks current assignments even with stale claims", async () => {
    const a = await person();
    for (const fn of ["getMyCameraSetup", "createMyRelayKey"]) {
      expect((await callFunction(fn, { camera: "blue" }, a.token)).error?.status).toBe(
        "PERMISSION_DENIED",
      );
    }
    for (const role of [null, "coordinator", "photographer"]) {
      await a.row.set({
        role,
        status: role === "coordinator" ? "approved" : "denied",
        cameras: ["blue"],
      });
      const token = forgedToken(a.uid, {
        email: a.email,
        email_verified: true,
        role,
        cameras: ["blue"],
      });
      for (const fn of ["getMyCameraSetup", "createMyRelayKey"])
        expect((await callFunction(fn, { camera: "blue" }, token)).error?.status).toBe(
          "PERMISSION_DENIED",
        );
    }
  });
  it("adds a camera, rotates only own keys, and stops uploads on removal", async () => {
    const a = await person();
    for (const camera of ["blue", "green"])
      expect((await claim((await invite(camera)).token, a.token)).status).toBe(200);
    expect((await a.row.get()).get("cameras")).toEqual(["blue", "green"]);
    expect((await callFunction("createMyRelayKey", { camera: "red" }, a.token)).error?.status).toBe(
      "PERMISSION_DENIED",
    );
    const manual = await make(admin, "blue", true),
      old = await make(a.token),
      current = await make(a.token),
      green = await make(a.token, "green");
    const setup = async () =>
      (
        await callFunction<{
          relayUrl: string;
          cameras: { key: { keyId: string; lastUsedAt: string } }[];
        }>("getMyCameraSetup", {}, a.token)
      ).result!;
    const { relayUrl, cameras } = await setup();
    expect(cameras[0].key.keyId).toBe(current.keyId);
    for (const [key, status] of [
      [old.key, 401],
      [current.key, 200],
    ] as const) {
      expect(
        (await fetch(relayUrl + "/health", { headers: { Authorization: "Bearer " + key } })).status,
      ).toBe(status);
    }
    expect((await setup()).cameras[0].key.lastUsedAt).toBeTruthy();
    expect((await decide(a.identity, "photographer", ["green"])).status).toBe(200);
    expect((await current.ref.get()).get("revokedAt")).toBeTruthy();
    expect((await green.ref.get()).get("revokedAt")).toBeNull();
    await decide(a.identity, "dj");
    expect((await green.ref.get()).get("revokedAt")).toBeTruthy();
    expect((await manual.ref.get()).get("revokedAt")).toBeNull();
  });
});
