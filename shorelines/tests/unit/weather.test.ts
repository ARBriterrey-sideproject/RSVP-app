import { describe, expect, it } from "vitest";
import {
  daysBetween,
  forecastable,
  readWeather,
  weatherPoint,
  weatherRequestUrl,
} from "@/lib/wedding/weather";

const TOWN = { lat: 19.264, lng: 84.902 };
const VENUE = { lat: 19.259, lng: 84.907 };

describe("weatherPoint", () => {
  it("takes the first event that names its venue, in priority order", () => {
    expect(weatherPoint([undefined, { coordinates: VENUE }, {}], TOWN)).toEqual(VENUE);
  });
  it("falls back to the destination when no event has coordinates", () => {
    expect(weatherPoint([undefined, {}], TOWN)).toEqual(TOWN);
    expect(
      weatherPoint([{ coordinates: { lat: Number.NaN, lng: 1 } }], TOWN)
    ).toEqual(TOWN);
  });
});

describe("forecastable", () => {
  it("covers today through 15 days ahead and 92 days back", () => {
    expect(daysBetween("2026-12-21", "2026-12-29")).toBe(8);
    expect(forecastable("2026-12-29", "2026-12-21")).toBe(true);
    expect(forecastable("2027-01-05", "2026-12-21")).toBe(true);
    expect(forecastable("2027-01-06", "2026-12-21")).toBe(false);
    expect(forecastable("2026-09-20", "2026-12-21")).toBe(true);
    expect(forecastable("2026-09-19", "2026-12-21")).toBe(false);
    expect(forecastable("not-a-day", "2026-12-21")).toBe(false);
  });
});

describe("weatherRequestUrl", () => {
  it("asks for the viewed day's forecast at the venue, and 'now' only for today", () => {
    const forecast = new URL(
      weatherRequestUrl({ point: VENUE, timeZone: "Asia/Kolkata", day: "2026-12-29", includeCurrent: false })
    );
    expect(forecast.searchParams.get("latitude")).toBe("19.2590");
    expect(forecast.searchParams.get("longitude")).toBe("84.9070");
    expect(forecast.searchParams.get("start_date")).toBe("2026-12-29");
    expect(forecast.searchParams.get("end_date")).toBe("2026-12-29");
    expect(forecast.searchParams.get("timezone")).toBe("Asia/Kolkata");
    expect(forecast.searchParams.get("daily")).toContain("temperature_2m_max");
    expect(forecast.searchParams.has("current")).toBe(false);

    const today = new URL(
      weatherRequestUrl({ point: VENUE, timeZone: "Asia/Kolkata", day: "2026-12-21", includeCurrent: true })
    );
    expect(today.searchParams.get("current")).toContain("temperature_2m");
  });
});

describe("readWeather", () => {
  const daily = {
    weather_code: [3],
    temperature_2m_max: [27.6],
    apparent_temperature_max: [30.2],
    wind_speed_10m_max: [14.4],
    wind_direction_10m_dominant: [135],
    sunset: ["2026-12-29T17:12"],
  };

  it("reads a day's forecast", () => {
    expect(readWeather({ daily })).toEqual({
      tempC: 28,
      apparentC: 30,
      windKmh: 14,
      windDeg: 135,
      weatherCode: 3,
      sunset: "17:12",
      forecast: true,
    });
  });

  it("prefers 'now' when the answer has it", () => {
    const reading = readWeather({
      daily,
      current: {
        temperature_2m: 24.4,
        apparent_temperature: 25,
        weather_code: 0,
        wind_speed_10m: 9.6,
        wind_direction_10m: 90,
      },
    });
    expect(reading).toMatchObject({ tempC: 24, forecast: false, sunset: "17:12" });
  });

  it("returns null for an error body or a day with no figures", () => {
    expect(readWeather(null)).toBeNull();
    expect(readWeather({ error: true, reason: "out of range" })).toBeNull();
    expect(readWeather({ daily: { ...daily, temperature_2m_max: [null] } })).toBeNull();
  });
});
