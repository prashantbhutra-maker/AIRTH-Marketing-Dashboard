/**
 * Keeping offline orders out of online revenue.
 *
 * An internal admin tool now writes offline sales into Shopify so that
 * fulfilment and inventory run through one system. That is the right call
 * operationally and wrong for every number on this dashboard: those orders
 * never saw an ad, never arrived from a session, and never passed through
 * checkout. Counted as online revenue they inflate the total, wreck AOV — one
 * of them was ₹10.2 lakh against a typical basket near ₹3,000 — and would be
 * read by the spike detector as the best day in the company's history.
 *
 * The damage is worse than a wrong total. Conversion rate divides real
 * sessions by inflated orders. ROAS credits ad spend with sales no ad
 * produced. Order geography maps a showroom to a pincode. A single excluded
 * rule at ingest prevents all of it, which is why this is applied where orders
 * enter rather than filtered at each read.
 *
 * ---------------------------------------------------------------------------
 * Why several fields are checked rather than one
 *
 * Shopify exposes the origin of an order in more than one place — the app that
 * created it, the sales channel it is published to, and a legacy source name —
 * and which one carries a given label depends on how the integration was
 * built. There are no credentials on this machine to confirm which it is, so
 * all three are requested and any match excludes. Over-matching here costs
 * nothing: nothing else in this store is called AIRTH ADMIN DASHBOARD.
 */

/**
 * Channels whose orders are not online sales.
 *
 * Matched case- and spacing-insensitively, and by substring, so "AIRTH ADMIN
 * DASHBOARD" also catches "Airth Admin Dashboard (v2)" without anyone having
 * to notice the rename.
 */
const EXCLUDED = ["airth admin dashboard"];

/** Extra channels from the environment, comma-separated, for additions without a deploy. */
function configured(): string[] {
  const raw = process.env.EXCLUDED_SALES_CHANNELS ?? "";
  return raw
    .split(",")
    .map((value) => normalise(value))
    .filter(Boolean);
}

/** Case, punctuation and repeated spaces all vary between the fields Shopify returns. */
function normalise(value: string | null | undefined): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Whether an order came from a channel that is not an online sale.
 *
 * Takes every candidate field; callers pass whatever their API gives them and
 * leave the rest undefined.
 */
export function isOfflineChannel(...candidates: Array<string | null | undefined>): boolean {
  const excluded = [...EXCLUDED, ...configured()];
  for (const candidate of candidates) {
    const value = normalise(candidate);
    if (!value) continue;
    if (excluded.some((name) => value.includes(name))) return true;
  }
  return false;
}

/** The names being excluded, for the health screen to state rather than imply. */
export function excludedChannels(): string[] {
  return [...EXCLUDED, ...configured()];
}
