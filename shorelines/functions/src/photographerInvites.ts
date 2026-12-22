import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { getAuth } from "firebase-admin/auth";
import {
  FieldValue,
  Timestamp,
  type DocumentSnapshot,
  type Transaction,
} from "firebase-admin/firestore";
import { HttpsError, onCall, type CallableRequest } from "firebase-functions/v2/https";
import {
  CAMERA_SLUG,
  ENFORCE_APP_CHECK,
  MAX_CAMERAS_PER_ACCOUNT,
  RANK,
  REGION,
  assert,
  claimsFor,
  db,
  rankOf,
  rosterIdentity,
} from "./shared";
import { envRosterRole, normaliseCameras, verifiedStaffIdentity } from "./staffIdentity";
import { RELAY_KEYS, issueRelayKey } from "./relayKeys";

const options = { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK };
const rosterOptions = { ...options, secrets: ["STAFF_ROSTER", "STAFF_PHONE_ROSTER"] };
const invites = db.collection("photographerInvites");
const keys = db.collection(RELAY_KEYS);
const stamp = () => FieldValue.serverTimestamp();
const digest = (code: string) => createHash("sha256").update(code).digest();
const iso = (value: unknown) => (value instanceof Timestamp ? value.toDate().toISOString() : null);

function admin(auth: CallableRequest["auth"]) {
  if (!auth || rankOf(auth.token.role) < RANK.admin)
    throw new HttpsError("permission-denied", "Only an admin can manage photographer invites.");
  return auth;
}
function state(doc: DocumentSnapshot, now: number) {
  if (doc.get("revokedAt")) return "revoked";
  if (doc.get("claimedAt")) return "claimed";
  const expiry = doc.get("expiresAt");
  return expiry instanceof Timestamp && expiry.toMillis() > now ? "open" : "expired";
}

export const createPhotographerInvite = onCall(rosterOptions, async (request) => {
  const auth = admin(request.auth);
  const camera = request.data?.camera;
  assert(
    typeof camera === "string" && CAMERA_SLUG.test(camera),
    "Use 1 to 32 lowercase letters, digits or hyphens.",
  );
  const ref = invites.doc();
  const code = randomBytes(32).toString("hex");
  const expiresAt = Timestamp.fromMillis(Date.now() + 7 * 86400000);
  await db.runTransaction(async (tx) => {
    // Serialize creators so two transactions cannot both take the last slot.
    const guard = db.doc("issuanceLocks/photographerInvites");
    await tx.get(guard);
    const candidates = await tx.get(invites.where("claimedAt", "==", null));
    const now = Date.now();
    if (candidates.docs.filter((doc) => state(doc, now) === "open").length >= 50)
      throw new HttpsError(
        "resource-exhausted",
        "Revoke an open invite first. You can have up to 50.",
      );
    tx.set(guard, { updatedAt: stamp() });
    tx.create(ref, {
      camera,
      codeHash: digest(code).toString("hex"),
      createdAt: stamp(),
      createdBy: auth.uid,
      createdByIdentity: rosterIdentity(auth),
      expiresAt,
      revokedAt: null,
      revokedBy: null,
      claimedAt: null,
      claimedByUid: null,
      claimedByIdentity: null,
    });
  });
  return { inviteId: ref.id, camera, token: ref.id + "_" + code, expiresAt: iso(expiresAt) };
});

export const listPhotographerInvites = onCall(options, async (request) => {
  admin(request.auth);
  // The admin history in listRelayKeys is limited to the latest 200 rows.
  // Include even older active cameras for collision warnings and staff suggestions.
  const [snap, active] = await Promise.all([
    invites.orderBy("createdAt", "desc").get(),
    keys.where("revokedAt", "==", null).select("photographer").get(),
  ]);
  const now = Date.now();
  return {
    activeCameras: [...new Set(active.docs.map((doc) => doc.get("photographer")))],
    invites: snap.docs.map((doc) => ({
      inviteId: doc.id,
      camera: doc.get("camera"),
      createdAt: iso(doc.get("createdAt")),
      expiresAt: iso(doc.get("expiresAt")),
      state: state(doc, now),
      claimedByIdentity: doc.get("claimedByIdentity"),
    })),
  };
});

export const revokePhotographerInvite = onCall(options, async (request) => {
  const auth = admin(request.auth);
  const inviteId = request.data?.inviteId;
  assert(typeof inviteId === "string" && /^[A-Za-z0-9]{20}$/.test(inviteId), "Invalid invite id.");
  await db.runTransaction(async (tx) => {
    const doc = await tx.get(invites.doc(inviteId));
    if (!doc.exists) throw new HttpsError("not-found", "No such invite.");
    // Revoking a claimed link never removes the person's access. Use Staff access for that.
    if (!doc.get("revokedAt")) tx.update(doc.ref, { revokedAt: stamp(), revokedBy: auth.uid });
  });
  return { ok: true };
});

function invalid(): never {
  throw new HttpsError(
    "not-found",
    "This invite is no longer available. Ask the organisers for a new link.",
  );
}
function account(auth: CallableRequest["auth"]) {
  const verified = verifiedStaffIdentity(auth);
  if (verified.auth.token.firebase?.sign_in_provider === "anonymous")
    throw new HttpsError("failed-precondition", "Sign in with your email or phone.");
  // syncRole uses the phone roster first on a linked account. Write the
  // same row it will see on the mandatory refresh after claiming.
  return {
    ...verified,
    identity: verified.phone ? "phone:" + verified.phone : verified.identity,
  };
}

