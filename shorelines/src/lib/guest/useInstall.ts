"use client";

/**
 * Install-to-home-screen state shared by the "done" screen's `InstallPrompt`
 * and the Today/Upcoming `InstallBanner`.
 *
 * `beforeinstallprompt` fires once, early, and usually before a component that
 * waits on a Firestore lookup has mounted — so the listener is registered at
 * module load and the event kept here, and hooks read it from this store
 * rather than each listening for themselves (web.dev/articles/promote-install).
 */

import { useCallback, useEffect, useSyncExternalStore } from "react";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferred: BeforeInstallPromptEvent | null = null;
let installed = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferred = e as BeforeInstallPromptEvent;
    emit();
  });
  window.addEventListener("appinstalled", () => {
    deferred = null;
    installed = true;
    emit();
  });
}

const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

function isStandalone() {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as { standalone?: boolean }).standalone === true
  );
}

function detectIOS() {
  const ua = window.navigator.userAgent;
  return (
    /iphone|ipad|ipod/i.test(ua) ||
    // iPadOS 13+ reports as "Macintosh"; touch points is what tells them apart.
    (/macintosh/i.test(ua) && navigator.maxTouchPoints > 1)
  );
}

function detectAndroid() {
  return /android/i.test(window.navigator.userAgent);
}

export function useInstall(recoveryCode: string | null) {
  const event = useSyncExternalStore(subscribe, () => deferred, () => null);
  const wasInstalled = useSyncExternalStore(subscribe, () => installed, () => false);
  const standalone = useSyncExternalStore(subscribe, isStandalone, () => true);
  const isIOS = useSyncExternalStore(subscribe, detectIOS, () => false);
  const isAndroid = useSyncExternalStore(subscribe, detectAndroid, () => false);

  // Point the document at this guest's manifest so the icon reopens *their*
  // reply (see /manifest/[recoveryCode]). Every page already links the
  // generic `/app.webmanifest` (AppManifestLink) so Chrome treats the site as
  // installable from first load; this swaps that same tag's href rather than
  // adding a second one, and puts the previous href back on unmount. Both
  // manifests share `id: "/"`, so the swap never makes Chrome see a new app.
  useEffect(() => {
    if (standalone || !recoveryCode) return;
    let link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    const previous = link?.getAttribute("href") ?? null;
    if (!link) {
      link = document.createElement("link");
      link.rel = "manifest";
      document.head.appendChild(link);
    }
    const href = `/manifest/${recoveryCode}`;
    link.setAttribute("href", href);
    const owned = link;
    return () => {
      if (owned.getAttribute("href") !== href) return;
      if (previous) owned.setAttribute("href", previous);
      else owned.remove();
    };
  }, [recoveryCode, standalone]);

  const install = useCallback(async () => {
    if (!deferred) return;
    const ev = deferred;
    deferred = null;
    emit();
    await ev.prompt();
    await ev.userChoice;
  }, []);

  const done = standalone || wasInstalled;
  return {
    /** Chromium can install from our own button. */
    canPrompt: !done && !!event,
    /** Safari: no API, only Share-sheet instructions. */
    showIOSHint: !done && isIOS,
    /**
     * Android, but Chrome never fired `beforeinstallprompt` — its engagement
     * heuristics hold it back, or it doesn't rate the site installable yet,
     * while its own ⋮ menu will still install the page. Point the guest there
     * rather than showing nothing.
     */
    showAndroidHint: !done && isAndroid && !event,
    installable: !done && (!!event || isIOS || isAndroid),
    install,
  };
}
