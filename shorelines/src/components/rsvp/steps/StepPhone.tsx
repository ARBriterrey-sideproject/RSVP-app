"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { useTranslations } from "next-intl";
import { FirebaseError } from "firebase/app";
import type { ConfirmationResult } from "firebase/auth";
import { resetVerifier, sendOtp, toE164 } from "@/lib/firebase/auth";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { Card, StepIntro, StepTitle, TextField } from "../ui";

/**
 * The identity gate in front of the wizard.
 *
 * This is where "one phone number, one reply" is actually enforced: Firebase
 * resolves a verified number to the same uid every time, and the RSVP document
 * is keyed by that uid, so a second verification of the same number lands on
 * the existing reply rather than creating a second one. There is no lookup
 * anywhere in the app doing that — it falls out of the provider.
 *
 * Its own buttons rather than the flow's sticky CTA: this screen has two
 * actions of its own (send, then verify) and sits outside the numbered steps,
 * so threading it through `advance()` would mean teaching the wizard a state
 * machine that belongs here.
 */

// Distinct from the dashboard's container id — both could mount in one tab, and
// a shared id would hand the second verifier a node the first already owns.
const RECAPTCHA_CONTAINER_ID = "shorelines-guest-recaptcha";

// useSyncExternalStore needs a subscribe function; the user agent is fixed for
// the life of the page, so there is genuinely nothing to listen for.
const NEVER_CHANGES = () => () => {};

