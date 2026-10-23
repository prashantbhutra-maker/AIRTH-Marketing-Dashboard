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
import { median, robustScale, seasonalBaseline } from "./seasonality";
import { diagnoseCheckout, type CheckoutDiagnosis } from "./checkout-health";
import { assessSpendMove, type SpendMove } from "./paid-vs-earned";
import type { FunnelDay } from "@/lib/metrics/checkout-funnel";

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

/** One reading of a day against one kind of expectation. */
export type Comparison = {
  expected: number;
  /** Signed difference from expected. */
  delta: number;
  /** Robust standard deviations from expected. */
  score: number;
  /** Difference as a percentage of expected, for display. */
  changePct: number;
};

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
  /** Which comparison decided the day was unusual. */
  method: "seasonal" | "trailing";
  /**
   * The same dates last year, adjusted for growth. Null until a year of
   * history exists. Answers "is this good *for November*?"
   */
  season: Comparison | null;
  /**
   * The last two months of the same weekday. Answers "is this good compared
   * with how we have been running lately?"
   *
   * Kept even when the seasonal comparison is available, because the two
   * disagree in ways worth seeing: entering the season a day is far above
   * recent weeks and merely ordinary for the time of year, and that gap is the
   * whole point.
   */
  trend: Comparison | null;
  /**
   * What the time of year alone predicted, above the current business level.
   *
   * This is the number that separates "the air got worse" from "we did
   * something right". Null when there is no prior year to compare against.
   */
  seasonalLift: number | null;
  /** Multiplicative seasonal effect. 1.0 is an ordinary time of year. */
  seasonFactor: number | null;
};

// median() and robustScale() live in ./seasonality, which also needs them.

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

  const reading = (revenue: number, expected: number, scale: number): Comparison | null => {
    if (expected <= 0) return null;
    // When history is unusually flat the scale collapses toward zero and every
    // small wobble looks enormous; floor it at 10% of expected.
    const delta = revenue - expected;
    return {
      expected,
      delta,
      score: delta / Math.max(scale, expected * 0.1),
      changePct: (delta / expected) * 100,
    };
  };

  for (let index = 0; index < sorted.length; index++) {
    const row = sorted[index];
    const revenue = Number(row.revenue) || 0;
    if (revenue < minRevenue) continue;

    const weekday = weekdayOf(row.date);

    // Only history strictly before this day may inform its expectation, or the
    // day helps predict itself and nothing ever looks unusual.
    const past = sorted.slice(0, index);

    // Both comparisons are computed for every day, whether or not either fires.
    // A day is routinely remarkable against one and ordinary against the other.
    const baseline = seasonalBaseline(past, row.date);
    const season = baseline
      ? reading(revenue, baseline.expected, baseline.expected * Math.max(baseline.dispersion, 0.1))
      : null;

    // Two months of the same weekday. Saturday is not unusual for being busier
    // than Tuesday, so the comparison is like for like.
    const sameWeekday = past
      .filter((other) => weekdayOf(other.date) === weekday)
      .slice(-Math.ceil(lookbackDays / 7))
      .map((other) => Number(other.revenue) || 0);
    // Four comparable days is the fewest that gives a meaningful median.
    const trend = sameWeekday.length >= 4
      ? reading(revenue, median(sameWeekday), robustScale(sameWeekday))
      : null;

    // The season decides, when there is one. Triggering on either would put the
    // arrival of the season back on the screen every day — measured on the real
    // 2025 season that is 49 days of 76, which is the noise this exists to
    // remove. The trend reading is still carried and shown.
    const primary = season ?? trend;
    if (!primary) continue;
    if (Math.abs(primary.score) < threshold) continue;

    const seasonalLift = baseline ? baseline.expected - baseline.level : null;

    spikes.push({
      date: row.date,
      revenue,
      expected: primary.expected,
      delta: primary.delta,
      score: primary.score,
      direction: primary.delta >= 0 ? "spike" : "slump",
      weekday,
      method: season ? "seasonal" : "trailing",
      season,
      trend,
      seasonalLift,
      seasonFactor: baseline ? baseline.seasonFactor : null,
    });
  }

  return spikes.sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
}

