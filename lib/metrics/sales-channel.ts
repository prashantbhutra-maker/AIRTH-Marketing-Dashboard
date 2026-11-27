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

/**
 * The three approved channels, by label.
 *
 * Named separately from the alias table so that "is the policy complete?" can
 * be asked without reference to spellings. A policy that has lost one of these
 * is incomplete whatever else it contains, and incomplete is reported rather
 * than silently served — see `channelPolicy`.
 */
export const APPROVED_CHANNELS = ["Online Store", "Fastrr Checkout", "Draft Orders"] as const;

export type CanonicalChannel = (typeof APPROVED_CHANNELS)[number];

/**
 * Which Shopify channel identity means which approved business channel.
 *
 * THE central mapping, and deliberately not the `label` column. A label is
 * editable from the dashboard and is for display, so using it as proof that an
 * alias is legitimate would mean anybody who renamed a row could admit a new
 * channel to official revenue by typing. This map is the authorisation; the
 * label is a caption.
 *
 * Keys are normalised channel values exactly as Shopify reports them and as
 * they are stored on every order row. Seven values stand for three channels,
 * because Shopify has used several spellings over time and losing one would
 * silently drop real sales the day it reappears.
 *
 * ANYTHING NOT LISTED IS EXCLUDED. That is the whole safety property: a
 * channel nobody has decided about counts for nothing, and a new one requires
 * a line here rather than a change on every screen.
 */
export const CANONICAL_CHANNELS: ReadonlyMap<string, CanonicalChannel> = new Map([
  // ---- Fastrr Checkout, the checkout in front of the storefront
  ["fastrr checkout", "Fastrr Checkout"],
  ["fastrr", "Fastrr Checkout"],
  ["fastrr by shiprocket", "Fastrr Checkout"],
  ["shiprocket checkout", "Fastrr Checkout"],
  // Shopify began reporting the Fastrr checkout under this name around 14 November
  // 2026 — retroactively, so a fresh fetch of October orders returns it too. The
  // business owner confirmed on 27 November 2026 that it is the same channel.
  ["airth fastrr checkout", "Fastrr Checkout"],
  // ---- Online Store, the storefront itself
  ["online store", "Online Store"],
  ["shopify online store", "Online Store"],
  // ---- Draft Orders, created in the Admin and genuinely sold
  ["draft orders", "Draft Orders"],
]);

/**
 * Channels that are excluded on purpose, with the reason.
 *
 * Listed rather than merely absent, so the difference between "decided
 * against" and "nobody has looked at it" survives in the code. Being in this
 * map changes nothing functionally — exclusion is the default — but it stops
 * somebody adding one of these to CANONICAL_CHANNELS without reading why it
 * was kept out.
 */
export const EXCLUDED_CHANNELS: ReadonlyMap<string, string> = new Map([
  ["web", "sourceName reports this for storefront AND Admin API orders, so it cannot identify either"],
  ["airth admin dashboard", "the internal tool that writes offline sales into Shopify"],
  ["shiprocket smart cart", "a Shiprocket product, not the fastrr checkout"],
  ["shiprocket smart address", "a Shiprocket product, not a sales channel"],
  ["ordersplit pro", "an app that splits orders; not where a sale happened"],
  ["shopify pos", "in-person sales at the warehouse"],
]);

/** The approved channel a stored value means, or null if it means none. */
export function canonicalChannel(channel: string | null | undefined): CanonicalChannel | null {
  return CANONICAL_CHANNELS.get(normaliseChannel(channel)) ?? null;
}

/** Fallback when the table is unavailable, and the seed for it. */
const DEFAULT_ALLOWED: Array<{ label: string; aliases: string[] }> = [
  {
    label: "Online Store",
    // "online_store" is not listed: normalisation turns it into "online store",
    // which is the entry above.
    //
    // "web" is deliberately NOT an alias. `sourceName` carries it for a
    // storefront order and for everything else written through the Admin API,
    // the internal admin tool included. It used to be admitted as a weak alias
    // usable only when no explicit channel was reported — but the read path
    // flattened weak and strong aliases into one list, so on the fallback path
    // it counted outright, and the seeded `('web', …, true)` row made the SQL
    // views count it too. Across 36 months of history no order has ever been
    // matched this way, so nothing is lost by refusing it and a fail-open path
    // is closed.
    aliases: ["online store", "shopify online store"],
  },
  {
    label: "Fastrr Checkout",
    aliases: ["fastrr checkout", "fastrr", "fastrr by shiprocket", "shiprocket checkout", "airth fastrr checkout"],
  },
  {
    // Genuine Draft Orders, identified by Shopify's own publication channel.
    // Not to be confused with "airth admin dashboard", which is a different
    // channel that also originates in the Admin and is excluded.
    label: "Draft Orders",
    aliases: ["draft orders"],
  },
];

/** Every spelling the constants admit. The fallback list, and the seed. */
function fallbackAliases(): string[] {
  return DEFAULT_ALLOWED.flatMap((channel) => channel.aliases);
}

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

/** Normalised, de-duplicated, blanks dropped. */
function normaliseAll(values: string[]): string[] {
  // Normalised on every path. The fallback path used not to be, which left
  // "online_store" in the list with its underscore intact — and since every
  // lookup normalises the candidate first, that entry could never match
  // anything. It did no harm only because another alias covered the same
  // channel; the next one added this way would quietly not work.
  return [...new Set(values.map(normaliseChannel).filter(Boolean))];
}

/**
 * Which channels in the code's fallback the live policy does not cover.
 *
 * ADVISORY ONLY. This is drift from the seed, not a verdict on the policy: the
 * table is the source of truth, so removing a channel from it is a legitimate
 * decision and must not be reported as a fault forever. It exists to catch the
 * accidental case — the Draft Orders row that was never seeded and counted
 * only because somebody added it by hand — and nothing may refuse to serve
 * figures because of it.
 */
