/**
 * Spike detection and root-cause decomposition.
 *
 * The question this exists to answer: revenue was Rs 30k yesterday and Rs 70k
 * today — why, and can we cause it again?
 *
 * Two stages, kept separate because they fail differently:
 *
 *   detectSpikes()   which days are genuinely unusual, versus normal variation
 *   explainSpike()   what changed on that day, ranked by how much it accounts for
 *
 * Every explanation is arithmetic on data already collected. Nothing here
 * infers causation: a factor "accounts for" part of a movement, which is a
 * statement about where the money came from, not about what caused it. The
 * distinction matters most for news, which is only ever shown as coincident
 * context — an AQI story the same week is not evidence it drove the sale.
 */

import type { Day, GeoRow, CampaignSummary, NewsItem } from "@/lib/dashboard/types";

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

export type Spike = {
  date: string;
  revenue: number;
  /** What this weekday normally earns, from recent history. */
  expected: number;
  /** Signed difference from expected. */
  delta: number;
  /** Robust standard deviations from expected. Negative for a slump. */
  score: number;
  direction: "spike" | "slump";
  /** Day of week, 0 = Sunday. */
  weekday: number;
};

/** Median. Used throughout instead of the mean, which one spike drags around. */
function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * Median absolute deviation, scaled to be comparable to a standard deviation.
 *
 * Chosen over standard deviation because a few big days would inflate the
 * latter enough to hide the very spikes being looked for.
 */
function robustScale(values: number[]): number {
  if (values.length < 2) return 0;
  const centre = median(values);
  return 1.4826 * median(values.map((value) => Math.abs(value - centre)));
}

const weekdayOf = (isoDate: string): number => {
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
};

export type DetectOptions = {
  /** How many days of history to build the baseline from. */
  lookbackDays?: number;
  /** Deviations from expected before a day counts as unusual. */
  threshold?: number;
  /** Ignore days below this revenue; tiny days produce meaningless ratios. */
  minRevenue?: number;
};

/**
 * Finds days that genuinely stand out.
 *
 * The baseline is per-weekday. Saturday is not unusual for being busier than
 * Tuesday, and comparing it to an all-days average would flag every weekend as
 * a spike and bury the real ones.
 */
export function detectSpikes(rows: Day[], options: DetectOptions = {}): Spike[] {
  const lookbackDays = options.lookbackDays ?? 56;
  const threshold = options.threshold ?? 2;
  const minRevenue = options.minRevenue ?? 1_000;

  const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  const spikes: Spike[] = [];

  for (let index = 0; index < sorted.length; index++) {
    const row = sorted[index];
    const revenue = Number(row.revenue) || 0;
    if (revenue < minRevenue) continue;

    const weekday = weekdayOf(row.date);

    // Same weekday, strictly before this one, inside the lookback.
    const history = sorted
      .slice(0, index)
      .filter((other) => weekdayOf(other.date) === weekday)
      .slice(-Math.ceil(lookbackDays / 7))
      .map((other) => Number(other.revenue) || 0);

    // Four comparable days is the fewest that gives a meaningful median.
    if (history.length < 4) continue;

    const expected = median(history);
    const scale = robustScale(history);
    if (expected <= 0) continue;

    // When history is unusually flat the scale collapses toward zero and every
    // small wobble looks enormous; floor it at 10% of expected.
    const effectiveScale = Math.max(scale, expected * 0.1);
    const delta = revenue - expected;
    const score = delta / effectiveScale;

    if (Math.abs(score) < threshold) continue;

    spikes.push({
      date: row.date,
      revenue,
      expected,
      delta,
      score,
      direction: delta >= 0 ? "spike" : "slump",
      weekday,
    });
  }

  return spikes.sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
}

// ---------------------------------------------------------------------------
// Explanation
// ---------------------------------------------------------------------------

export type Factor = {
  kind: "volume" | "conversion" | "basket" | "geography" | "channel" | "campaign" | "calendar" | "context";
  label: string;
  detail: string;
  /** Rupees of the movement this accounts for. Null when not quantifiable. */
  contribution: number | null;
  /** Share of the total movement, 0–1. Null when not quantifiable. */
  share: number | null;
  /** Whether this is something the team can deliberately do again. */
  actionable: boolean;
};

