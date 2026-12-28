import { PREVIEW_AS_OF, isPreviewMode } from "./preview";

/**
 * The `?asOf=` override: render a page as if it were that instant.
 *
 * Local `next dev` honours it, and so does a preview deployment, which also
 * falls back to `PREVIEW_AS_OF` when none is given, so the preview link opens
 * on the wedding itself. A production build ignores it entirely.
 */
export function resolveAsOf(raw: string | string[] | undefined): Date | undefined {
  const preview = isPreviewMode();
  if (process.env.NODE_ENV === "production" && !preview) return undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  const parsed = value ? new Date(value) : undefined;
  if (parsed && !Number.isNaN(parsed.getTime())) return parsed;
  return preview ? new Date(PREVIEW_AS_OF) : undefined;
}