export const claimPhotographerInvite = onCall(rosterOptions, async (request) => {
  const { auth, identity, email, phone } = account(request.auth);
  const token = request.data?.token;
  const match = typeof token === "string" && /^([A-Za-z0-9]{20})_([a-f0-9]{64})$/.exec(token);
  if (!match) invalid();
  const ref = invites.doc(match[1]);
  const staff = db.collection("staffAccess").doc(identity);
  const result = await db.runTransaction(async (tx) => {
    const link = await tx.get(ref);
    const hash = link.get("codeHash");
    if (
      typeof hash !== "string" ||
      !/^[a-f0-9]{64}$/.test(hash) ||
      !timingSafeEqual(digest(match[2]), Buffer.from(hash, "hex"))
    )
      invalid();
    const camera = link.get("camera") as string;
    const claimed = !!link.get("claimedAt");
    if (
      link.get("revokedAt") ||
      !(link.get("expiresAt") instanceof Timestamp) ||
      link.get("expiresAt").toMillis() <= Date.now() ||
      (claimed && link.get("claimedByIdentity") !== identity)
    )
      invalid();
    const row = await tx.get(staff);
    const linkedEmail = phone && email ? "email:" + email : null;
    const linkedRow = linkedEmail
      ? await tx.get(db.collection("staffAccess").doc(linkedEmail))
      : null;
    const approved = row.get("status") === "approved";
    const cameras = approved ? normaliseCameras(row.get("cameras")) : [];
    if (claimed && (!approved || row.get("role") !== "photographer" || !cameras.includes(camera)))
      invalid();
    if (
      envRosterRole(identity) ||
      (linkedEmail && envRosterRole(linkedEmail)) ||
      (linkedRow?.get("status") === "approved" && linkedRow.get("role") !== "photographer") ||
      (approved && row.get("role") !== "photographer")
    )
      throw new HttpsError(
        "failed-precondition",
        "This account already has another role here. Sign in with a different email or phone.",
      );
    if (row.get("status") === "denied" || linkedRow?.get("status") === "denied")
      throw new HttpsError(
        "failed-precondition",
        "Access was denied. Ask an admin to approve you in Staff access.",
      );
    if (claimed) return { camera, cameras };
    if (!cameras.includes(camera)) cameras.push(camera);
    if (cameras.length > MAX_CAMERAS_PER_ACCOUNT)
      throw new HttpsError(
        "failed-precondition",
        "This account has reached its camera limit. Ask an admin for help.",
      );
    tx.set(staff, {
      kind: phone ? "phone" : "email",
      value: phone || email,
      status: "approved",
      role: "photographer",
      cameras,
      displayName:
        String(auth.token.name ?? "")
          .trim()
          .slice(0, 80) ||
        row.get("displayName") ||
        null,
      uid: auth.uid,
      requestedAt: row.get("requestedAt") ?? stamp(),
      decidedAt: stamp(),
      decidedBy: link.get("createdBy"),
      decidedByIdentity: link.get("createdByIdentity"),
    });
    tx.update(ref, { claimedAt: stamp(), claimedByUid: auth.uid, claimedByIdentity: identity });
    return { camera, cameras };
  });
  await getAuth().setCustomUserClaims(auth.uid, claimsFor("photographer", result.cameras));
  return result;
});

async function assigned(identity: string, tx?: Transaction) {
  const pinned = envRosterRole(identity);
  if (pinned === "photographer") return [];
  const ref = db.collection("staffAccess").doc(identity);
  const row = await (tx ? tx.get(ref) : ref.get());
  if (pinned || row.get("status") !== "approved" || row.get("role") !== "photographer")
    throw new HttpsError("permission-denied", "Only approved photographers can connect a camera.");
  return normaliseCameras(row.get("cameras"));
}

export const getMyCameraSetup = onCall(rosterOptions, async (request) => {
  const { auth, identity } = account(request.auth);
  const cameras = await assigned(identity);
  const project = process.env.GCLOUD_PROJECT;
  const port = process.env.FUNCTIONS_EMULATOR_PORT || 5001;
  const relayUrl =
    process.env.FUNCTIONS_EMULATOR === "true"
      ? `http://127.0.0.1:${port}/${project}/${REGION}/relay`
      : `https://${REGION}-${project}.cloudfunctions.net/relay`;
  const owned = await keys.where("ownerUid", "==", auth.uid).get();
  const active = owned.docs
    .filter((doc) => doc.get("ownerIdentity") === identity && !doc.get("revokedAt"))
    .sort((a, b) => b.get("createdAt").toMillis() - a.get("createdAt").toMillis());
  return {
    relayUrl,
    cameras: cameras.map((camera) => {
      const doc = active.find((d) => d.get("photographer") === camera);
      return {
        camera,
        key: doc
          ? {
              keyId: doc.id,
              createdAt: iso(doc.get("createdAt")),
              lastUsedAt: iso(doc.get("lastUsedAt")),
            }
          : null,
      };
    }),
  };
});

export const createMyRelayKey = onCall(rosterOptions, async (request) => {
  const { auth, identity } = account(request.auth);
  const camera = request.data?.camera;
  return db.runTransaction(async (tx) => {
    const cameras = await assigned(identity, tx);
    if (!cameras.includes(camera))
      throw new HttpsError("permission-denied", "This camera is not assigned to you.");
    return issueRelayKey(tx, camera, auth.uid, identity, true);
  });
});
