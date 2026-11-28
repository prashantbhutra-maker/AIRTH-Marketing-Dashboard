/**
 * Air quality — the demand driver behind an air purifier business.
 *
 * Source is Open-Meteo, chosen over WAQI for one reason: WAQI's feed returns
 * only the current reading, so building on it means starting from no history
 * and waiting a full pollution season before the relationship between air
 * quality and sales can be measured at all. Open-Meteo serves hourly history
 * back years, free and without a key, so the question can be asked against the
 * two years of orders already stored.
 *
 * Hourly readings are reduced to a day here rather than in the database. A day
 * needs two numbers, not twenty-four: the mean, which is what people were
 * breathing, and the peak, which is what they noticed and what the news
 * reports. A day averaging 90 with a spike to 300 is a different day from one
 * flat at 90, and only the second number tells them apart.
 */

import { requestJson } from "@/lib/http/client";
import { AIR_ZONES, categoryForPm25, type AirZone } from "@/lib/metrics/air-zones";

const ENDPOINT = "https://air-quality-api.open-meteo.com/v1/air-quality";

/** Days per request. Wide enough to be few calls, short enough to stay well inside a URL. */
const CHUNK_DAYS = 92;

export type AirQualityDay = {
  date: string;
  zone: string;
  state: string;
  pm25Mean: number | null;
  pm25Peak: number | null;
  pm10Mean: number | null;
  category: string | null;
  /**
   * Hourly PM2.5 values behind the day's figures. The daily run keeps a day
   * with 18 or more (today's later hours may not be in yet); a repair of
   * finished days requires all 24, which the provider returns for every past
   * day — 27 zones × 13 days checked on 28 Nov 2026.
   */
  hours: number;
};

type AirQualityResponse = {
  hourly?: { time?: string[]; pm2_5?: Array<number | null>; pm10?: Array<number | null> };
  error?: boolean;
  reason?: string;
};

const mean = (values: number[]): number | null =>
  values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

const round1 = (value: number | null): number | null =>
  value === null ? null : Math.round(value * 10) / 10;

/** Inclusive day windows, so a long backfill is several requests rather than one enormous one. */
function windows(startDate: string, endDate: string): Array<{ from: string; to: string }> {
  const out: Array<{ from: string; to: string }> = [];
  const end = new Date(`${endDate}T00:00:00Z`);
  let cursor = new Date(`${startDate}T00:00:00Z`);

  while (cursor <= end) {
    const stop = new Date(cursor);
    stop.setUTCDate(stop.getUTCDate() + CHUNK_DAYS - 1);
    out.push({
      from: cursor.toISOString().slice(0, 10),
      to: (stop > end ? end : stop).toISOString().slice(0, 10),
    });
    cursor = new Date(stop);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

async function fetchZone(zone: AirZone, startDate: string, endDate: string): Promise<AirQualityDay[]> {
  const days = new Map<string, { pm25: number[]; pm10: number[] }>();

  for (const window of windows(startDate, endDate)) {
    const params = new URLSearchParams({
      latitude: String(zone.latitude),
      longitude: String(zone.longitude),
      hourly: "pm2_5,pm10",
      start_date: window.from,
      end_date: window.to,
      // Asked for in the reporting zone so an hour lands on the day it belongs
      // to. Requesting UTC would put five and a half hours of every Indian
      // evening onto the following date.
      timezone: "Asia/Kolkata",
    });

    const body = await requestJson<AirQualityResponse>({
      platform: "air-quality",
      url: `${ENDPOINT}?${params.toString()}`,
      timeoutMs: 30_000,
      attempts: 3,
    });

    if (body.error) throw new Error(`Open-Meteo: ${body.reason ?? "request rejected"}`);

    const times = body.hourly?.time ?? [];
    const pm25 = body.hourly?.pm2_5 ?? [];
    const pm10 = body.hourly?.pm10 ?? [];

    for (let index = 0; index < times.length; index++) {
      // "2026-11-12T14:00" — the date is already local, so it is taken as-is.
      const date = times[index].slice(0, 10);
      const entry = days.get(date) ?? { pm25: [], pm10: [] };
      const fine = pm25[index];
      const coarse = pm10[index];
      if (typeof fine === "number") entry.pm25.push(fine);
      if (typeof coarse === "number") entry.pm10.push(coarse);
      days.set(date, entry);
    }
  }

  return [...days.entries()]
    // A day with only a few readings is a partial day, not a quiet one, and
    // averaging four hours of it would understate or overstate at random.
    .filter(([, values]) => values.pm25.length >= 18)
    .map(([date, values]) => {
      const pm25Mean = mean(values.pm25);
      return {
        date,
        zone: zone.zone,
        state: zone.state,
        pm25Mean: round1(pm25Mean),
        pm25Peak: round1(values.pm25.length ? Math.max(...values.pm25) : null),
        pm10Mean: round1(mean(values.pm10)),
        category: categoryForPm25(pm25Mean),
        hours: values.pm25.length,
      };
    })
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Daily air quality for every zone in a date range.
 *
 * Zones are fetched in sequence rather than at once. This is a free service
 * with no key, and twenty-five simultaneous multi-month requests is the kind of
 * thing that gets an address blocked; the whole set still completes in seconds.
 */
export async function fetchAirQuality(startDate: string, endDate: string): Promise<{
  rows: AirQualityDay[];
  failures: string[];
}> {
  const rows: AirQualityDay[] = [];
  const failures: string[] = [];

  for (const zone of AIR_ZONES) {
    try {
      rows.push(...(await fetchZone(zone, startDate, endDate)));
    } catch (error) {
      // One zone failing must not lose the other twenty-four.
      failures.push(`${zone.zone}: ${error instanceof Error ? error.message : "failed"}`);
    }
  }

  return { rows, failures };
}

/** No credentials to check — the source needs none. */
export function configured(): boolean {
  return true;
}
