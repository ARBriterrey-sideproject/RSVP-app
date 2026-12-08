"use client";

/**
 * Official photographers' review, client side — docs/face-search/Camera_Relay.md.
 *
 * The on-site relay sends a preview of every camera shot it doesn't cull, and
 * the numbers alone for the ones it does; the `relay` function writes
 * `officialShots/{sha1}`. Reviewers (the `photographer` role at the venue
 * laptop, and the couple) move shots between states through
 * `decideOfficialShots`; only approved shots ever have their original
 * uploaded. The rules let reviewer rank read these docs and nobody write
 * them, so every change goes through a callable.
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

/** Mirrors ShotStatus in functions/src/cameraRelay.ts. */
export type ShotStatus =
  | "proxy"
  | "culled"
  | "kept_in_burst"
  | "approved"
  | "uploaded"
  | "binned";
export type Suggestion = "best" | "alternate" | "similar" | "reject";
export type DecideAction = "approve" | "keep" | "bin" | "restore" | "reopen" | "rescue";

export interface OfficialShot {
  sha1: string;
  photographer: string;
  filename: string;
  takenAt: Date | null;
  proxyUrl: string | null;
  thumbUrl: string | null;
  /** False for a frame culled on the laptop and not (yet) rescued. */
  hasPreview: boolean;
  groupId: string;
  cullScore: number;
  suggested: Suggestion;
  rejectReason: "soft" | "exposure" | null;
  /** A Rescue is waiting for the laptop to send this frame's preview. */
  previewWanted: boolean;
  status: ShotStatus;
  decidedBy: "reviewer" | "auto" | null;
  reviewedAt: Date | null;
  binnedAt: Date | null;
}

export function isKeeper(shot: Pick<OfficialShot, "suggested">): boolean {
  return shot.suggested === "best" || shot.suggested === "alternate";
}

function dateOf(value: unknown): Date | null {
  const t = value as Timestamp | null | undefined;
  return t && typeof t.toDate === "function" ? t.toDate() : null;
}

function shotFromDoc(snap: QueryDocumentSnapshot<DocumentData>): OfficialShot {
  const d = snap.data();
  const suggested: Suggestion =
    d.suggested === "best" || d.suggested === "alternate" || d.suggested === "reject"
      ? d.suggested
      : "similar";
  return {
    sha1: snap.id,
    photographer: String(d.photographer ?? ""),
    filename: String(d.filename ?? ""),
    takenAt: dateOf(d.takenAt),
    proxyUrl: typeof d.proxyUrl === "string" ? d.proxyUrl : null,
    thumbUrl: typeof d.thumbUrl === "string" ? d.thumbUrl : null,
    hasPreview: typeof d.proxyPath === "string",
    groupId: String(d.groupId ?? snap.id),
    cullScore: typeof d.cullScore === "number" ? d.cullScore : 0,
    suggested,
    rejectReason: d.rejectReason === "soft" || d.rejectReason === "exposure" ? d.rejectReason : null,
    previewWanted: d.previewWanted === true,
    status: d.status,
    decidedBy: d.decidedBy === "auto" || d.decidedBy === "reviewer" ? d.decidedBy : null,
    reviewedAt: dateOf(d.reviewedAt),
    binnedAt: dateOf(d.binnedAt),
  };
}

/**
 * The review screen's views. Each is one live query; a decided shot leaves
 * its view's query and the list refills by itself.
 */
export type ReviewView = "review" | "notPicked" | "culled" | "approved" | "bin";

/** At most this many shots per view read. `truncated` says there are more. */
export const REVIEW_WINDOW = 1000;
const RECENT_WINDOW = 500;

