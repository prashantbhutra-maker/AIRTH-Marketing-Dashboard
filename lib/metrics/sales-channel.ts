/**
 * Which sales channels count as online revenue.
 *
 * An allowlist, not a denylist. This store has ten channels — the storefront,
 * POS at the Budhela warehouse, marketplaces, a support inbox, a product-feed
 * app, Headless, and an internal admin tool that writes offline sales in.
 * Naming the ones to exclude means every channel added later is counted by
 * default and discovered only after it has distorted a month, which happened
 * twice.
 *
 * ---------------------------------------------------------------------------
 * Where the decision happens, and why it moved
 *
 * It used to happen at ingest: an order either passed the allowlist or never
 * reached the database. That made the list a one-way door. Changing it meant
 * re-ingesting every affected date, and until that finished the ledger and the
 * geography table were missing the same orders — so they agreed with each
 * other and the mismatch check that catches every other kind of drift stayed
 * silent.
 *
 * Now every order is stored with its channel and the filtering happens on
 * read. Changing which channels count changes every screen on the next page
 * load: no re-sync, no deploy.
 *
 * The list itself lives in the sales_channels table, so it can be changed
 * without a deploy at all. The constants below are the fallback for a database
 * that has not been migrated yet, and the seed the migration uses.
 */

/** Fallback when the table is unavailable, and the seed for it. */
const DEFAULT_ALLOWED: Array<{ label: string; aliases: string[]; weakAliases?: string[] }> = [
  {
    label: "Online Store",
    // "online_store" is not listed: normalisation turns it into "online store",
    // which is the entry above.
    aliases: ["online store", "shopify online store"],
    /**
     * `sourceName` carries "web" for a storefront order — and for anything
     * else written through the Admin API, including the internal admin tool.
     * So it is accepted only when no explicit channel was reported at all.
     */
    weakAliases: ["web"],
  },
  {
    label: "fastrr checkout",
    aliases: ["fastrr checkout", "fastrr", "fastrr by shiprocket", "shiprocket checkout"],
  },
];

/** Case, punctuation and repeated spaces all vary between the fields Shopify returns. */
export function normaliseChannel(value: string | null | undefined): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Extra channels from the environment, for a change without touching the table. */
function configured(): string[] {
  return (process.env.INCLUDED_SALES_CHANNELS ?? "")
    .split(",")
    .map((value) => normaliseChannel(value))
    .filter(Boolean);
}

/**
 * Every spelling that counts as online revenue, normalised.
 *
 * Takes the database list when one is supplied, falling back to the constants
 * above. Used by the read queries, so one definition governs every screen.
 */
export function allowedChannelNames(fromDatabase?: string[]): string[] {
  const base = fromDatabase?.length
    ? fromDatabase
    : DEFAULT_ALLOWED.flatMap((channel) => [...channel.aliases, ...(channel.weakAliases ?? [])]);
  // Normalised on both paths. The fallback path used not to be, which left
  // "online_store" in the list with its underscore intact — and since every
  // lookup normalises the candidate first, that entry could never match
  // anything. It did no harm only because another alias covered the same
  // channel; the next one added this way would quietly not work.
  return [...new Set([...base, ...configured()].map(normaliseChannel).filter(Boolean))];
}

export type ChannelVerdict = {
  /** Whether this order counts as online revenue, by the list as it stands now. */
  included: boolean;
  /**
   * The channel as reported, which is what gets stored.
   *
   * A key, not prose. It is normalised and matched against sales_channels by
   * equality, so it must be the channel name and nothing else — this used to
   * read "Online Store (from sourceName)", which was helpful on screen and
   * would now match no row in the table.
   *
   * "(none reported)" when Shopify returned no channel at all — worth telling
   * apart from a genuinely offline one, because it means a field is missing
   * rather than a sale happening somewhere that does not count.
   */
  label: string;
  /**
   * The channel came from `sourceName`, which is weak evidence.
   *
   * Kept as a flag now that the label has to stay a clean key. It is worth
   * knowing: an order matched this way is one whose real channel Shopify never
   * reported, and a sudden run of them means a field has stopped arriving.
   */
  viaSourceName: boolean;
};

/**
 * Reads an order's channel from whichever field carries it.
 *
 * The verdict is advisory now that filtering happens on read: the label is
 * what matters, because that is what is stored and what the read filters
 * against. The boolean is kept for the sync's own reporting.
 */
export function classifyOrderChannel(fields: {
  /** The publication channel, which is what Shopify's own channel list shows. */
  channelName?: string | null;
  handle?: string | null;
  /** The app that created the order. */
  appName?: string | null;
  /** Weak evidence: "web" covers the storefront and everything written through the Admin API. */
  sourceName?: string | null;
}): ChannelVerdict {
  const allowed = allowedChannelNames();

  const explicit = [fields.channelName, fields.handle, fields.appName]
    .map((value) => String(value ?? "").trim())
    .filter(Boolean);

  for (const candidate of explicit) {
    // Exact match on a normalised alias rather than substring: a careless
    // substring rule on "web" would match a channel called "Webhooks".
    if (allowed.includes(normaliseChannel(candidate))) {
      return { included: true, label: candidate, viaSourceName: false };
    }
  }

  // An explicit channel that matches nothing is an answer; sourceName must not
  // override it. Treating them as equal evidence counted five offline orders
  // worth ₹1.75 lakh as Online Store on a day Shopify recorded none there.
  if (explicit.length) return { included: false, label: explicit[0], viaSourceName: false };

  const source = String(fields.sourceName ?? "").trim();
  if (source) {
    return {
      included: allowed.includes(normaliseChannel(source)),
      label: source,
      viaSourceName: true,
    };
  }

  return { included: false, label: "(none reported)", viaSourceName: false };
}

/** The channels being counted, for a screen to state rather than imply. */
export function includedChannels(fromDatabase?: string[]): string[] {
  if (fromDatabase?.length) return fromDatabase;
  return DEFAULT_ALLOWED.map((channel) => channel.label);
}
