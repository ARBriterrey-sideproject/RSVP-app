import { httpsCallable } from "firebase/functions";
import { getFirebase } from "./client";

/**
 * Per-photographer relay keys — see functions/src/relayKeys.ts. Admin rank
 * (`manageRelayKeys`). `relayKeys` is sealed in the rules, so these callables
 * are the only way to see or change one, and none of them returns a hash.
 */

export interface RelayKeySummary {
  keyId: string;
  photographer: string;
  /** ISO-8601; Firestore Timestamps don't survive the callable round-trip. */
  createdAt: string | null;
  createdByIdentity: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revoked: boolean;
}

export interface CreatedRelayKey {
  keyId: string;
  photographer: string;
  /** The key itself. Returned once, never stored anywhere readable. */
  key: string;
}

export async function listRelayKeys(): Promise<RelayKeySummary[]> {
  const { functions } = getFirebase();
  const call = httpsCallable<Record<string, never>, { keys: RelayKeySummary[] }>(
    functions,
    "listRelayKeys",
  );
  return (await call({})).data.keys;
}

export async function createRelayKey(photographer: string): Promise<CreatedRelayKey> {
  const { functions } = getFirebase();
  const call = httpsCallable<{ photographer: string }, CreatedRelayKey>(
    functions,
    "createRelayKey",
  );
  return (await call({ photographer })).data;
}

export async function revokeRelayKey(keyId: string): Promise<{ already: boolean }> {
  const { functions } = getFirebase();
  const call = httpsCallable<{ keyId: string }, { ok: boolean; keyId: string; already: boolean }>(
    functions,
    "revokeRelayKey",
  );
  return (await call({ keyId })).data;
}