export function subscribeView(
  view: ReviewView,
  onData: (shots: OfficialShot[], truncated: boolean) => void,
  onError: (error: Error) => void
): () => void {
  const { db } = getFirebase();
  const shots = collection(db, "officialShots");
  const q = {
    // Oldest first: the queue, and what was set aside, in shooting order.
    review: () => query(shots, where("status", "==", "proxy"), orderBy("takenAt", "asc"), limit(REVIEW_WINDOW)),
    notPicked: () =>
      query(shots, where("status", "==", "kept_in_burst"), orderBy("takenAt", "asc"), limit(REVIEW_WINDOW)),
    culled: () => query(shots, where("status", "==", "culled"), orderBy("takenAt", "asc"), limit(REVIEW_WINDOW)),
    // Newest decision first: what an undo is most likely to be after.
    approved: () =>
      query(
        shots,
        where("status", "in", ["approved", "uploaded"]),
        orderBy("reviewedAt", "desc"),
        limit(RECENT_WINDOW)
      ),
    bin: () => query(shots, where("status", "==", "binned"), orderBy("binnedAt", "desc"), limit(RECENT_WINDOW)),
  }[view]();
  const cap = view === "approved" || view === "bin" ? RECENT_WINDOW : REVIEW_WINDOW;
  return onSnapshot(
    q,
    (snap) => onData(snap.docs.map(shotFromDoc), snap.size >= cap),
    onError
  );
}

/**
 * Every frame of the given bursts, whatever its state, live — so a row shows
 * its culled placeholders, the frames already decided and the ones still to
 * decide together. Firestore's `in` takes 30 values, so pages are split.
 */
export function subscribeBursts(
  groupIds: string[],
  onData: (shots: OfficialShot[]) => void,
  onError: (error: Error) => void
): () => void {
  if (groupIds.length === 0) {
    onData([]);
    return () => {};
  }
  const { db } = getFirebase();
  const chunks: string[][] = [];
  for (let i = 0; i < groupIds.length; i += 30) chunks.push(groupIds.slice(i, i + 30));
  const parts = new Map<number, OfficialShot[]>();
  const stops = chunks.map((ids, index) =>
    onSnapshot(
      query(collection(db, "officialShots"), where("groupId", "in", ids)),
      (snap) => {
        parts.set(index, snap.docs.map(shotFromDoc));
        if (parts.size === chunks.length) onData([...parts.values()].flat());
      },
      onError
    )
  );
  return () => stops.forEach((stop) => stop());
}

export interface ReviewCounts {
  /** Previews nobody has decided yet. */
  waiting: number;
  /** Approved, whether or not the original has arrived. */
  approved: number;
  /** Approved, original still on the relay's disk. */
  relayQueue: number;
  /** Not ticked when their burst was decided; still reviewable. */
  notPicked: number;
  /** Culled on the laptop: no preview here. */
  culled: number;
  /** In the Bin, restorable. */
  binned: number;
}

export async function fetchReviewCounts(): Promise<ReviewCounts> {
  const { db } = getFirebase();
  const count = async (status: ShotStatus) =>
    (
      await getCountFromServer(
        query(collection(db, "officialShots"), where("status", "==", status))
      )
    ).data().count;
  const [waiting, approved, uploaded, notPicked, culled, binned] = await Promise.all([
    count("proxy"),
    count("approved"),
    count("uploaded"),
    count("kept_in_burst"),
    count("culled"),
    count("binned"),
  ]);
  return { waiting, approved: approved + uploaded, relayQueue: approved, notPicked, culled, binned };
}

/** At most this many ids per call, across every list; matches the callable. */
export const MAX_DECIDE = 500;

export type DecideLists = Partial<Record<DecideAction, string[]>>;

export interface DecideResult {
  approved: number;
  kept: number;
  binned: number;
  restored: number;
  reopened: number;
  rescued: number;
  skipped: number;
  changed: { sha1: string; from: ShotStatus; to: ShotStatus }[];
}

