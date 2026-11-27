/**
 * Air quality — turning stored readings into something readable per zone.
 *
 * The readings are a demand signal, not a weather report: this business sells
 * air purifiers, so what matters is how bad a zone's air was, how far that
 * sits from its own normal, and whether orders actually followed. The last of
 * those is the one that is easy to get wrong, and it is handled elsewhere —
 * `aqiEffectByZone` in lib/insights measures it against a seasonal control,
 * because both air and sales worsen in November and a naive correlation would
 * credit the air for the calendar.
 *
 * Nothing here infers anything. It counts, ranks, and averages what is stored.
 */

/** CPCB bands, worst first. The order is the display order. */
export const AIR_CATEGORIES = ["Severe", "Very Poor", "Poor", "Moderate", "Satisfactory", "Good"] as const;
export type AirCategory = (typeof AIR_CATEGORIES)[number];

export type AirQualityRow = {
  date: string;
  zone: string;
  state: string;
  pm25Mean: number | null;
  pm25Peak: number | null;
  pm10Mean: number | null;
  category: string | null;
};

export type ZoneSummary = {
  zone: string;
  state: string;
  /** Mean of the daily means across the range. */
  pm25Mean: number | null;
  /** The worst single day's mean, and when. */
  worstDay: { date: string; pm25: number } | null;
  /** Highest hourly peak seen in the range. */
  peak: number | null;
  /** Most recent reading in the range, which is what "right now" means here. */
  latest: { date: string; pm25: number | null; category: string | null } | null;
  /** Days in each CPCB band. */
  days: number;
  byCategory: Record<string, number>;
  /** Days at Poor or worse — the ones a customer would notice. */
  unhealthyDays: number;
};

const num = (value: number | null | undefined): number | null =>
  value === null || value === undefined || !Number.isFinite(value) ? null : value;

const average = (values: number[]): number | null =>
  values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;

/** Poor (>90 µg/m³) is where CPCB says breathing discomfort begins for most people. */
export function isUnhealthy(category: string | null): boolean {
  return category === "Poor" || category === "Very Poor" || category === "Severe";
}

/**
 * One summary per zone, worst air first.
 *
 * Ranked on the range mean rather than the latest reading: a single bad day
 * should not put a normally clean city at the top of a table someone is using
 * to decide where to advertise.
 */
export function summariseZones(rows: AirQualityRow[]): ZoneSummary[] {
  const byZone = new Map<string, AirQualityRow[]>();
  for (const row of rows) {
    const list = byZone.get(row.zone);
    if (list) list.push(row);
    else byZone.set(row.zone, [row]);
  }

  const summaries: ZoneSummary[] = [];
  for (const [zone, zoneRows] of byZone) {
    const sorted = [...zoneRows].sort((a, b) => a.date.localeCompare(b.date));
    const means = sorted.map((row) => num(row.pm25Mean)).filter((value): value is number => value !== null);
    const peaks = sorted.map((row) => num(row.pm25Peak)).filter((value): value is number => value !== null);

    let worstDay: ZoneSummary["worstDay"] = null;
    for (const row of sorted) {
      const value = num(row.pm25Mean);
      if (value === null) continue;
      if (!worstDay || value > worstDay.pm25) worstDay = { date: row.date, pm25: value };
    }

    const byCategory: Record<string, number> = {};
    let unhealthyDays = 0;
    for (const row of sorted) {
      if (!row.category) continue;
      byCategory[row.category] = (byCategory[row.category] ?? 0) + 1;
      if (isUnhealthy(row.category)) unhealthyDays++;
    }

    const last = sorted.at(-1) ?? null;
    summaries.push({
      zone,
      state: sorted[0]?.state ?? "",
      pm25Mean: average(means),
      worstDay,
      peak: peaks.length ? Math.max(...peaks) : null,
      latest: last ? { date: last.date, pm25: num(last.pm25Mean), category: last.category } : null,
      days: sorted.length,
      byCategory,
      unhealthyDays,
    });
  }

  // Zones with no usable readings sort last rather than appearing to be clean.
  return summaries.sort((a, b) => (b.pm25Mean ?? -1) - (a.pm25Mean ?? -1));
}

