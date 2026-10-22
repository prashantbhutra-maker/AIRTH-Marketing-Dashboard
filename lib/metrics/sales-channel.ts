/**
 * Which sales channels count as online revenue.
 *
 * An allowlist, not a denylist, and the difference matters. This store has ten
 * channels — Online Store, POS at the Budhela warehouse, Google & YouTube,
 * Inbox, Facebook & Instagram, fastrr checkout, a product-feed app, Headless,
 * and "Other" — and an internal admin tool writes offline sales in alongside
 * them. Naming the ones to exclude means every channel added later is counted
 * by default, and discovered only after it has already distorted a month. The
 * failure we have just had, twice.
 *
 * Two channels are online sales: the storefront, and the checkout that sits in
 * front of it. Everything else is a showroom sale, a marketplace, a support
 * inbox or an integration, and none of those saw an ad or a session.
 *
 * ---------------------------------------------------------------------------
 * The part that could go badly
 *
 * A strict allowlist excludes anything it cannot identify, so if Shopify
 * returns no channel for an order — an older order predating the field, or an
 * API shape I have guessed wrong — that order silently disappears from
 * revenue. On a two-year backfill that is not a small error.
 *
 * So nothing is dropped quietly: `classifyOrderChannel` reports the label it
 * actually saw, and the sync counts and names every channel it excluded. If a
 * month's revenue falls to nothing, the warning says which channel name it did
 * not recognise, and the fix is one line here rather than another round of
 * guessing.
 */

/**
 * Channels counted as online revenue, each with the aliases the three Shopify
 * fields use for it.
 *
 * Shopify reports an order's origin in `sourceName` (a legacy value like
 * "web"), in `app.name` (the app that created it), and in the publication
 * channel. They do not agree, so each allowed channel lists every spelling.
 */
const ALLOWED: Array<{ label: string; aliases: string[] }> = [
  {
    label: "Online Store",
    // "web" is what sourceName carries for a storefront order, and is by far
    // the most commonly populated of the three fields on historical orders.
    aliases: ["online store", "web", "online_store", "shopify online store"],
  },
  {
    label: "fastrr checkout",
    aliases: ["fastrr checkout", "fastrr", "fastrr by shiprocket", "shiprocket checkout"],
  },
];

/** Extra channels from the environment, comma-separated, for additions without a deploy. */
function configured(): Array<{ label: string; aliases: string[] }> {
  const raw = process.env.INCLUDED_SALES_CHANNELS ?? "";
  return raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .map((label) => ({ label, aliases: [normalise(label)] }));
}

/** Case, punctuation and repeated spaces all vary between the fields Shopify returns. */
function normalise(value: string | null | undefined): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export type ChannelVerdict = {
  /** Whether this order counts as online revenue. */
  included: boolean;
  /**
   * The channel as reported, for the sync to name in a warning.
   *
   * "(none reported)" when Shopify returned no channel at all, which is the
   * case worth seeing: it means a field is missing rather than an order being
   * genuinely offline.
   */
  label: string;
};

/**
 * Decides whether an order's channel is one that counts.
 *
 * Takes every candidate field; callers pass whatever their API gives them and
 * leave the rest undefined. An exact or alias match on any field is enough,
 * because the three fields describe the same order and only one needs to be
 * populated.
 */
export function classifyOrderChannel(...candidates: Array<string | null | undefined>): ChannelVerdict {
  const allowed = [...ALLOWED, ...configured()];
  const seen: string[] = [];

  for (const candidate of candidates) {
    const value = normalise(candidate);
    if (!value) continue;
    seen.push(String(candidate).trim());
    for (const channel of allowed) {
      // Exact match on a normalised alias rather than substring: "Shopify
      // Product data to Google Document" contains neither, but a careless
      // substring rule on "web" would match a channel called "Webhooks".
      if (channel.aliases.some((alias) => value === normalise(alias))) {
        return { included: true, label: channel.label };
      }
    }
  }

  return { included: false, label: seen[0] ?? "(none reported)" };
}

/** The channels being counted, for the health screen to state rather than imply. */
export function includedChannels(): string[] {
  return [...ALLOWED, ...configured()].map((channel) => channel.label);
}
