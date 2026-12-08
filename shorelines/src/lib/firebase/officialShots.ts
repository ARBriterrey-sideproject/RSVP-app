"use client";

/**
 * Official photographers' review, client side — docs/face-search/Camera_Relay.md.
 *
 * The on-site relay sends a preview of every camera shot; the `relay` function
 * writes `officialShots/{sha1}` (status "proxy"). The couple approve or reject
 * here, through `decideOfficialShots`; only approved shots ever have their
 * original uploaded. The rules let couple rank read these docs and nobody
 * write them, so every change goes through a callable.
 */

import {
  collection,
  doc,
  getCountFromServer,
  limit,
  onSnapshot,
  orderBy,
  query,
  where,
  type DocumentData,
  type QueryDocumentSnapshot,
  type Timestamp,
} from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { getFirebase } from "./client";

export type ShotStatus = "proxy" | "approved" | "uploaded" | "rejected";
export type Suggestion = "best" | "similar" | "reject";

export interface OfficialShot {
  sha1: string;
  photographer: string;
  filename: string;
  takenAt: Date | null;
  proxyUrl: string | null;
  thumbUrl: string | null;
  groupId: string;
  cullScore: number;
  suggested: Suggestion;
  rejectReason: "soft" | "exposure" | null;
  status: ShotStatus;
}

function shotFromDoc(snap: QueryDocumentSnapshot<DocumentData>): OfficialShot {
  const d = snap.data();
  const taken = d.takenAt as Timestamp | null | undefined;
  return {
    sha1: snap.id,
    photographer: String(d.photographer ?? ""),
    filename: String(d.filename ?? ""),
    takenAt: taken && typeof taken.toDate === "function" ? taken.toDate() : null,
    proxyUrl: typeof d.proxyUrl === "string" ? d.proxyUrl : null,
    thumbUrl: typeof d.thumbUrl === "string" ? d.thumbUrl : null,
    groupId: String(d.groupId ?? snap.id),
    cullScore: typeof d.cullScore === "number" ? d.cullScore : 0,
    suggested: d.suggested === "best" || d.suggested === "reject" ? d.suggested : "similar",
    rejectReason: d.rejectReason === "soft" || d.rejectReason === "exposure" ? d.rejectReason : null,
    status: d.status,
  };
}

/**
 * The oldest shots still waiting for review, live. Reviewers work oldest
 * first and a decided shot leaves the query, so the list refills by itself.
 * `truncated` says the backlog is longer than one read: the newest group in
 * the result may be missing frames, and the screen holds it back.
 */
export const REVIEW_WINDOW = 1000;

export function subscribeWaitingShots(
  onData: (shots: OfficialShot[], truncated: boolean) => void,
  onError: (error: Error) => void
): () => void {
  const { db } = getFirebase();
  return onSnapshot(
    query(
      collection(db, "officialShots"),
      where("status", "==", "proxy"),
      orderBy("takenAt", "asc"),
      limit(REVIEW_WINDOW)
    ),
    (snap) => onData(snap.docs.map(shotFromDoc), snap.size >= REVIEW_WINDOW),
    onError
  );
}

export interface ReviewCounts {
  /** Previews nobody has decided yet. */
  waiting: number;
  /** Approved, whether or not the original has arrived. */
  approved: number;
  /** Approved, original still on the relay's disk. */
  relayQueue: number;
  rejected: number;
}

export async function fetchReviewCounts(): Promise<ReviewCounts> {
  const { db } = getFirebase();
  const count = async (status: ShotStatus) =>
    (
      await getCountFromServer(
        query(collection(db, "officialShots"), where("status", "==", status))
      )
    ).data().count;
  const [waiting, approved, uploaded, rejected] = await Promise.all([
    count("proxy"),
    count("approved"),
    count("uploaded"),
    count("rejected"),
  ]);
  return { waiting, approved: approved + uploaded, relayQueue: approved, rejected };
}

/** At most this many ids per list per call; matches the callable. */
export const MAX_DECIDE = 500;

export async function decideOfficialShots(
  approve: string[],
  reject: string[]
): Promise<{ approved: number; rejected: number; skipped: number }> {
  const { functions } = getFirebase();
  const call = httpsCallable<
    { approve: string[]; reject: string[] },
    { approved: number; rejected: number; skipped: number }
  >(functions, "decideOfficialShots");
  const totals = { approved: 0, rejected: 0, skipped: 0 };
  for (let i = 0; i < Math.max(approve.length, reject.length); i += MAX_DECIDE) {
    const { data } = await call({
      approve: approve.slice(i, i + MAX_DECIDE),
      reject: reject.slice(i, i + MAX_DECIDE),
    });
    totals.approved += data.approved;
    totals.rejected += data.rejected;
    totals.skipped += data.skipped;
  }
  return totals;
}

export interface RelaySettings {
  autoApprove: boolean;
  afterMinutes: number;
}

export const RELAY_DEFAULTS: RelaySettings = { autoApprove: false, afterMinutes: 60 };

export function subscribeRelaySettings(
  onData: (settings: RelaySettings) => void,
  onError: (error: Error) => void
): () => void {
  const { db } = getFirebase();
  return onSnapshot(
    doc(db, "config", "relay"),
    (snap) => {
      const d = snap.data() ?? {};
      onData({
        autoApprove: d.autoApprove === true,
        afterMinutes:
          typeof d.afterMinutes === "number" ? d.afterMinutes : RELAY_DEFAULTS.afterMinutes,
      });
    },
    onError
  );
}

export async function updateRelaySettings(update: Partial<RelaySettings>): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable<Partial<RelaySettings>, { ok: boolean }>(
    functions,
    "updateRelaySettings"
  )(update);
}