export async function decideOfficialShots(lists: DecideLists): Promise<DecideResult> {
  const { functions } = getFirebase();
  const call = httpsCallable<DecideLists, DecideResult>(functions, "decideOfficialShots");
  const entries = (Object.entries(lists) as [DecideAction, string[]][]).flatMap(([action, ids]) =>
    ids.map((sha1) => [action, sha1] as const)
  );
  const totals: DecideResult = {
    approved: 0,
    kept: 0,
    binned: 0,
    restored: 0,
    reopened: 0,
    rescued: 0,
    skipped: 0,
    changed: [],
  };
  for (let i = 0; i < entries.length; i += MAX_DECIDE) {
    const chunk: DecideLists = {};
    for (const [action, sha1] of entries.slice(i, i + MAX_DECIDE)) {
      (chunk[action] ??= []).push(sha1);
    }
    const { data } = await call(chunk);
    totals.approved += data.approved;
    totals.kept += data.kept;
    totals.binned += data.binned;
    totals.restored += data.restored;
    totals.reopened += data.reopened;
    totals.rescued += data.rescued;
    totals.skipped += data.skipped;
    totals.changed.push(...data.changed);
  }
  return totals;
}

/**
 * The decision that puts every changed shot back where it was: what Undo
 * sends. A rescue has no inverse worth sending (it only asks the laptop for
 * a preview), so it is left out.
 */
export function inverseOf(changed: DecideResult["changed"]): DecideLists {
  const lists: DecideLists = {};
  const add = (action: DecideAction, sha1: string) => (lists[action] ??= []).push(sha1);
  for (const { sha1, from, to } of changed) {
    if (from === to) continue;
    if (to === "binned") add("restore", sha1);
    else if (from === "proxy") add("reopen", sha1);
    else if (from === "kept_in_burst") add("keep", sha1);
    else if (from === "approved" || from === "uploaded") add("approve", sha1);
    else if (from === "binned") add("bin", sha1);
  }
  return lists;
}

export interface RelaySettings {
  autoApprove: boolean;
  afterMinutes: number;
  /** India time, "HH:MM". */
  nightStart: string;
  nightEnd: string;
}

/** Mirrors RELAY_SETTINGS_DEFAULTS in functions/src/cameraRelay.ts. */
export const RELAY_DEFAULTS: RelaySettings = {
  autoApprove: true,
  afterMinutes: 60,
  nightStart: "22:00",
  nightEnd: "07:00",
};

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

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
        // Unset means the default, and the default is on.
        autoApprove: d.autoApprove !== false,
        afterMinutes:
          typeof d.afterMinutes === "number" ? d.afterMinutes : RELAY_DEFAULTS.afterMinutes,
        nightStart:
          typeof d.nightStart === "string" && HHMM.test(d.nightStart)
            ? d.nightStart
            : RELAY_DEFAULTS.nightStart,
        nightEnd:
          typeof d.nightEnd === "string" && HHMM.test(d.nightEnd) ? d.nightEnd : RELAY_DEFAULTS.nightEnd,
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

export interface OfficialPhotographer {
  slug: string;
  /** What the gallery prints under a photo: "by …". Defaults to the slug. */
  displayName: string;
  shots: number;
}

export function subscribePhotographers(
  onData: (photographers: OfficialPhotographer[]) => void,
  onError: (error: Error) => void
): () => void {
  const { db } = getFirebase();
  return onSnapshot(
    collection(db, "officialPhotographers"),
    (snap) =>
      onData(
        snap.docs
          .map((d) => ({
            slug: d.id,
            displayName: typeof d.get("displayName") === "string" ? d.get("displayName") : d.id,
            shots: typeof d.get("shots") === "number" ? d.get("shots") : 0,
          }))
          .sort((a, b) => a.slug.localeCompare(b.slug))
      ),
    onError
  );
}

export async function updateOfficialPhotographer(slug: string, displayName: string): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable<{ slug: string; displayName: string }, { ok: boolean }>(
    functions,
    "updateOfficialPhotographer"
  )({ slug, displayName });
}
