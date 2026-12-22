/**
 * Per-photographer relay keys: the credential on a photographer's own laptop.
 *
 * The camera relay now runs on each photographer's own Mac or Windows laptop
 * (shorelines/relay/shorelines_relay.py), not on one machine the organisers
 * control. Those laptops aren't ours, so the shared `RELAY_TOKEN` must never
 * be installed on one: it would let anyone who copies it post as any
 * photographer, and rotating it would cut off every laptop at once. Instead
 * photographers or admins mint individual keys on the dashboard:
 *
 *   srk_<keyId>_<64 hex>      keyId = the doc id in relayKeys (20 letters and
 *                             digits); the 64 hex are 256 random bits
 *
 * `relayKeys/{keyId}` stores the photographer's name and the SHA-256 of the
 * whole key, never the key itself, plus createdAt/createdBy, revokedAt and
 * lastUsedAt. The key is returned once at creation and cannot be shown
 * again; a lost key is revoked and replaced.
 *
 * The `relay` function (cameraRelay.ts) accepts either RELAY_TOKEN — kept as
 * the organisers' break-glass — or an unrevoked relay key. With a key, the
 * photographer comes from the key, never from the request or a folder name,
 * so one photographer's laptop can't post (or fetch, or rescue) as another.
 * The doc is read on every request, so a revocation takes effect on the next
 * one.
 *
 * Firestore rules seal `relayKeys` to every client, admin included: these
 * callables and the photographer setup flow never return a hash.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { FieldValue, Timestamp, type Transaction } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { logger } from "firebase-functions/v2";
import {
  CAMERA_SLUG,
  ENFORCE_APP_CHECK,
  RANK,
  REGION,
  assert,
  db,
  rankOf,
  rosterIdentity,
} from "./shared";

export const RELAY_KEYS = "relayKeys";

/** Same shape as relay_config.RELAY_KEY / relay_agent.RELAY_KEY_PATTERN in shorelines/relay. */
export const RELAY_KEY_PATTERN = /^srk_([A-Za-z0-9]{20})_([0-9a-f]{64})$/;
const KEY_ID = /^[A-Za-z0-9]{20}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** lastUsedAt is a "when did this laptop last check in", not an audit log. */
const LAST_USED_EVERY_MS = 60_000;
/** Far more than there will ever be photographers; stops a runaway script. */
export const MAX_ACTIVE_RELAY_KEYS = 50;
const LIST_LIMIT = 200;

export function hashRelayKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

export function mintRelayKey(keyId: string): string {
  return `srk_${keyId}_${randomBytes(32).toString("hex")}`;
}

export interface RelayKeyCaller {
  keyId: string;
  photographer: string;
}

/**
 * The relay key in a bearer header, if it is one we issued and haven't
 * revoked. Null for anything else — including a RELAY_TOKEN, which the caller
 * checks separately. The hash comparison is constant-time.
 */
export async function relayKeyFrom(header: unknown): Promise<RelayKeyCaller | null> {
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return null;
  const given = header.slice("Bearer ".length).trim();
  const match = RELAY_KEY_PATTERN.exec(given);
  if (!match) return null;
  const keyId = match[1];
  const snap = await db.collection(RELAY_KEYS).doc(keyId).get();
  if (!snap.exists) return null;
  const stored = snap.get("keyHash");
  if (typeof stored !== "string" || !SHA256_HEX.test(stored)) return null;
  const matches = timingSafeEqual(
    Buffer.from(hashRelayKey(given), "hex"),
    Buffer.from(stored, "hex")
  );
  if (!matches) return null;
  if (snap.get("revokedAt") != null) return null;
  const photographer = snap.get("photographer");
  if (typeof photographer !== "string" || !CAMERA_SLUG.test(photographer)) return null;

  const last = snap.get("lastUsedAt");
  const lastMs = last instanceof Timestamp ? last.toMillis() : 0;
  if (Date.now() - lastMs > LAST_USED_EVERY_MS) {
    // Best effort: a failed stamp must not fail the photographer's upload.
    await snap.ref.update({ lastUsedAt: FieldValue.serverTimestamp() }).catch((error: unknown) => {
      logger.warn("relay key lastUsedAt not recorded", { keyId, error: String(error) });
    });
  }
  return { keyId, photographer };
}

function assertAdmin(role: unknown): void {
  // manageRelayKeys = admin (4). Keep in sync with CAPABILITIES in
  // src/lib/auth/roles.ts; the rank table itself lives in shared.ts, both
  // .rules files and roles.ts.
  if (rankOf(role) < RANK.admin) {
    throw new HttpsError("permission-denied", "Only an admin can manage relay keys.");
  }
}

