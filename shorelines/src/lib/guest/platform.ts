/**
 * Platform sniffing shared by the install prompts (`useInstall`) and push
 * notifications (`src/lib/push`). Pure functions of their inputs, so they can
 * be unit-tested without a browser; the callers pass in `navigator` values.
 */

/**
 * iPhone, iPod or iPad. iPadOS 13+ reports itself as "Macintosh"; touch points
 * are what tell an iPad from a Mac.
 */
export function detectIOS(userAgent: string, maxTouchPoints: number): boolean {
  return (
    /iphone|ipad|ipod/i.test(userAgent) ||
    (/macintosh/i.test(userAgent) && maxTouchPoints > 1)
  );
}

export function detectAndroid(userAgent: string): boolean {
  return /android/i.test(userAgent);
}

/**
 * Running as an installed app (Home Screen icon) rather than in a browser tab.
 * Chromium reports it through the display-mode media query; iOS Safari through
 * its non-standard `navigator.standalone`.
 */
export function isStandaloneDisplay(
  displayModeStandalone: boolean,
  navigatorStandalone: boolean | undefined
): boolean {
  return displayModeStandalone || navigatorStandalone === true;
}

/**
 * The iOS version as [major, minor], or null when the user agent doesn't say.
 * iPhones report "OS 17_2"; an iPad in desktop mode reports only Safari's
 * "Version/17.2", which tracks the OS release.
 */
export function iosVersion(userAgent: string): [number, number] | null {
  const match = /\bOS (\d+)[._](\d+)/.exec(userAgent) ?? /Version\/(\d+)\.(\d+)/.exec(userAgent);
  return match ? [Number(match[1]), Number(match[2])] : null;
}
