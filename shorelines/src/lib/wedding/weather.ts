/**
 * The Today screen's weather card: where to ask Open-Meteo about, and for
 * which day.
 *
 * WHERE. The venue, not the town: each event may carry its venue's
 * `coordinates` (see `WeddingEvent` in schema.ts), and the card asks about the
 * event the guest is heading to — the one under way, else the next one today,
 * else today's first. Only an event with no coordinates falls back to the
 * destination's.
 *
 * WHEN. The day being viewed. That is today for a guest, but the dev-only
 * `?asOf=` can view any event day, and the card must then show *that* day's
 * forecast rather than the weather outside right now. So the request always
 * asks for the viewed day's `daily` values, and adds `current` only when the
 * viewed day is really today (where "now" is the better figure).
 *
 * DEGRADING. Open-Meteo forecasts 16 days ahead (today plus 15) and keeps 92
 * past days; outside that it refuses the request. `forecastable` skips the
 * request instead, and any failure — offline, refused, a malformed answer —
 * leaves the card hidden. No weather is better than an invented one.
 */

export interface LatLng {
  lat: number;
  lng: number;
}

/** Days Open-Meteo's forecast endpoint answers for, relative to today. */
export const FORECAST_DAYS_AHEAD = 15;
export const FORECAST_DAYS_BEHIND = 92;

const DAY_MS = 24 * 60 * 60 * 1000;

function isLatLng(value: unknown): value is LatLng {
  const v = value as Partial<LatLng> | null | undefined;
  return (
    typeof v?.lat === "number" &&
    typeof v?.lng === "number" &&
    Number.isFinite(v.lat) &&
    Number.isFinite(v.lng)
  );
}

/**
 * The point to forecast for: the first of `candidates` (in priority order)
 * that names its venue's coordinates, else `fallback`.
 */
export function weatherPoint(
  candidates: ReadonlyArray<{ coordinates?: LatLng } | undefined>,
  fallback: LatLng
): LatLng {
  for (const event of candidates) {
    if (event && isLatLng(event.coordinates)) return event.coordinates;
  }
  return fallback;
}

/** Whole days from `fromDay` to `toDay`, both `YYYY-MM-DD`. */
export function daysBetween(fromDay: string, toDay: string): number {
  return Math.round(
    (Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / DAY_MS
  );
}

/** Whether Open-Meteo can answer for `day`, given the real `today`. */
export function forecastable(day: string, today: string): boolean {
  const offset = daysBetween(today, day);
  return (
    Number.isFinite(offset) &&
    offset <= FORECAST_DAYS_AHEAD &&
    offset >= -FORECAST_DAYS_BEHIND
  );
}

export function weatherRequestUrl({
  point,
  timeZone,
  day,
  includeCurrent,
}: {
  point: LatLng;
  timeZone: string;
  /** `YYYY-MM-DD` in `timeZone`: the day being viewed. */
  day: string;
  /** Ask for "right now" too — only when `day` is really today. */
  includeCurrent: boolean;
}): string {
  const params = new URLSearchParams({
    latitude: point.lat.toFixed(4),
    longitude: point.lng.toFixed(4),
    daily:
      "weather_code,temperature_2m_max,apparent_temperature_max,wind_speed_10m_max,wind_direction_10m_dominant,sunset",
    timezone: timeZone,
    start_date: day,
    end_date: day,
  });
  if (includeCurrent) {
    params.set(
      "current",
      "temperature_2m,apparent_temperature,weather_code,wind_speed_10m,wind_direction_10m"
    );
  }
  return `https://api.open-meteo.com/v1/forecast?${params.toString()}`;
}

export interface WeatherReading {
  tempC: number;
  apparentC: number;
  windKmh: number;
  windDeg: number;
  weatherCode: number;
  /** Local `HH:MM`, or "" when the answer carried none. */
  sunset: string;
  /** True when these are the day's forecast figures rather than "now". */
  forecast: boolean;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Reads an Open-Meteo answer. "Now" when `current` is there, else the day's
 * forecast (its high, feels-like high, strongest wind and dominant direction).
 * `null` for anything incomplete, which hides the card.
 */
export function readWeather(data: unknown): WeatherReading | null {
  if (!data || typeof data !== "object") return null;
  const { current, daily } = data as {
    current?: Record<string, unknown>;
    daily?: Record<string, unknown[] | undefined>;
  };
  const first = (key: string) => (Array.isArray(daily?.[key]) ? daily[key][0] : undefined);
  const sunsetIso = first("sunset");
  const sunset = typeof sunsetIso === "string" ? (sunsetIso.split("T")[1] ?? "") : "";

  if (current) {
    const tempC = num(current.temperature_2m);
    const apparentC = num(current.apparent_temperature);
    const windKmh = num(current.wind_speed_10m);
    const windDeg = num(current.wind_direction_10m);
    const weatherCode = num(current.weather_code);
    if (
      tempC === null ||
      apparentC === null ||
      windKmh === null ||
      windDeg === null ||
      weatherCode === null
    ) {
      return null;
    }
    return {
      tempC: Math.round(tempC),
      apparentC: Math.round(apparentC),
      windKmh: Math.round(windKmh),
      windDeg,
      weatherCode,
      sunset,
      forecast: false,
    };
  }

  const tempC = num(first("temperature_2m_max"));
  const apparentC = num(first("apparent_temperature_max"));
  const windKmh = num(first("wind_speed_10m_max"));
  const windDeg = num(first("wind_direction_10m_dominant"));
  const weatherCode = num(first("weather_code"));
  if (
    tempC === null ||
    apparentC === null ||
    windKmh === null ||
    windDeg === null ||
    weatherCode === null
  ) {
    return null;
  }
  return {
    tempC: Math.round(tempC),
    apparentC: Math.round(apparentC),
    windKmh: Math.round(windKmh),
    windDeg,
    weatherCode,
    sunset,
    forecast: true,
  };
}
