"use client";

import { useTranslations } from "next-intl";
import { useInstall } from "@/lib/guest/useInstall";
import { Eyebrow } from "./ui";

/**
 * The install callout on the "done" screen — a per-guest home-screen icon,
 * not a generic one. It only ever appears once `recoveryCode` exists, because
 * the whole point is that the icon it creates reopens *this* reply: it
 * repoints the page's `<link rel="manifest">` (the generic one every page
 * carries, see AppManifestLink) at `/manifest/{recoveryCode}`, whose
 * `start_url` carries the same code (see that route). Nothing here is per-guest beyond that one link; the icon
 * artwork and app name are the same for every guest.
 *
 * Two install paths, because there is no third:
 * - Chromium (Android/desktop) fires `beforeinstallprompt`, which we capture
 *   and replay from our own button — the mockup's styling, not a browser
 *   toast a guest might dismiss without reading.
 * - Safari never fires that event and has no programmatic install; the only
 *   path is the Share sheet, so iOS gets static instructions instead of a
 *   button that would never do anything.
 * Anything else (desktop Safari, Firefox) renders nothing — there is no
 * install affordance to offer, and a card that explains that isn't worth the
 * couple's guests reading past.
 */
export function InstallPrompt({ recoveryCode }: { recoveryCode: string }) {
  const t = useTranslations("rsvp.install");
  const { canPrompt, showIOSHint, showAndroidHint, installable, install } =
    useInstall(recoveryCode);

  if (!installable) return null;

  return (
    <div className="mt-2.5 rounded-card bg-card p-4 text-left">
      <Eyebrow className="mb-2.5">{t("title")}</Eyebrow>
      <p className="font-sans text-[13px] leading-[1.55] text-driftwood-soft">
        {showIOSHint
          ? t("iosBody")
          : showAndroidHint
            ? t("androidBody")
            : t("body")}
      </p>
      {canPrompt && !showIOSHint && (
        <button
          type="button"
          onClick={install}
          className="mt-2.5 font-sans text-xs font-medium uppercase tracking-[0.14em] text-coral-ink"
        >
          {t("cta")}
        </button>
      )}
    </div>
  );
}
