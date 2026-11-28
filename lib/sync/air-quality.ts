/**
 * Air quality sync — readings into the store.
 *
 * Orchestration only, in the same shape as the other syncs: the connector
 * fetches and normalises, this writes. Nothing here decides what a reading
 * means, and nothing here joins it to sales; that belongs further along, and
 * only once the relationship has been measured rather than assumed.
 *
 * Two modes, because two callers want different things from a failure.
 *
 * The scheduled run (no options) keeps what it got: one zone failing must not
 * cost the other twenty-six their day, and tomorrow's run fetches the window
 * again. A repair — the Maintenance backfill or a rebuild month, both reached
 * through the registry — is `strict`: it is filling a hole on purpose, so a
 * hole left half-filled is a second problem dressed as a fix. Strict mode
 * checks that every configured zone returned all 24 hourly readings for every
 * requested date BEFORE anything is written, and writes nothing at all if one
 * did not. It never fills, interpolates or substitutes a reading.
 *
 * And it never claims to know what it cannot. A write whose acknowledgement is
 * lost may still have committed, so that is reported as an UNKNOWN outcome to
 * be settled by re-reading the range — never retried, never rolled back here.
 */

import { requireSql, type SqlClient } from "@/lib/db/client";
import { upsert, MAX_PARAMS } from "@/lib/db/upsert";
import { fetchAirQuality, type AirQualityDay } from "@/lib/connectors/air-quality";
import { AIR_ZONES } from "@/lib/metrics/air-zones";
import { today } from "@/lib/metrics/range";

export type AirQualitySyncResult = {
  rowsWritten: number;
  zones: number;
  warnings: string[];
};

export type AirQualitySyncOptions = {
  /** All or nothing: refuse to write unless every zone has every date, all 24 hours. */
  strict?: boolean;
  /**
   * Strict only: the range must hold no rows before the write. A re-run after
   * an unacknowledged write that did commit is then refused, not repeated.
   */
  expectEmpty?: boolean;
  /** Injected by tests only. */
  fetch?: typeof fetchAirQuality;
  client?: SqlClient | null;
  today?: string;
};

const COLUMNS = ["date", "zone", "state", "pm25_mean", "pm25_peak", "pm10_mean", "category"];

/** A finished day in Asia/Kolkata, which has no daylight saving. */
export const HOURS_PER_DAY = 24;

/**
 * The write was sent and its result never came back. It may have committed.
 * Nothing is retried or rolled back: re-read the range and the run record first.
 */
export class UnknownWriteOutcomeError extends Error {
  constructor(startDate: string, endDate: string, expected: number, cause: unknown) {
    super(
      `UNKNOWN WRITE OUTCOME for air quality ${startDate} to ${endDate}: the write of ${expected} rows ` +
      `was sent but not confirmed (${cause instanceof Error ? cause.message : String(cause)}). It may have ` +
      `committed. Do not retry. Re-read the range and the backfill run record, then decide.`,
    );
    this.name = "UnknownWriteOutcomeError";
  }
}

/** The write reported success but the range does not hold what was written. Investigate before anything else. */
export class UnexpectedWriteStateError extends Error {
  constructor(startDate: string, endDate: string, expected: number, found: number) {
    super(
      `UNEXPECTED STATE after the air-quality write for ${startDate} to ${endDate}: expected ${expected} rows ` +
      `in the range, found ${found}. Stop and investigate; do not retry or roll back automatically.`,
    );
    this.name = "UnexpectedWriteStateError";
  }
}

/** A strict repair that found something missing or wrong. Nothing was written. */
export class IncompleteAirQualityError extends Error {
  readonly problems: string[];
  constructor(startDate: string, endDate: string, problems: string[]) {
    const shown = problems.slice(0, 25);
    super(
      `Air-quality repair for ${startDate} to ${endDate} refused; nothing was written. ` +
      `${problems.length} problem(s): ${shown.join("; ")}` +
      (problems.length > shown.length ? `; and ${problems.length - shown.length} more` : ""),
    );
    this.name = "IncompleteAirQualityError";
    this.problems = problems;
  }
}

