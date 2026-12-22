"use client";

/**
 * "Signed in as … · Not you? Sign out" — the only way a guest can sign out.
 * Kept out of the way at the very foot of the Today tab, under the sign-off:
 * it's for a shared or borrowed phone, where everything that phone sends
 * would otherwise go out under the first guest's name.
 *
 * Signs out of Firebase Auth for the whole site (guest and staff share one
 * session), then reloads: Today and the RSVP flow hold the signed-in guest's
 * reply in state, and a fresh load is the one reset that can't miss any of it.
 */

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { onAuthStateChanged, signOut, type User } from "firebase/auth";
import { getFirebase } from "@/lib/firebase/client";
import { forgetOnSignOut } from "@/lib/push/usePush";

/** "+91 98765 43210" for an Indian number, the raw value otherwise. */
function prettyPhone(phone: string): string {
  const m = /^\+91(\d{5})(\d{5})$/.exec(phone);
  return m ? `+91 ${m[1]} ${m[2]}` : phone;
}

function whoIs(user: User): string | null {
  if (user.phoneNumber) return prettyPhone(user.phoneNumber);
  return user.displayName?.trim() || user.email || null;
}

export function GuestSignOut({ className = "" }: { className?: string }) {
  const t = useTranslations("guestAuth");
  const [user, setUser] = useState<User | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const { auth } = getFirebase();
    return onAuthStateChanged(auth, setUser);
  }, []);

  // A throwaway anonymous session (polls, photos) has nobody to sign out as.
  if (!user || user.isAnonymous) return null;
  const who = whoIs(user);

  return (
    <p className={`font-sans text-[11.5px] leading-snug text-driftwood-faint ${className}`}>
      {who ? `${t("signedInAs", { who })} · ` : null}
      {t("notYou")}{" "}
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            // This phone's pings were the leaving guest's: take it off their list.
            await forgetOnSignOut();
            await signOut(getFirebase().auth);
            window.location.reload();
          } catch {
            setBusy(false);
          }
        }}
        className="font-medium text-coral-ink underline underline-offset-4 disabled:opacity-40"
      >
        {busy ? t("signingOut") : t("signOut")}
      </button>
    </p>
  );
}