/** The national picture across every zone, for the headline tiles. */
export function overallAir(summaries: ZoneSummary[]): {
  zones: number;
  worst: ZoneSummary | null;
  cleanest: ZoneSummary | null;
  pm25Mean: number | null;
  unhealthyZones: number;
} {
  const measured = summaries.filter((item) => item.pm25Mean !== null);
  return {
    zones: summaries.length,
    worst: measured[0] ?? null,
    cleanest: measured.at(-1) ?? null,
    pm25Mean: average(measured.map((item) => item.pm25Mean as number)),
    // Zones whose average day across the range sits at Poor or worse.
    unhealthyZones: measured.filter((item) => (item.pm25Mean as number) > 90).length,
  };
}

/**
 * A zone's daily series, gap-filled so a missing day is visible.
 *
 * A chart that silently skips days compresses an outage into a smooth line,
 * which is how a broken connector comes to look like clean air.
 */
export function zoneSeries(rows: AirQualityRow[], zone: string): Array<{ date: string; pm25: number | null; peak: number | null }> {
  return rows
    .filter((row) => row.zone === zone)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((row) => ({ date: row.date, pm25: num(row.pm25Mean), peak: num(row.pm25Peak) }));
}

/** What the readings cover, for a screen to state. Null when nothing is stored at all. */
export type AirCoverage = { first: string; last: string; days: number } | null;

const DAY_MS = 86_400_000;
const daysFromTo = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
const longDate = (iso: string): string =>
  new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
    .format(new Date(`${iso}T00:00:00Z`));

/**
 * Why a range shows no readings, said precisely.
 *
 * On 27 November 2026 the Air Quality screen answered a week with no rows by
 * saying no readings were stored and recommending a backfill — while 834 days
 * were stored and the fact was that collection had stopped on the 12th, when
 * the scheduled sync stopped completing. The same words for "nothing was ever
 * collected" and "collection stopped a fortnight ago" send a reader to the
 * wrong remedy. These are different sentences for different facts, and none
 * of them calls an absent reading clean air.
 */
export function emptyRangeMessage(coverage: AirCoverage, start: string, end: string, today: string): string {
  if (!coverage) {
    return "No PM2.5 readings are stored at all. Run the air-quality backfill from Maintenance; " +
      "the daily sync keeps it current after that.";
  }
  const stored = `${coverage.days.toLocaleString("en-IN")} days of readings are stored, ` +
    `${longDate(coverage.first)} to ${longDate(coverage.last)}`;
  if (start > coverage.last) {
    const age = daysFromTo(coverage.last, today);
    return `${stored}, and none fall inside this range. The newest reading is ${age} day${age === 1 ? "" : "s"} old: ` +
      `nothing has been collected since ${longDate(coverage.last)}, which is missing data, not clean air. ` +
      "The scheduled sync writes the last three days once it is completing; the days before that need " +
      "the air-quality backfill from Maintenance.";
  }
  if (end < coverage.first) {
    return `${stored}; this range ends before the first of them. Earlier dates need the air-quality ` +
      "backfill from Maintenance, if the provider has them.";
  }
  return `${stored}, but none inside this range — a gap in collection, not clean air. ` +
    "The air-quality backfill from Maintenance fills it.";
}

/**
 * The panel subtitle when readings exist: what they cover, and whether the
 * newest one is current. The daily sync writes each day as it happens, so a
 * newest reading more than two days old means the schedule is not completing.
 */
export function coverageNote(coverage: AirCoverage, start: string, end: string, today: string): string {
  const base = "Daily PM2.5 per zone";
  if (!coverage) return base;
  const partial = coverage.first > start || coverage.last < end;
  const age = daysFromTo(coverage.last, today);
  const stale = age > 2 ? ` · newest reading ${age} days old` : "";
  return partial
    ? `${base} · showing ${longDate(coverage.first)}–${longDate(coverage.last)}, the only readings stored inside this range${stale}`
    : `${base} · ${coverage.days.toLocaleString("en-IN")} days stored${stale}`;
}