function iso(value: unknown): string | null {
  return value instanceof Timestamp ? value.toDate().toISOString() : null;
}

/**
 * Mints a key for one photographer and returns it — the only time it exists
 * outside the laptop it is pasted into. `photographer` becomes the camera name
 * on every shot the key sends (and so the name to give that photographer's
 * account under "cameras" when approving their access).
 */
export const createRelayKey = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    assertAdmin(request.auth?.token.role);
    const { photographer } = (request.data ?? {}) as Record<string, unknown>;
    const name = typeof photographer === "string" ? photographer.trim().toLowerCase() : "";
    assert(
      CAMERA_SLUG.test(name),
      "photographer must be 1–32 of a-z, 0-9 and - (it becomes the camera name on the review screen)"
    );
    const result = await db.runTransaction(tx =>
      issueRelayKey(tx, name, request.auth!.uid, rosterIdentity(request.auth), false)
    );
    logger.info("relay key created", { keyId: result.keyId, photographer: name, by: request.auth!.uid });
    return result;
  }
);

/** Both issuance paths share the active limit. Only self-service rotates keys. */
export async function issueRelayKey(
  tx: Transaction, name: string, uid: string, identity: string | null, self: boolean
) {
  const keys = db.collection(RELAY_KEYS);
  // A query alone has no common document to lock when there are no keys.
  // Serialize issuance, including two simultaneous first keys for one laptop.
  const guard = db.doc("issuanceLocks/relayKeys");
  await tx.get(guard);
  const active = await tx.get(keys.where("revokedAt", "==", null));
  const previous = self ? active.docs.filter(doc =>
    doc.get("ownerUid") === uid && doc.get("ownerIdentity") === identity &&
    doc.get("photographer") === name
  ) : [];
  assert(
    active.size - previous.length < MAX_ACTIVE_RELAY_KEYS,
    `At most ${MAX_ACTIVE_RELAY_KEYS} active relay keys. Revoke one you no longer use.`
  );
  tx.set(guard, { updatedAt: FieldValue.serverTimestamp() });
  for (const doc of previous) {
    tx.update(doc.ref, { revokedAt: FieldValue.serverTimestamp(), revokedBy: uid });
  }
  const ref = keys.doc();
  if (!KEY_ID.test(ref.id)) throw new HttpsError("internal", "Unexpected key id shape.");
  const key = mintRelayKey(ref.id);
  tx.create(ref, {
    photographer: name,
    keyHash: hashRelayKey(key),
    createdAt: FieldValue.serverTimestamp(),
    createdBy: uid,
    createdByIdentity: identity,
    revokedAt: null,
    revokedBy: null,
    lastUsedAt: null,
    ...(self ? { ownerUid: uid, ownerIdentity: identity } : {}),
  });
  return { keyId: ref.id, photographer: name, key };
}

/** Stops a key from the next request on. Idempotent; there is no un-revoke. */
export const revokeRelayKey = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    assertAdmin(request.auth?.token.role);
    const { keyId } = (request.data ?? {}) as Record<string, unknown>;
    assert(typeof keyId === "string" && KEY_ID.test(keyId), "keyId is not a relay key id");
    const ref = db.collection(RELAY_KEYS).doc(keyId as string);
    const already = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HttpsError("not-found", "No such relay key.");
      if (snap.get("revokedAt") != null) return true;
      tx.update(ref, {
        revokedAt: FieldValue.serverTimestamp(),
        revokedBy: request.auth!.uid,
      });
      return false;
    });
    logger.info("relay key revoked", { keyId, already, by: request.auth!.uid });
    return { ok: true, keyId, already };
  }
);

export interface RelayKeySummary {
  keyId: string;
  photographer: string;
  createdAt: string | null;
  createdByIdentity: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revoked: boolean;
}

/** Names, dates and status, newest first. Never a hash, never a key. */
export const listRelayKeys = onCall(
  { region: REGION, enforceAppCheck: ENFORCE_APP_CHECK },
  async (request) => {
    assertAdmin(request.auth?.token.role);
    const snap = await db
      .collection(RELAY_KEYS)
      .orderBy("createdAt", "desc")
      .limit(LIST_LIMIT)
      .get();
    const keys: RelayKeySummary[] = snap.docs.map((doc) => ({
      keyId: doc.id,
      photographer: String(doc.get("photographer") ?? ""),
      createdAt: iso(doc.get("createdAt")),
      createdByIdentity:
        typeof doc.get("createdByIdentity") === "string" ? doc.get("createdByIdentity") : null,
      lastUsedAt: iso(doc.get("lastUsedAt")),
      revokedAt: iso(doc.get("revokedAt")),
      revoked: doc.get("revokedAt") != null,
    }));
    return { keys };
  }
);
