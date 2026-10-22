/**
 * Date range resolution for the dashboard.
 *
 * All arithmetic is done on ISO date strings in UTC, never on locally-parsed
 * Date objects. `new Date("2026-08-26T00:00:00")` is parsed in the *browser's*
 * timezone — so the same click produces a different range for someone whose
 * laptop is set to another zone. The business reports in Asia/Kolkata, and that
 * is the only zone this module recognises.
 *
 * Two rules matter more than the rest:
 *
 *  1. The comparison period is always the same number of CALENDAR days as the
 *     selected period, immediately before it. Deriving its length from how many
 *     rows came back means a range with missing days is compared against a
 *     shorter one, and every percentage on screen is quietly wrong.
 *
 *  2. A range is clamped to the data that actually exists, and says so. Silently
 *     returning nothing is indistinguishable from a genuine zero.
 */

import type { Day, Preset } from "./types";

export const REPORTING_TIME_ZONE = "Asia/Kolkata";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Today's calendar date in the reporting zone, regardless of the viewer's clock. */
export function todayInReportingZone(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: REPORTING_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** Adds days to an ISO date. UTC-based, so it never drifts across a DST edge. */
export function addDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Same calendar date, `years` earlier. 29 February falls back to the 28th. */
export function shiftYears(isoDate: string, years: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const target = y - years;
  const lastOfMonth = new Date(Date.UTC(target, m, 0)).getUTCDate();
  const day = Math.min(d, lastOfMonth);
  return `${target}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Inclusive calendar-day count between two ISO dates. */
export function daysBetween(start: string, end: string): number {
  // Date.UTC takes a 0-indexed month, so the month must be decremented. Spreading
  // the split date straight in shifts both ends forward one month, which cancels
  // out within a month and silently does not across one — a 30-day comparison
  // window came back as 31.
  const [ay, am, ad] = start.split("-").map(Number);
  const [by, bm, bd] = end.split("-").map(Number);
  const a = Date.UTC(ay, am - 1, ad);
  const b = Date.UTC(by, bm - 1, bd);
  return Math.round((b - a) / 86_400_000) + 1;
}

export const isValidDate = (value: string): boolean => {
  if (!ISO_DATE.test(value)) return false;
  // Rejects 2026-02-31, which the regex alone would accept.
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
};

export type PresetSpec = {
  id: Preset;
  label: string;
  days: number;
  /** Days to step back from the newest data before the window starts. */
  offset?: number;
};

/**
 * `days` is the calendar span. "Today" is 1 day ending at the newest data;
 * "Yesterday" is 1 day ending the day before that.
 */
export const PRESETS: PresetSpec[] = [
  { id: "today", label: "Today", days: 1 },
  { id: "yesterday", label: "Yesterday", days: 1, offset: 1 },
  { id: "7d", label: "7D", days: 7 },
  { id: "14d", label: "14D", days: 14 },
  { id: "30d", label: "30D", days: 30 },
  { id: "90d", label: "90D", days: 90 },
  { id: "month", label: "This Month", days: 0 },
  { id: "year", label: "This Year", days: 0 },
  { id: "all", label: "All Time", days: 0 },
];

export type AvailableRange = { first: string; last: string } | null;

export type ResolvedRange = {
  start: string;
  end: string;
  priorStart: string;
  priorEnd: string;
  /** Calendar days in the selected period. The comparison period matches it. */
  days: number;
  /** Set when the request was adjusted, so the UI can explain itself. */
  notice: string | null;
  /**
   * The earliest date this selection and its comparison would need, before any
   * clamping — including the prior-year window a calendar preset implies.
   *
   * Deliberately *not* clamped to the loaded data. The client widens its
   * history from this, and a clamped value would feed back into itself: the
   * window could only ever ask for what it already had, which is how "This
   * Year" pinned itself to the loaded 120 days and reported June as January.
   */
  requiredStart: string;
  /**
   * Whether the comparison window is actually covered by the data.
   *
   * A comparison period can be computed for any selection; that is arithmetic.
   * Whether rows exist for it is a separate question, and the answer was never
   * asked. When the prior window reaches back before the stored history every
   * metric divides by an absent total, and the screen reports +100% growth and
   * "₹0 prior" for a business that was trading normally.
   */
  comparisonComplete: boolean;
  /**
   * What the comparison window represents, so the screen can say so.
   *
   * A rolling window compares against the days immediately before it, which is
   * what "the last 7 days" implies. A calendar window must not: "This Year" set
   * against the 271 days before January would have measured a mostly off-season
   * year against one containing the whole pollution season, and reported the
   * difference as performance.
   */
  comparison: "preceding" | "same-period-last-year" | "none";
};

export type RangeRequest = {
  preset: Preset;
  customStart?: string;
  customEnd?: string;
  compareStart?: string;
  compareEnd?: string;
  /** Earliest and latest dates present in the data. */
  available: AvailableRange;
  /** Injectable for tests. */
  today?: string;
};

const EMPTY: ResolvedRange = {
  start: "",
  end: "",
  priorStart: "",
  priorEnd: "",
  days: 0,
  notice: null,
  requiredStart: "",
  comparisonComplete: false,
  comparison: "none",
};

/**
 * Resolves a request into a concrete range plus its comparison window.
 *
 * Never throws and never returns an invalid range: bad input is corrected and
 * reported through `notice` rather than failing.
 */
export function resolveRange(request: RangeRequest): ResolvedRange {
  const { preset, available } = request;
  if (!available) return EMPTY;

  const today = request.today ?? todayInReportingZone();
  const notices: string[] = [];

  // The latest date worth showing: never the future, never past the data.
  const dataEnd = available.last < today ? available.last : today;
  const dataStart = available.first;

  let start: string;
  let end: string;

  if (preset === "custom") {
    const rawStart = request.customStart ?? "";
    const rawEnd = request.customEnd ?? "";

    // A half-filled custom range is normal while typing — fall back rather than
    // showing nothing.
    if (!isValidDate(rawStart) && !isValidDate(rawEnd)) {
      end = dataEnd;
      start = addDays(end, -6);
    } else if (!isValidDate(rawStart)) {
      end = rawEnd;
      start = addDays(end, -6);
    } else if (!isValidDate(rawEnd)) {
      start = rawStart;
      end = dataEnd < start ? start : dataEnd;
    } else {
      start = rawStart;
      end = rawEnd;
    }

    if (start > end) {
      // Someone picked them the wrong way round; honour the intent.
      [start, end] = [end, start];
      notices.push("Start and end dates were swapped.");
    }
  } else if (preset === "month") {
    end = dataEnd;
    start = `${dataEnd.slice(0, 7)}-01`;
  } else if (preset === "year") {
    end = dataEnd;
    start = `${dataEnd.slice(0, 4)}-01-01`;
  } else if (preset === "all") {
    start = dataStart;
    end = dataEnd;
  } else {
    const spec = PRESETS.find((item) => item.id === preset) ?? PRESETS[2];
    // Presets anchor to the newest data, not to today. If a sync is a day
    // behind, "7D" should still show seven days of data rather than six plus a
    // blank one.
    end = addDays(dataEnd, -(spec.offset ?? 0));
    start = addDays(end, -(spec.days - 1));
  }

  // Captured before the clamp below rewrites them. What the selection asked
  // for has to survive, or the client can never discover it needs more.
  const desiredStart = start;
  const desiredEnd = end;

  // Clamp into what exists, explaining any adjustment.
  if (end > dataEnd) {
    end = dataEnd;
    notices.push(`No data after ${dataEnd}.`);
  }
  if (start < dataStart) {
    start = dataStart;
    notices.push(`Data begins ${dataStart}.`);
  }
  if (start > end) {
    // The whole requested window sits outside the data.
    start = end;
    notices.push("The selected range is outside the available data.");
  }

  const days = daysBetween(start, end);

  // Comparison window: explicit if given and valid, otherwise the same number of
  // calendar days immediately before the selection.
  let priorEnd: string;
  let priorStart: string;

  const hasExplicit =
    isValidDate(request.compareStart ?? "") && isValidDate(request.compareEnd ?? "");

  let comparison: ResolvedRange["comparison"];

  if (hasExplicit) {
    priorStart = request.compareStart!;
    priorEnd = request.compareEnd!;
    if (priorStart > priorEnd) [priorStart, priorEnd] = [priorEnd, priorStart];
    comparison = "preceding";
  } else if (preset === "all") {
    // Everything ever recorded has nothing before it. Inventing a window there
    // reads every figure against zero and reports the business as up 100%.
    priorStart = "";
    priorEnd = "";
    comparison = "none";
  } else if (preset === "month" || preset === "year") {
    // The same calendar stretch a year earlier. For a business whose demand
    // multiplies in winter, the months immediately before a calendar period are
    // a different season, and comparing against them measures the calendar
    // rather than the company.
    priorStart = shiftYears(start, 1);
    priorEnd = shiftYears(end, 1);
    comparison = "same-period-last-year";
  } else {
    priorEnd = addDays(start, -1);
    priorStart = addDays(priorEnd, -(days - 1));
    comparison = "preceding";
  }

  // What this selection would need if the history were long enough.
  //
  // Built from the desired window, never the clamped one, and it accounts for
  // the comparison period: "This Year" against the same period last year
  // reaches back to January of the previous year, which is nearly two years of
  // rows even though the selection itself is ten months.
  let requiredStart: string;
  if (preset === "all") {
    requiredStart = dataStart;
  } else if (hasExplicit) {
    requiredStart = priorStart < desiredStart ? priorStart : desiredStart;
  } else if (preset === "month" || preset === "year") {
    requiredStart = shiftYears(desiredStart, 1);
  } else {
    const desiredDays = daysBetween(desiredStart, desiredEnd);
    requiredStart = addDays(desiredStart, -desiredDays);
  }

  // Sound only when the whole prior window sits inside the data. A partially
  // covered comparison is worse than none: it looks precise and understates
  // the earlier period by however much is missing.
  const comparisonComplete =
    comparison !== "none" && Boolean(priorStart) && priorStart >= dataStart && priorEnd <= dataEnd;

  return {
    start,
    end,
    priorStart,
    priorEnd,
    days,
    notice: notices.length ? notices.join(" ") : null,
    requiredStart,
    comparisonComplete,
    comparison,
  };
}

/** Rows falling inside an inclusive range. Assumes ISO dates, so string compare is safe. */
export function rowsInRange(rows: Day[], start: string, end: string): Day[] {
  if (!start || !end) return [];
  return rows.filter((row) => row.date >= start && row.date <= end);
}

/** Earliest and latest dates present, or null when there are none. */
export function availableFrom(rows: Day[]): AvailableRange {
  if (rows.length === 0) return null;
  let first = rows[0].date;
  let last = rows[0].date;
  for (const row of rows) {
    if (row.date < first) first = row.date;
    if (row.date > last) last = row.date;
  }
  return { first, last };
}

/** "18 Aug 2026". Empty string in, em dash out. */
export function formatDate(value: string): string {
  if (!isValidDate(value)) return "—";
  const [y, m, d] = value.split("-").map(Number);
  return new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(y, m - 1, d)));
}