export type SpikeExplanation = {
  spike: Spike;
  headline: string;
  factors: Factor[];
  /** Coincident news. Context only — never counted as a contribution. */
  context: NewsItem[];
};

export type ExplainContext = {
  /** The spike day and its comparison day. */
  day: Day;
  baseline: Day;
  geoOnDay?: GeoRow[];
  geoOnBaseline?: GeoRow[];
  campaignsOnDay?: CampaignSummary[];
  campaignsOnBaseline?: CampaignSummary[];
  news?: NewsItem[];
};

const money = (value: number) => {
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (abs >= 10_000_000) return `${sign}₹${(abs / 10_000_000).toFixed(2)}Cr`;
  if (abs >= 100_000) return `${sign}₹${(abs / 100_000).toFixed(2)}L`;
  if (abs >= 1_000) return `${sign}₹${(abs / 1_000).toFixed(1)}K`;
  return `${sign}₹${Math.round(abs).toLocaleString("en-IN")}`;
};

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * Splits a revenue movement into traffic, conversion and basket size.
 *
 * Revenue is sessions x conversion rate x average order value, so the change
 * decomposes exactly in log space: the three log ratios sum to the total. That
 * avoids the leftover interaction term a simple difference-of-products leaves
 * behind, which otherwise has to be hidden or hand-waved.
 *
 * Returns null when either day lacks sessions — the decomposition is undefined
 * without them, and guessing would be worse than saying so.
 */
function decomposeMechanics(day: Day, baseline: Day): Factor[] | null {
  const sessions1 = Number(day.sessions) || 0;
  const sessions0 = Number(baseline.sessions) || 0;
  const orders1 = Number(day.orders) || 0;
  const orders0 = Number(baseline.orders) || 0;
  const revenue1 = Number(day.revenue) || 0;
  const revenue0 = Number(baseline.revenue) || 0;

  if (sessions1 <= 0 || sessions0 <= 0 || orders1 <= 0 || orders0 <= 0) return null;
  if (revenue1 <= 0 || revenue0 <= 0) return null;

  const cvr1 = orders1 / sessions1;
  const cvr0 = orders0 / sessions0;
  const aov1 = revenue1 / orders1;
  const aov0 = revenue0 / orders0;

  const logTotal = Math.log(revenue1 / revenue0);
  if (!Number.isFinite(logTotal) || logTotal === 0) return null;

  const parts = [
    { kind: "volume" as const, label: "Traffic", ratio: sessions1 / sessions0,
      detail: `${sessions0.toLocaleString("en-IN")} to ${sessions1.toLocaleString("en-IN")} sessions` },
    { kind: "conversion" as const, label: "Conversion rate", ratio: cvr1 / cvr0,
      detail: `${(cvr0 * 100).toFixed(2)}% to ${(cvr1 * 100).toFixed(2)}%` },
    { kind: "basket" as const, label: "Average order value", ratio: aov1 / aov0,
      detail: `${money(aov0)} to ${money(aov1)}` },
  ];

  const totalDelta = revenue1 - revenue0;

  return parts
    .map((part) => {
      const logPart = Math.log(part.ratio);
      const share = Number.isFinite(logPart) ? logPart / logTotal : 0;
      return {
        kind: part.kind,
        label: part.label,
        detail: part.detail,
        contribution: totalDelta * share,
        share,
        // Traffic and conversion can be deliberately influenced; basket size
        // moves mostly with product mix, which is a slower lever.
        actionable: part.kind !== "basket",
      };
    })
    .filter((factor) => Math.abs(factor.share ?? 0) > 0.02)
    .sort((a, b) => Math.abs(b.contribution ?? 0) - Math.abs(a.contribution ?? 0));
}