// ---------------------------------------------------------------------------
// Explanation
// ---------------------------------------------------------------------------

export type Factor = {
  kind: "volume" | "conversion" | "basket" | "geography" | "channel" | "campaign" | "calendar" | "context" | "season" | "air-quality";
  label: string;
  detail: string;
  /** Rupees of the movement this accounts for. Null when not quantifiable. */
  contribution: number | null;
  /** Share of the total movement, 0–1. Null when not quantifiable. */
  share: number | null;
  /** Whether this is something the team can deliberately do again. */
  actionable: boolean;
};

/**
 * How a day's gap over the current run rate divides between the calendar and
 * everything else.
 *
 * `revenue - level` splits exactly into `fromSeason + beyondSeason`, so the two
 * always account for the whole movement and neither can be quietly inflated.
 */
export type SeasonalSplit = {
  /** The recent run rate the day is measured against. */
  level: number;
  /** What this time of year normally adds to that level. */
  fromSeason: number;
  /** What is left once the season is accounted for. This part is yours. */
  beyondSeason: number;
  /** Share of the movement the season explains, 0 to 1. Null if the gap is nil. */
  share: number | null;
};

export type SpikeExplanation = {
  spike: Spike;
  headline: string;
  /** Null when there is no prior year to learn a season from. */
  seasonal: SeasonalSplit | null;
  factors: Factor[];
  /** Coincident news. Context only — never counted as a contribution. */
  context: NewsItem[];
  /**
   * Whether intent or completion moved. Null without funnel data for both days.
   *
   * Carried separately from `factors` because it answers a different question.
   * A factor says where the money came from; this says whether to look at a
   * campaign or at a system, and only one of those can be done at 2am.
   */
  checkout: CheckoutDiagnosis | null;
  /** What the accompanying spend move returned. Null without spend on both days. */
  spendMove: SpendMove | null;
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
  funnelOnDay?: FunnelDay;
  funnelOnBaseline?: FunnelDay;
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
    { kind: "volume" as const, label: "Visitors", ratio: sessions1 / sessions0,
      detail: `${sessions0.toLocaleString("en-IN")} visits became ${sessions1.toLocaleString("en-IN")}` },
    { kind: "conversion" as const, label: "Share of visitors who bought", ratio: cvr1 / cvr0,
      detail: `${(cvr0 * 100).toFixed(2)}% to ${(cvr1 * 100).toFixed(2)}%` },
    { kind: "basket" as const, label: "Average order size", ratio: aov1 / aov0,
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
      label: "Cannot tell visitors from conversion",
      detail:
        "Website visit numbers are missing for one of these days, so we cannot tell whether " +
        "this came from more people arriving or more of them buying.",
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
        `This was a ${WEEKDAYS[spike.weekday]} compared against a ${WEEKDAYS[baselineWeekday]}. ` +
        "Some of the difference is just the normal weekly rhythm, not anything that changed.",
      contribution: null,
      share: null,
      actionable: false,
    });
  }

  // The seasonal split, when a prior year existed to learn one from.
  let seasonal: SeasonalSplit | null = null;
  if (spike.seasonalLift !== null) {
    const level = spike.expected - spike.seasonalLift;
    const gap = spike.revenue - level;
    // A share is only a share when the season pushed the same way the day went
    // and did not overshoot it. When the season predicted a rise and revenue
    // fell, "what fraction was seasonal" has no answer — -572% is not one, and
    // printing it would be worse than printing nothing.
    const sameDirection = gap !== 0 && Math.sign(spike.seasonalLift) === Math.sign(gap);
    seasonal = {
      level,
      fromSeason: spike.seasonalLift,
      beyondSeason: spike.delta,
      share: sameDirection && Math.abs(spike.seasonalLift) <= Math.abs(gap)
        ? Math.abs(spike.seasonalLift / gap)
        : null,
    };

    const seasonUp = spike.seasonalLift > 0;
    factors.push({
      kind: "season",
      label: seasonUp
        ? `This time of year usually adds about ${money(Math.abs(spike.seasonalLift))}`
        : `This time of year is usually about ${money(Math.abs(spike.seasonalLift))} quieter`,
      detail:
        `You have been doing about ${money(level)} a day lately. On the time of year alone we would ` +
        `have expected ${money(spike.expected)}. The day actually brought ${money(spike.revenue)} — ` +
        `${money(Math.abs(spike.delta))} ${spike.delta >= 0 ? "more" : "less"} than the season on its own explains. ` +
        (spike.seasonFactor && spike.seasonFactor > 1.15
          ? "Air purifiers sell on the season, so a rise at this time of year is expected rather " +
            "than earned. The part worth acting on is whatever is left over."
          : "The time of year is not doing much here, so most of this is genuinely down to you."),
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

  // Leading with the seasonal share, when there is one, because "was this us or
  // was it the time of year" has to be answered before any factor beneath it
  // means anything.
  // The season is answered before anything else, because until it is, no factor
  // underneath means much. Three cases are worth their own sentence: the season
  // did the work, the season worked against the day, or the season was pushing
  // and the day fell short anyway — the last being the one worth acting on.
  const generic = lead
    ? `Revenue ${verb} ${money(Math.abs(totalDelta))} against a typical ${WEEKDAYS[spike.weekday]}. ` +
      `Largest single factor: ${lead.label.toLowerCase()}.`
    : `Revenue ${verb} ${money(Math.abs(totalDelta))} against a typical ${WEEKDAYS[spike.weekday]}.`;

  let headline = generic;
  if (seasonal) {
    const seasonHelped = seasonal.fromSeason > 0;
    const dayBeat = seasonal.beyondSeason >= 0;

    if (seasonHelped && !dayBeat) {
      headline =
        `This time of year normally adds ${money(seasonal.fromSeason)}, and revenue still came in ` +
        `${money(Math.abs(seasonal.beyondSeason))} below that. The season was working in your favour ` +
        `and the day did not follow it` + (lead ? `; the largest factor is ${lead.label.toLowerCase()}.` : ".");
    } else if (!seasonHelped && dayBeat) {
      headline =
        `Revenue reached ${money(spike.revenue)} in a stretch that is normally ` +
        `${money(Math.abs(seasonal.fromSeason))} quieter, so ${money(seasonal.beyondSeason)} of this is not the ` +
        `calendar` + (lead ? `. Largest factor: ${lead.label.toLowerCase()}.` : ".");
    } else if (seasonal.share !== null && seasonal.share > 0.25) {
      headline =
        `Revenue ${verb} to ${money(spike.revenue)}, but ${Math.round(seasonal.share * 100)}% of the movement ` +
        `is normal for this time of year. ${money(Math.abs(seasonal.beyondSeason))} is ` +
        `${dayBeat ? "beyond" : "short of"} the season` +
        (lead ? `, and the largest factor in it is ${lead.label.toLowerCase()}.` : ".");
    }
  }

  // Intent against completion. Read before the factors below, because if the
  // checkout broke then "conversion rate fell" is a description of the fault
  // rather than a finding, and the money question can wait.
  const checkout = diagnoseCheckout(context.funnelOnDay, context.funnelOnBaseline);

  // What the accompanying spend returned on the margin.
  const spendMove = assessSpendMove(
    Number(day.revenue) || 0,
    Number(baseline.revenue) || 0,
    Number(day.spend) || 0,
    Number(baseline.spend) || 0,
  );

  return {
    spike,
    headline,
    seasonal,
    factors: ranked,
    checkout,
    spendMove,
    // Same-day context only, most relevant first. Never a contribution.
    context: (context.news ?? [])
      .filter((item) => (item.publishedAt ?? "").slice(0, 10) === spike.date)
      .slice(0, 5),
  };
}