function driftFrom(allowed: string[]): string[] {
  return DEFAULT_ALLOWED
    .filter((channel) => !channel.aliases.some((alias) => allowed.includes(normaliseChannel(alias))))
    .map((channel) => channel.label);
}

export type ChannelPolicy = {
  /** Every spelling that counts as online revenue, normalised. */
  allowed: string[];
  /** Where the list came from. */
  source: "database" | "fallback";
  /**
   * The central configuration could not be read at all.
   *
   * Distinct from an empty one. A caller that sees this must not present its
   * totals as final — the figures are computed from the constants, which may
   * not match what the table says.
   */
  unavailable: boolean;
  /**
   * Read successfully, and including nothing.
   *
   * A distinct state from `unavailable`: the configuration is intact and says
   * to count no channels. Totals are then legitimately zero, and a caller
   * should say so rather than present ₹0 as a measured result.
   */
  empty: boolean;
  /**
   * Channels in the code's fallback that the live policy does not cover.
   *
   * ADVISORY. A deliberate removal lands here too, so this is a prompt to
   * look, never a reason to withhold or distrust figures. Only `unavailable`
   * and `empty` describe something actually wrong.
   */
  driftFromFallback: string[];
  /**
   * Channel values the policy admits that CANONICAL_CHANNELS does not map.
   *
   * Not advisory. A row here is admitting orders to official revenue without
   * any authorisation for what business channel they belong to — which is the
   * hole that using the editable `label` as proof would leave open. Expected
   * to be empty; anything in it should be either mapped or disabled.
   */
  admittedWithoutMapping: string[];
  /** The approved channels the policy actually admits, by canonical name. */
  canonical: CanonicalChannel[];
};

/**
 * The channel policy, and an honest account of where it came from.
 *
 * `null`/`undefined` means the lookup failed or was never attempted, which is
 * NOT the same as a table that is deliberately empty — the old code treated
 * both as "use the constants", so a configuration failure and a considered
 * decision to count nothing produced identical, equally confident numbers.
 *
 * An empty array is honoured as empty. Nothing counts, `missingApproved` names
 * all three, and the caller reports that instead of serving ₹0 as a result.
 */
export function channelPolicy(fromDatabase?: string[] | null): ChannelPolicy {
  const describe = (allowed: string[], source: "database" | "fallback", unavailable: boolean) => {
    // Every admitted value must map to an approved channel. A value that does
    // not is admitting revenue nobody authorised a home for.
    const admittedWithoutMapping = allowed.filter((value) => !CANONICAL_CHANNELS.has(value));
    const canonical = [...new Set(
      allowed.map((value) => CANONICAL_CHANNELS.get(value)).filter((c): c is CanonicalChannel => !!c),
    )];
    return {
      allowed, source, unavailable,
      empty: allowed.length === 0,
      driftFromFallback: driftFrom(allowed),
      admittedWithoutMapping,
      canonical,
    };
  };

  if (fromDatabase == null) {
    return describe(normaliseAll([...fallbackAliases(), ...configured()]), "fallback", true);
  }
  return describe(normaliseAll([...fromDatabase, ...configured()]), "database", false);
}

/**
 * Every spelling that counts as online revenue, normalised.
 *
 * Kept for the call sites that only need the list. Anything that presents
 * revenue to a person should use `channelPolicy` instead and report its
 * `unavailable` / `missingApproved` signals rather than discarding them.
 */
export function allowedChannelNames(fromDatabase?: string[] | null): string[] {
  return channelPolicy(fromDatabase).allowed;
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

  /*
   * Candidates must survive normalisation, not merely be non-blank.
   *
   * `trim()` plus a truthiness test is not enough: a channel reported as "---"
   * passes both, becomes the label, and then normalises to the empty string —
   * and `channel = ''` is the legacy marker that every _counted view counts
   * UNCONDITIONALLY. An unnameable channel would therefore have been counted
   * as revenue by the one branch designed to protect pre-channel history.
   */
  const explicit = [fields.channelName, fields.handle, fields.appName]
    .map((value) => String(value ?? "").trim())
    .filter((value) => normaliseChannel(value) !== "");

  /**
   * Something was reported, but not as anything that can key a row.
   *
   * All four fields, sourceName included: the question is whether Shopify sent
   * a value at all, and a meaningless sourceName is still a value.
   */
  const unusable = [fields.channelName, fields.handle, fields.appName, fields.sourceName]
    .map((value) => String(value ?? "").trim())
    .some((value) => value !== "" && normaliseChannel(value) === "");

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
  if (normaliseChannel(source) !== "") {
    return {
      included: allowed.includes(normaliseChannel(source)),
      label: source,
      viaSourceName: true,
    };
  }

  // Told apart on purpose. "(unnamed channel)" means Shopify reported
  // something that cannot be used as a key; "(none reported)" means it
  // reported nothing. Both normalise to a non-empty string, so neither can
  // slip into the legacy bypass, and both are excluded by the allowlist.
  if (unusable) return { included: false, label: "(unnamed channel)", viaSourceName: false };
  return { included: false, label: "(none reported)", viaSourceName: false };
}

/**
 * The channels being counted, for a screen to state rather than imply.
 *
 * An empty database list is honoured as empty for the same reason as in
 * `channelPolicy`: a screen that says "counting Online Store, fastrr checkout
 * and Draft Orders" while the table counts none of them is worse than one that
 * says nothing.
 */
export function includedChannels(fromDatabase?: string[] | null): string[] {
  if (fromDatabase == null) return DEFAULT_ALLOWED.map((channel) => channel.label);
  return fromDatabase;
}