/** Segment-level movement: which places or channels the money came from. */
function decomposeSegments<T>(
  onDay: T[],
  onBaseline: T[],
  keyOf: (item: T) => string,
  revenueOf: (item: T) => number,
  kind: Factor["kind"],
  labelPrefix: string,
  totalDelta: number,
  limit = 3,
): Factor[] {
  if (onDay.length === 0) return [];

  const before = new Map<string, number>();
  for (const item of onBaseline) {
    before.set(keyOf(item), (before.get(keyOf(item)) ?? 0) + revenueOf(item));
  }
  const after = new Map<string, number>();
  for (const item of onDay) {
    after.set(keyOf(item), (after.get(keyOf(item)) ?? 0) + revenueOf(item));
  }

  const keys = new Set([...before.keys(), ...after.keys()]);
  const moves = [...keys]
    .map((key) => ({ key, delta: (after.get(key) ?? 0) - (before.get(key) ?? 0) }))
    // Only movements in the same direction as the overall change explain it.
    .filter((move) => (totalDelta >= 0 ? move.delta > 0 : move.delta < 0))
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
    .slice(0, limit);

  return moves.map((move) => ({
    kind,
    label: `${labelPrefix}: ${move.key || "(unattributed)"}`,
    detail: `${move.delta >= 0 ? "+" : ""}${money(move.delta)} versus the comparison day`,
    contribution: move.delta,
    share: totalDelta !== 0 ? move.delta / totalDelta : null,
    actionable: true,
  }));
}

/**
 * Explains one unusual day.
 *
 * Factors are ordered by how much of the movement they account for, so the
 * first line is the answer and the rest is supporting detail.
 */
export function explainSpike(spike: Spike, context: ExplainContext): SpikeExplanation {
  const { day, baseline } = context;
  const totalDelta = (Number(day.revenue) || 0) - (Number(baseline.revenue) || 0);
  const factors: Factor[] = [];

  const mechanics = decomposeMechanics(day, baseline);
  if (mechanics) {
    factors.push(...mechanics);
  } else {
    factors.push({
      kind: "volume",
      label: "Traffic and conversion split unavailable",
      detail:
        "GA4 sessions are missing for one of these days, so the movement cannot be split " +
        "between more visitors and better conversion.",
      contribution: null,
      share: null,
      actionable: false,
    });
  }

  factors.push(
    ...decomposeSegments(
      context.geoOnDay ?? [], context.geoOnBaseline ?? [],
      (row) => row.state || row.city, (row) => Number(row.revenue) || 0,
      "geography", "State", totalDelta,
    ),
  );

  factors.push(
    ...decomposeSegments(
      context.campaignsOnDay ?? [], context.campaignsOnBaseline ?? [],
      (row) => row.campaignName, (row) => Number(row.revenue) || 0,
      "campaign", "Campaign", totalDelta,
    ),
  );

  // Weekend effect. The baseline is already per-weekday, so this only fires
  // when the two days being compared are different kinds of day.
  const dayIsWeekend = spike.weekday === 0 || spike.weekday === 6;
  const baselineWeekday = weekdayOf(baseline.date);
  const baselineIsWeekend = baselineWeekday === 0 || baselineWeekday === 6;
  if (dayIsWeekend !== baselineIsWeekend) {
    factors.push({
      kind: "calendar",
      label: dayIsWeekend ? "Weekend versus weekday" : "Weekday versus weekend",
      detail:
        `${WEEKDAYS[spike.weekday]} compared against ${WEEKDAYS[baselineWeekday]}. ` +
        "Part of this gap is the normal weekly pattern, not something that changed.",
      contribution: null,
      share: null,
      actionable: false,
    });
  }

  const ranked = factors.sort(
    (a, b) => Math.abs(b.contribution ?? 0) - Math.abs(a.contribution ?? 0),
  );

  const lead = ranked.find((factor) => factor.contribution !== null);
  const verb = spike.direction === "spike" ? "rose" : "fell";
  const headline = lead
    ? `Revenue ${verb} ${money(Math.abs(totalDelta))} against a typical ${WEEKDAYS[spike.weekday]}. ` +
      `Largest single factor: ${lead.label.toLowerCase()}.`
    : `Revenue ${verb} ${money(Math.abs(totalDelta))} against a typical ${WEEKDAYS[spike.weekday]}.`;

  return {
    spike,
    headline,
    factors: ranked,
    // Same-day context only, most relevant first. Never a contribution.
    context: (context.news ?? [])
      .filter((item) => (item.publishedAt ?? "").slice(0, 10) === spike.date)
      .slice(0, 5),
  };
}
