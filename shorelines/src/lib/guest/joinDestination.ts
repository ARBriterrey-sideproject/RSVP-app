import type { WeddingConfig } from "@/content/schema";
import { isPhotosTabOpen } from "@/content/wedding";

/** `src=qr` is how the gallery's activity counts tell a scan from a tab tap. */
const PHOTOS = "/photos?src=qr";
const TODAY = "/today?tier=f";

/**
 * `?next=` is a same-origin path or nothing: it must start with a single "/"
 * and may not be protocol-relative ("//host") or carry a backslash, which some
 * browsers treat as a slash. Anything else is ignored, so the page can't be
 * turned into an open redirect.
 */
function safeNext(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (
    typeof raw !== "string" ||
    !raw.startsWith("/") ||
    raw.startsWith("//") ||
    raw.includes("\\") ||
    raw.length > 300
  ) {
    return null;
  }
  return raw;
}

/**
 * Where a guest lands after signing in at /join. A link from inside the app
 * says so with `next`; the printed QR carries nothing, so it goes to Photos
 * while Photos leads anywhere and to Today otherwise.
 */
export function joinDestination(
  next: string | string[] | undefined,
  config: WeddingConfig,
  now?: Date
): string {
  return safeNext(next) ?? (isPhotosTabOpen(config, now) ? PHOTOS : TODAY);
}