export function StepPhone({
  title,
  intro,
  showLanguageSwitcher = true,
}: {
  /** Overrides for a gate somewhere other than the RSVP (e.g. Find my photos). */
  title?: string;
  intro?: string;
  showLanguageSwitcher?: boolean;
} = {}) {
  const t = useTranslations("rsvp.phone");

  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [confirmation, setConfirmation] = useState<ConfirmationResult | null>(
    null
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AuthError | null>(null);

  // `navigator` doesn't exist during SSR, so the server has to render this as
  // false and let the client correct it — which is what the third argument is
  // for. The UA never changes, so there's nothing to subscribe to.
  const inAppBrowser = useSyncExternalStore(
    NEVER_CHANGES,
    isInAppBrowser,
    () => false
  );

  useEffect(() => resetVerifier, []);

  const e164 = toE164(phone);

  async function send() {
    setError(null);
    if (!e164) {
      setError({ text: t("errors.badNumber") });
      return;
    }
    setBusy(true);
    try {
      setConfirmation(await sendOtp(e164, RECAPTCHA_CONTAINER_ID));
      setCode("");
    } catch (caught) {
      setError(humanError(caught, t));
    } finally {
      setBusy(false);
    }
  }

  async function verify() {
    setError(null);
    if (!confirmation) return;
    setBusy(true);
    try {
      // No navigation here on purpose — RsvpFlow's onAuthStateChanged listener
      // is what reads the guest's stored reply and picks the screen, exactly as
      // it does for the recovery-link path.
      await confirmation.confirm(code.trim());
    } catch (caught) {
      setError(humanError(caught, t));
      setBusy(false);
    }
  }

  function editNumber() {
    setError(null);
    setConfirmation(null);
    setCode("");
    resetVerifier();
  }

  return (
    <div className="animate-fade-in">
      {/* The first screen a guest sees, so the switcher lives here — past this
          point they have already chosen, and a language control beside the form
          fields is one more thing to mis-tap. */}
      {showLanguageSwitcher ? <LanguageSwitcher className="justify-center pb-5" /> : null}

      <StepTitle>{confirmation ? t("codeTitle") : (title ?? t("title"))}</StepTitle>
      <StepIntro>
        {confirmation ? t("codeIntro", { phone: e164 ?? phone }) : (intro ?? t("intro"))}
      </StepIntro>

      <Card className="mt-[22px]">
        {confirmation ? (
          <TextField
            label={t("codeLabel")}
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            className="bg-white/70 px-3 py-2.5 tracking-[0.3em]"
          />
        ) : (
          <TextField
            label={t("numberLabel")}
            type="tel"
            autoComplete="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            className="bg-white/70 px-3 py-2.5"
          />
        )}
        <p className="mt-2 font-sans text-[12.5px] leading-snug text-driftwood-soft">
          {confirmation ? t("codeHint") : t("numberHint")}
        </p>
        {/* Links reach guests through WhatsApp, and its in-app browser is where
            the reCAPTCHA check most often fails to complete. Say so here rather
            than only after a guest has already hit the wall. */}
        {!confirmation && inAppBrowser && (
          <p className="mt-2 font-sans text-[12.5px] leading-snug text-coral-ink">
            {t("browserHint")}
          </p>
        )}
      </Card>

      <button
        type="button"
        onClick={confirmation ? verify : send}
        disabled={busy}
        className="mt-5 w-full rounded-pill bg-coral py-4 font-sans text-[15px] font-medium leading-none tracking-[0.03em] text-foam shadow-[0_8px_22px_rgba(226,138,118,0.38)] transition-colors hover:bg-coral-deep disabled:opacity-60"
      >
        {busy
          ? t(confirmation ? "verifying" : "sending")
          : t(confirmation ? "verify" : "send")}
      </button>

      {confirmation && (
        <div className="mt-4 flex justify-center gap-5">
          <button
            type="button"
            onClick={send}
            disabled={busy}
            className="font-sans text-xs font-medium uppercase tracking-[0.14em] text-coral-ink disabled:opacity-50"
          >
            {t("resend")}
          </button>
          <button
            type="button"
            onClick={editNumber}
            disabled={busy}
            className="font-sans text-xs font-medium uppercase tracking-[0.14em] text-driftwood-soft disabled:opacity-50"
          >
            {t("changeNumber")}
          </button>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="mt-4 rounded-card bg-coral/15 px-4 py-3 font-sans text-sm text-coral-ink"
        >
          <p>{error.text}</p>
          {/* A guest reporting "it didn't work" has nothing to tell the couple
              and the couple has nothing to look up. The raw code is ugly, so it
              only shows for the failures we can't explain away in a sentence. */}
          {error.code && (
            <p className="mt-1.5 font-mono text-[11px] tracking-tight opacity-70">
              {t("supportCode", { code: error.code })}
            </p>
          )}
        </div>
      )}

      {/* Invisible, but it has to be in the DOM before sendOtp runs. */}
      <div id={RECAPTCHA_CONTAINER_ID} />
    </div>
  );
}

/**
 * What the guest is shown, plus the Firebase code behind it when the message
 * can't be specific enough to act on by itself.
 */
type AuthError = { text: string; code?: string };

function humanError(
  caught: unknown,
  t: (key: string) => string
): AuthError {
  if (!(caught instanceof FirebaseError)) return { text: t("errors.generic") };

  switch (caught.code) {
    case "auth/invalid-phone-number":
    case "auth/missing-phone-number":
      return { text: t("errors.badNumber") };
    case "auth/invalid-verification-code":
    case "auth/missing-verification-code":
      return { text: t("errors.badCode") };
    case "auth/code-expired":
      return { text: t("errors.expired") };
    case "auth/too-many-requests":
      return { text: t("errors.tooMany") };
    case "auth/network-request-failed":
      return { text: t("errors.network") };

    // The reCAPTCHA leg failed. Normally invisible: with phone enforcement in
    // AUDIT mode the SDK retries the v2 flow itself and the SMS still goes out
    // (see handleRecaptchaFlow in @firebase/auth), so a guest only reaches this
    // when the fallback failed too — or when enforcement is ever set to
    // ENFORCE, at which point every guest lands here. Don't fold it back into
    // the generic case: "try again" is exactly the advice that won't work.
    case "auth/invalid-app-credential":
    case "auth/missing-app-credential":
    case "auth/captcha-check-failed":
      return { text: t("errors.blocked"), code: caught.code };

    // Nothing the guest can do — project-side SMS quota or the provider being
    // switched off. Tell them so rather than implying they mistyped.
    case "auth/quota-exceeded":
    case "auth/operation-not-allowed":
      return { text: t("errors.unavailable"), code: caught.code };

    default:
      return { text: t("errors.generic"), code: caught.code };
  }
}

/**
 * A best-effort guess at an embedded browser (WhatsApp, Instagram, Facebook),
 * which is where the reCAPTCHA token fetch tends to stall. Deliberately narrow:
 * a false positive puts a confusing line in front of a guest who has no
 * problem, so it only fires on markers that are unambiguous.
 */
function isInAppBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;

  // Android WebView stamps itself; Chrome and Android's Custom Tabs don't.
  if (/\bwv\b/.test(ua)) return true;
  if (/FBAN|FBAV|Instagram|Line\/|Twitter/.test(ua)) return true;

  // iOS WKWebView: WebKit without the Safari token Safari itself always sends.
  return /iPhone|iPad|iPod/.test(ua) && /AppleWebKit/.test(ua) && !/Safari\//.test(ua);
}
