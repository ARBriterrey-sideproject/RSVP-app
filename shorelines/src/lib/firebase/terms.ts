import { doc, getDoc } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { getFirebase } from "./client";
import { TERMS_VERSION } from "@/lib/terms";

/**
 * Records that this session accepted the current terms, server-side
 * (`termsAcceptances/{uid}`). The write path is the callable only — the rules
 * refuse every client write to that collection.
 */
export async function acceptEventTerms(): Promise<void> {
  const { functions } = getFirebase();
  await httpsCallable(functions, "acceptEventTerms")({ version: TERMS_VERSION });
}

/** Has this uid already accepted the *current* terms version? Owner-only read. */
export async function hasAcceptedEventTerms(uid: string): Promise<boolean> {
  const { db } = getFirebase();
  const snap = await getDoc(doc(db, "termsAcceptances", uid));
  return snap.exists() && snap.data().version === TERMS_VERSION;
}