function datesBetween(startDate: string, endDate: string): string[] {
  const out: string[] = [];
  for (let d = new Date(`${startDate}T00:00:00Z`); d <= new Date(`${endDate}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

const valid = (value: number | null) => value !== null && Number.isFinite(value) && value >= 0;

/**
 * Everything that stops a strict repair, as sentences naming zone, date and
 * reason. Empty means every configured zone has exactly one valid reading for
 * every requested date and nothing outside the range came back.
 */
export function completenessProblems(
  rows: AirQualityDay[],
  failures: string[],
  startDate: string,
  endDate: string,
  zones: ReadonlyArray<{ zone: string }> = AIR_ZONES,
): string[] {
  const problems = failures.map((failure) => `request failed — ${failure}`);
  const dates = datesBetween(startDate, endDate);
  const expected = new Set(zones.map((z) => z.zone));
  const seen = new Map<string, number>();
  for (const row of rows) {
    const key = `${row.zone}|${row.date}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
    if (!expected.has(row.zone)) problems.push(`${row.zone} ${row.date}: not a configured zone`);
    if (row.date < startDate || row.date > endDate) problems.push(`${row.zone} ${row.date}: outside the requested range`);
    if (!valid(row.pm25Mean) || !valid(row.pm25Peak)) problems.push(`${row.zone} ${row.date}: invalid PM2.5 value`);
    if (row.hours !== HOURS_PER_DAY) {
      problems.push(`${row.zone} ${row.date}: only ${row.hours} of ${HOURS_PER_DAY} hourly PM2.5 values`);
    }
  }
  for (const [key, count] of seen) {
    if (count > 1) problems.push(`${key.replace("|", " ")}: returned ${count} times`);
  }
  const failedZones = new Set(failures.map((f) => f.split(":")[0]));
  for (const zone of expected) {
    // A zone whose request failed is already named once; listing each of its
    // dates as well would bury the reason under the consequence.
    if (failedZones.has(zone)) continue;
    for (const date of dates) {
      if (!seen.has(`${zone}|${date}`)) {
        problems.push(`${zone} ${date}: no day returned (fewer than 18 of ${HOURS_PER_DAY} hourly PM2.5 values, or none)`);
      }
    }
  }
  return problems;
}

export async function syncAirQuality(
  startDate: string,
  endDate: string,
  options: AirQualitySyncOptions = {},
): Promise<AirQualitySyncResult> {
  const fetchFn = options.fetch ?? fetchAirQuality;

  if (options.strict) {
    // Refused before any request: a range reaching today holds forecast hours,
    // which a repair must not store as readings.
    const now = options.today ?? today();
    if (!(startDate <= endDate)) throw new IncompleteAirQualityError(startDate, endDate, ["start is after end"]);
    if (endDate >= now) {
      throw new IncompleteAirQualityError(startDate, endDate, [
        `the range reaches ${endDate}, and only days before today (${now}) are complete; later hours are forecasts`,
      ]);
    }
  }

  const sql = options.client ?? requireSql();
  const rangeCount = async () => Number((await sql`
    SELECT count(*)::int AS n FROM air_quality_daily WHERE date BETWEEN ${startDate}::date AND ${endDate}::date
  `)[0]?.n ?? 0);

  if (options.strict && options.expectEmpty) {
    const existing = await rangeCount();
    if (existing !== 0) {
      throw new IncompleteAirQualityError(startDate, endDate, [
        `the range already holds ${existing} row(s) and this repair expects none; re-read the range and the ` +
        `last backfill run before deciding anything`,
      ]);
    }
  }

  const { rows, failures } = await fetchFn(startDate, endDate);

  if (options.strict) {
    const problems = completenessProblems(rows, failures, startDate, endDate);
    // One statement is what makes the write all-or-nothing; a range too big for
    // one would be written in pieces, so it is refused rather than split.
    if (rows.length * COLUMNS.length > MAX_PARAMS) {
      problems.push(`${rows.length} rows cannot be written in one statement; request a shorter range`);
    }
    if (problems.length) throw new IncompleteAirQualityError(startDate, endDate, problems);
  }

  if (rows.length === 0) {
    return { rowsWritten: 0, zones: 0, warnings: failures };
  }

  const write = () => upsert(sql, {
    table: "air_quality_daily",
    columns: COLUMNS,
    conflict: ["date", "zone"],
    rows: rows.map((row) => [
      row.date, row.zone, row.state, row.pm25Mean, row.pm25Peak, row.pm10Mean, row.category,
    ]),
  });

  if (!options.strict) {
    const rowsWritten = await write();
    return { rowsWritten, zones: new Set(rows.map((row) => row.zone)).size, warnings: failures };
  }

  // Strict: one statement, sent once. A lost acknowledgement is not a failure
  // to write; it is not knowing. Confirmed by re-reading, never by assuming.
  let rowsWritten: number;
  try {
    rowsWritten = await write();
  } catch (error) {
    throw new UnknownWriteOutcomeError(startDate, endDate, rows.length, error);
  }
  let found: number;
  try {
    found = await rangeCount();
  } catch (error) {
    throw new UnknownWriteOutcomeError(startDate, endDate, rows.length, error);
  }
  const expectedInRange = options.expectEmpty ? rows.length : found;
  if (found !== expectedInRange || found < rows.length) {
    throw new UnexpectedWriteStateError(startDate, endDate, rows.length, found);
  }

  return {
    rowsWritten,
    zones: new Set(rows.map((row) => row.zone)).size,
    warnings: failures,
  };
}
