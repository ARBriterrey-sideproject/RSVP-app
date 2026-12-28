/**
 * Deciding when a guest's photo was taken: the one judgement the single
 * gallery's sorting rests on (docs/Single_Gallery_Plan.md §3).
 *
 * The rule is "sure, or nothing". A photo gets a capture time only when its
 * EXIF has both:
 *  - `DateTimeOriginal`, written by the camera when the shutter fired and not
 *    touched by saving, sharing or re-uploading;
 *  - a `Make` or `Model`, which separates a camera's own file from an export,
 *    an edit or a screenshot.
 * Anything short of that returns `capturedAt: null`, and the photo is
 * Uncategorized rather than guessed into an event.
 *
 * Deliberately NOT used: `DateTime` (last modified), `CreateDate`, the file's
 * own mtime, the upload time and the file name. Each of those is when a copy
 * was made, not when the photo was taken. WhatsApp strips EXIF entirely, so a
 * forwarded photo always lands in Uncategorized, which is the intended result.
 *
 * Pure and dependency-free so tests/unit can exercise it without an emulator.
 */

/** The only EXIF tags read. Passed to exifr's `pick` so nothing else is parsed. */
export const CAPTURE_TAGS = [
  "DateTimeOriginal",
  "OffsetTimeOriginal",
  "Make",
  "Model",
] as const;

/**
 * Assumed when a camera records no offset. Everyone is in Gopalpur, and the
 * phones of guests flying in switch zone by themselves, so India time is the
 * right default. Recent iPhones and most current Androids write the offset,
 * so this mostly applies to standalone cameras.
 */
export const ASSUMED_OFFSET = "+05:30";

export type CaptureOffsetSource = "exif" | "assumed-ist";

export interface CaptureInfo {
  capturedAt: Date | null;
  /** Where the UTC offset came from; `null` when there is no capture time. */
  offsetSource: CaptureOffsetSource | null;
  /** Recorded whenever present, even without a time. Staff-only detail. */
  camera: { make: string | null; model: string | null } | null;
}

const EXIF_DATETIME = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/;
const EXIF_OFFSET = /^[+-](0\d|1[0-4]):[0-5]\d$/;

/** EXIF ASCII values arrive NUL-padded and space-padded from some cameras. */
function cleanAscii(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const trimmed = value.replace(/\u0000/g, "").trim();
  return trimmed.length > 0 ? trimmed.slice(0, 80) : null;
}

/**
 * `tags` is exifr's output with `reviveValues: false`, so dates are the raw
 * "YYYY:MM:DD HH:MM:SS" strings. Reviving them would interpret the wall-clock
 * time in the *server's* zone (UTC on Cloud Functions) before we could apply
 * the photo's own offset.
 */
export function captureFromExif(
  tags: Record<string, unknown> | null | undefined
): CaptureInfo {
  const make = cleanAscii(tags?.Make);
  const model = cleanAscii(tags?.Model);
  const camera = make || model ? { make, model } : null;
  const none: CaptureInfo = { capturedAt: null, offsetSource: null, camera };

  if (!camera) return none;

  const raw = cleanAscii(tags?.DateTimeOriginal);
  const match = raw ? EXIF_DATETIME.exec(raw) : null;
  if (!match) return none;

  const [, y, mo, d, h, mi, s] = match;
  const year = Number(y);
  // Catches the "0000:00:00 00:00:00" placeholder some cameras write, and a
  // clock that reset to 1970 or ran off somewhere absurd.
  if (year < 2000 || year > 2100) return none;

  const rawOffset = cleanAscii(tags?.OffsetTimeOriginal);
  const exifOffset = rawOffset && EXIF_OFFSET.test(rawOffset) ? rawOffset : null;
  const offset = exifOffset ?? ASSUMED_OFFSET;

  const iso = `${y}-${mo}-${d}T${h}:${mi}:${s}${offset}`;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return none;
  // Date accepts 2026-02-31 and rolls it into March. Round-trip the calendar
  // fields against the same offset to refuse that rather than store a day the
  // camera never wrote.
  const sign = offset.startsWith("-") ? -1 : 1;
  const offsetMs =
    sign * (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4, 6))) * 60_000;
  const wall = new Date(at.getTime() + offsetMs);
  if (
    wall.getUTCFullYear() !== year ||
    wall.getUTCMonth() + 1 !== Number(mo) ||
    wall.getUTCDate() !== Number(d)
  ) {
    return none;
  }

  return {
    capturedAt: at,
    offsetSource: exifOffset ? "exif" : "assumed-ist",
    camera,
  };
}
