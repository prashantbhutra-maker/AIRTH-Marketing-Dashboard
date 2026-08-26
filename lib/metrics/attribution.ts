/**
 * Deciding whether an order was brought by paid Meta or paid Google traffic.
 *
 * These rules are ported verbatim from the Apps Script connectors — the Meta
 * version appears identically in both the Meta connector and the action
 * dashboard, so it is the canonical rule. They are kept byte-for-byte faithful
 * on purpose: attribution decides which orders count toward each platform's
 * ROAS, so any change here silently rewrites history and makes migrated numbers
 * disagree with the numbers the team has been reading for months.
 *
 * The two platforms are deliberately asymmetric, and that asymmetry is real:
 *
 *  - Google is strict. The source must be a Google property and the medium must
 *    be an explicitly paid one. Google Ads auto-tagging is reliable, so a
 *    missing paid medium genuinely means it was not a paid click.
 *
 *  - Meta is lenient, with a campaign fallback. Meta UTMs are frequently
 *    incomplete — the medium is often blank or something a media buyer typed by
 *    hand. So a Meta source with any real campaign name still counts, unless the
 *    medium explicitly says organic.
 */

/** Strips everything except letters and digits, matching `metaNormaliseKey_`. */
const key = (value: string) => String(value || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");

// ── Meta ────────────────────────────────────────────────────────────────────

const META_SOURCES = new Set([
  "meta", "metaads", "facebook", "facebookads", "fb", "fbads",
  "instagram", "instagramads", "ig", "igads",
]);

const META_PAID_MEDIA = new Set([
  "paid", "paidsocial", "socialpaid", "cpc", "ppc", "display",
  "performance", "prospecting", "retargeting",
]);

/** Explicitly organic — excluded even when the source is a Meta property. */
const META_ORGANIC_MEDIA = new Set(["organic", "organicsocial", "social", "referral"]);

/** Campaign values that mean "no campaign", so the fallback must not fire. */
const EMPTY_CAMPAIGNS = new Set(["notset", "notavailable", "noutm"]);

function isPaidMeta(source: string, medium: string, campaign: string): boolean {
  const sourceKey = key(source);
  const mediumKey = key(medium);
  const campaignKey = key(campaign);

  if (!META_SOURCES.has(sourceKey)) return false;
  if (META_ORGANIC_MEDIA.has(mediumKey)) return false;
  if (META_PAID_MEDIA.has(mediumKey)) return true;
  // A source like "facebookads" is paid by construction, whatever the medium says.
  if (/ads$/.test(sourceKey)) return true;

  // Partial Meta UTMs are retained only when a campaign value is present.
  return Boolean(campaignKey) && !EMPTY_CAMPAIGNS.has(campaignKey);
}

// ── Google ──────────────────────────────────────────────────────────────────

const GOOGLE_SOURCES = new Set(["google", "googleads", "adwords"]);

const GOOGLE_PAID_MEDIA = new Set(["cpc", "ppc", "paid", "paidsearch", "sem"]);

function isPaidGoogle(source: string, medium: string): boolean {
  return GOOGLE_SOURCES.has(key(source)) && GOOGLE_PAID_MEDIA.has(key(medium));
}

// ── Public ──────────────────────────────────────────────────────────────────

/**
 * Whether this order's last-visit UTM attributes it to the given platform's
 * paid traffic. `campaign` is only consulted by the Meta fallback.
 */
export function isPaidFrom(
  platform: "meta" | "google",
  source: string,
  medium: string,
  campaign = "",
): boolean {
  return platform === "meta"
    ? isPaidMeta(source, medium, campaign)
    : isPaidGoogle(source, medium);
}
