/**
 * Search-term analysis.
 *
 * The cheapest waste in a search account is money spent on queries that never
 * convert. Google shows these too, but only against its own conversion counts —
 * here they are ranked purely on spend and clicks, so a query can be judged
 * without trusting Google's attribution.
 */

export type SearchTermSummary = {
  term: string;
  kind: "keyword" | "search_term";
  campaignName: string;
  matchType: string;
  spend: number;
  impressions: number;
  clicks: number;
  googleConversions: number;
  ctr: number;
  cpc: number;
};

/** Groups daily rows by term and derives the per-term rates. */
export function summariseTerms(
  rows: Array<{
    term: string;
    kind: string;
    campaignName: string;
    matchType: string;
    spend: number;
    impressions: number;
    clicks: number;
    googleConversions: number;
  }>,
): SearchTermSummary[] {
  const groups = new Map<string, SearchTermSummary>();

  for (const row of rows) {
    const key = `${row.kind}|${row.term}|${row.matchType}`;
    let entry = groups.get(key);
    if (!entry) {
      entry = {
        term: row.term,
        kind: row.kind === "keyword" ? "keyword" : "search_term",
        campaignName: row.campaignName,
        matchType: row.matchType,
        spend: 0,
        impressions: 0,
        clicks: 0,
        googleConversions: 0,
        ctr: 0,
        cpc: 0,
      };
      groups.set(key, entry);
    }
    entry.spend += row.spend;
    entry.impressions += row.impressions;
    entry.clicks += row.clicks;
    entry.googleConversions += row.googleConversions;
  }

  const summaries = [...groups.values()];
  for (const entry of summaries) {
    entry.ctr = entry.impressions ? (entry.clicks / entry.impressions) * 100 : 0;
    entry.cpc = entry.clicks ? entry.spend / entry.clicks : 0;
  }

  return summaries.sort((a, b) => b.spend - a.spend);
}

/**
 * Queries burning money with nothing to show for it.
 *
 * `minSpend` keeps the long tail out — a query that cost ₹40 and converted
 * nothing is not a finding, it is a Tuesday. Zero Google conversions is used as
 * the signal here rather than verified orders, because UTM attribution does not
 * reach individual search queries; this is one of the few places where Google's
 * own count is the only evidence available, and it is treated as a prompt to
 * investigate rather than proof.
 */
export function wastedTerms(
  summaries: SearchTermSummary[],
  minSpend = 500,
): SearchTermSummary[] {
  return summaries
    .filter(
      (entry) =>
        entry.kind === "search_term" && entry.spend >= minSpend && entry.googleConversions === 0,
    )
    .sort((a, b) => b.spend - a.spend);
}

/** Total spend on queries that produced no recorded conversion. */
export function wastedSpendTotal(summaries: SearchTermSummary[], minSpend = 500): number {
  return wastedTerms(summaries, minSpend).reduce((sum, entry) => sum + entry.spend, 0);
}
