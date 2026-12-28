import { httpsCallable } from "firebase/functions";
import { getFirebase } from "./client";
import type { CreatedRelayKey } from "./relayKeys";

interface Invite {
  inviteId: string;
  camera: string;
  expiresAt: string;
}
export interface InviteSummary extends Invite {
  createdAt: string;
  state: "open" | "claimed" | "expired" | "revoked";
  claimedByIdentity: string | null;
}
export interface CameraSetup {
  relayUrl: string;
  cameras: {
    camera: string;
    key: null | { keyId: string; createdAt: string; lastUsedAt: string | null };
  }[];
}

async function call<T>(name: string, data: Record<string, string> = {}) {
  return (await httpsCallable<typeof data, T>(getFirebase().functions, name)(data)).data;
}
export const createPhotographerInvite = (camera: string) =>
  call<Invite & { token: string }>("createPhotographerInvite", { camera });
export const listPhotographerInvites = () =>
  call<{ invites: InviteSummary[]; activeCameras: string[] }>("listPhotographerInvites");
export const revokePhotographerInvite = (inviteId: string) =>
  call<{ ok: true }>("revokePhotographerInvite", { inviteId });
export const claimPhotographerInvite = (token: string) =>
  call<{ camera: string; cameras: string[] }>("claimPhotographerInvite", { token });
export const getMyCameraSetup = () => call<CameraSetup>("getMyCameraSetup");
export const createMyRelayKey = (camera: string) =>
  call<CreatedRelayKey>("createMyRelayKey", { camera });
