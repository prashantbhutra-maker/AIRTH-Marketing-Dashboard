/**
 * Single registry of every credential the dashboard uses.
 *
 * Everything about a key lives on one line here: which platform owns it, whether
 * the app can run without it, how to recognise a malformed value, how often it
 * should be rotated, and where to go to reissue it. The integrations screen and
 * the health endpoint both read this registry, so adding a connector means
 * adding an entry here and nothing else.
 *
 * Values are read from process.env on demand and are never cached, logged, or
 * returned to the browser. Only presence, shape, and age are ever exposed.
 */

export type Platform =
  | "meta"
  | "google-ads"
  | "ga4"
  | "shopify"
  | "shiprocket"
  | "fastrr"
  | "news"
  | "database"
  | "app"
  | "legacy";

export type CredentialSpec = {
  /** Environment variable name. This is the string you set in Vercel. */
  key: string;
  platform: Platform;
  label: string;
  /** When false, the owning connector degrades to unavailable instead of the app failing to boot. */
  required: boolean;
  /** Secrets are masked everywhere. Non-secrets (IDs, domains) may be shown in full to help debugging. */
  secret: boolean;
  /**
   * Set for credentials where even a partial preview is unsafe.
   *
   * A token preview ("sk_live_abc...xyz") helps identify which key is loaded and
   * costs nothing. The same preview of a password or a password-equivalent hands
   * real characters to everyone who can open the health screen, so those are
   * masked completely.
   */
  neverPreview?: boolean;
  /** Rejects values that are obviously wrong before a live API call wastes a round trip. */
  validate?: (value: string) => string | null;
  /** Days after which the integrations screen nags. Null means the value does not expire. */
  rotateAfterDays: number | null;
  /** Where the user goes to reissue this. Shown verbatim in the integrations screen. */
  source: string;
};

const nonEmpty = (label: string) => (value: string) =>
  value.trim().length === 0 ? `${label} is empty.` : null;

const matches = (pattern: RegExp, message: string) => (value: string) =>
  pattern.test(value.trim()) ? null : message;

export const CREDENTIALS: CredentialSpec[] = [
  // ---------------------------------------------------------------- app
  {
    key: "SESSION_SECRET",
    platform: "app",
    label: "Session signing secret",
    required: true,
    secret: true,
    validate: (value) =>
      value.length < 32 ? "Must be at least 32 characters to resist brute force." : null,
    rotateAfterDays: 180,
    source: "Generate with: openssl rand -base64 48. Rotating it logs everyone out.",
  },
  {
    key: "DASHBOARD_PASSWORD_HASH",
    platform: "app",
    label: "Dashboard password (scrypt hash)",
    required: false,
    secret: true,
    neverPreview: true,
    validate: matches(
      /^scrypt\$[0-9]+\$[0-9]+\$[0-9]+\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/,
      "Not a valid scrypt hash. Generate one with: npm run hash-password.",
    ),
    rotateAfterDays: 90,
    source: "Run: npm run hash-password — then paste the output here.",
  },
  {
    key: "DASHBOARD_PASSWORD",
    platform: "app",
    label: "Dashboard password (plaintext — legacy)",
    required: false,
    secret: true,
    neverPreview: true,
    rotateAfterDays: 90,
    source:
      "Deprecated. Superseded by DASHBOARD_PASSWORD_HASH; remove once the hash is set.",
  },
  {
    key: "CRON_SECRET",
    platform: "app",
    label: "Cron authorisation secret",
    required: false,
    secret: true,
    validate: (value) =>
      value.length < 24 ? "Must be at least 24 characters." : null,
    rotateAfterDays: 180,
    source:
      "Vercel sets this automatically for Cron Jobs. Set it manually only for local testing.",
  },

  // ----------------------------------------------------------- database
  {
    key: "DATABASE_URL",
    platform: "database",
    label: "Postgres connection string",
    required: false,
    secret: true,
    validate: matches(/^postgres(ql)?:\/\/.+/i, "Must start with postgres:// or postgresql://."),
    rotateAfterDays: null,
    source: "Vercel dashboard → Storage → your Postgres/Neon database → .env.local tab.",
  },

  // --------------------------------------------------------------- meta
  {
    key: "META_ACCESS_TOKEN",
    platform: "meta",
    label: "Meta system-user access token",
    required: false,
    secret: true,
    validate: (value) =>
      value.trim().length < 50 ? "Meta tokens are long; this looks truncated." : null,
    // Long-lived system-user tokens do not auto-expire, but Meta can invalidate
    // them on password change or permission edits, so treat them as quarterly.
    rotateAfterDays: 90,
    source:
      "business.facebook.com → Business Settings → Users → System Users → Generate New Token (needs ads_read).",
  },
  {
    key: "META_AD_ACCOUNT_IDS",
    platform: "meta",
    label: "Meta ad account IDs",
    required: false,
    secret: false,
    validate: (value) =>
      value
        .split(",")
        .map((part) => part.replace(/\D/g, ""))
        .some(Boolean)
        ? null
        : "Expected one or more numeric account IDs, comma separated.",
    rotateAfterDays: null,
    source: "Meta Ads Manager → account dropdown. Digits only, comma separated, no act_ prefix.",
  },

  // --------------------------------------------------------- google ads
  {
    key: "GOOGLE_ADS_DEVELOPER_TOKEN",
    platform: "google-ads",
    label: "Google Ads developer token",
    required: false,
    secret: true,
    validate: nonEmpty("Developer token"),
    rotateAfterDays: null,
    source: "ads.google.com → Tools → API Center (must be on the manager account).",
  },
  {
    key: "GOOGLE_ADS_CLIENT_ID",
    platform: "google-ads",
    label: "Google Ads OAuth client ID",
    required: false,
    secret: false,
    validate: matches(/\.apps\.googleusercontent\.com$/, "Must end in .apps.googleusercontent.com."),
    rotateAfterDays: null,
    source: "console.cloud.google.com → APIs & Services → Credentials → OAuth 2.0 Client IDs.",
  },
  {
    key: "GOOGLE_ADS_CLIENT_SECRET",
    platform: "google-ads",
    label: "Google Ads OAuth client secret",
    required: false,
    secret: true,
    validate: nonEmpty("Client secret"),
    rotateAfterDays: 180,
    source: "Same OAuth client as GOOGLE_ADS_CLIENT_ID.",
  },
  {
    key: "GOOGLE_ADS_REFRESH_TOKEN",
    platform: "google-ads",
    label: "Google Ads OAuth refresh token",
    required: false,
    secret: true,
    validate: nonEmpty("Refresh token"),
    // Refresh tokens are revoked if unused for six months or if the account password changes.
    rotateAfterDays: 150,
    source: "Run: npm run google-ads-auth — it walks through consent and prints the token.",
  },
  {
    key: "GOOGLE_ADS_CUSTOMER_ID",
    platform: "google-ads",
    label: "Google Ads customer ID",
    required: false,
    secret: false,
    validate: matches(/^\d{10}$/, "Expected exactly 10 digits, no dashes."),
    rotateAfterDays: null,
    source: "Top-right of the Google Ads UI. Strip the dashes.",
  },
  {
    key: "GOOGLE_ADS_LOGIN_CUSTOMER_ID",
    platform: "google-ads",
    label: "Google Ads manager (MCC) ID",
    required: false,
    secret: false,
    validate: matches(/^\d{10}$/, "Expected exactly 10 digits, no dashes."),
    rotateAfterDays: null,
    source: "Only needed when accessing a child account through a manager account.",
  },

  // ---------------------------------------------------------------- ga4
  {
    key: "GA4_PROPERTY_ID",
    platform: "ga4",
    label: "GA4 property ID",
    required: false,
    secret: false,
    validate: matches(/^\d+$/, "Expected digits only, without the properties/ prefix."),
    rotateAfterDays: null,
    source: "GA4 → Admin → Property Settings → Property ID.",
  },
  {
    key: "GOOGLE_SERVICE_ACCOUNT_EMAIL",
    platform: "ga4",
    label: "Google service account email",
    required: false,
    secret: false,
    validate: matches(/@.+\.iam\.gserviceaccount\.com$/, "Must be an .iam.gserviceaccount.com address."),
    rotateAfterDays: null,
    source:
      "Cloud Console → IAM → Service Accounts. Grant this address Viewer on the GA4 property.",
  },
  {
    key: "GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY",
    platform: "ga4",
    label: "Google service account private key",
    required: false,
    secret: true,
    validate: (value) =>
      value.includes("BEGIN PRIVATE KEY")
        ? null
        : "Paste the full PEM block including the BEGIN/END lines.",
    rotateAfterDays: 365,
    source: "Service account → Keys → Add Key → JSON. Copy the private_key field verbatim.",
  },

  // ------------------------------------------------------------ shopify
  {
    key: "SHOPIFY_STORE_DOMAIN",
    platform: "shopify",
    label: "Shopify store domain",
    required: false,
    secret: false,
    validate: matches(/\.myshopify\.com$/, "Use the permanent .myshopify.com domain, not a custom one."),
    rotateAfterDays: null,
    source: "Shopify admin → Settings → Domains → the .myshopify.com entry.",
  },
  // Two auth paths are supported. The Apps Script pipeline used client
  // credentials, so those keep working as-is; a static admin token is accepted
  // as the simpler alternative. Configure one pair or the other, not both.
  {
    key: "SHOPIFY_CLIENT_ID",
    platform: "shopify",
    label: "Shopify app client ID",
    required: false,
    secret: false,
    validate: nonEmpty("Client ID"),
    rotateAfterDays: null,
    source:
      "Shopify admin -> Settings -> Apps -> Develop apps -> your app -> API credentials.",
  },
  {
    key: "SHOPIFY_CLIENT_SECRET",
    platform: "shopify",
    label: "Shopify app client secret",
    required: false,
    secret: true,
    validate: nonEmpty("Client secret"),
    rotateAfterDays: 180,
    source: "Same custom app as SHOPIFY_CLIENT_ID.",
  },
  {
    key: "SHOPIFY_ADMIN_ACCESS_TOKEN",
    platform: "shopify",
    label: "Shopify Admin API access token",
    required: false,
    secret: true,
    validate: matches(/^shp(at|ca)_[a-f0-9]{32}$/i, "Expected a token starting with shpat_ or shpca_."),
    rotateAfterDays: 180,
    source:
      "Shopify admin → Settings → Apps → Develop apps → your app → API credentials (needs read_orders).",
  },

  // --------------------------------------------------------- shiprocket
  {
    key: "SHIPROCKET_API_EMAIL",
    platform: "shiprocket",
    label: "Shiprocket API user email",
    required: false,
    secret: false,
    validate: matches(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, "Not a valid email address."),
    rotateAfterDays: null,
    source: "Shiprocket → Settings → API → API User. Use a dedicated API user, not a person's login.",
  },
  {
    key: "SHIPROCKET_API_PASSWORD",
    platform: "shiprocket",
    label: "Shiprocket API user password",
    required: false,
    secret: true,
    neverPreview: true,
    validate: nonEmpty("Password"),
    // Shiprocket exchanges this for a bearer token that lasts ten days; the
    // password itself is long-lived but is a standing credential, so rotate it.
    rotateAfterDays: 90,
    source: "Shiprocket → Settings → API → API User.",
  },

  // ------------------------------------------------------------- fastrr
  {
    key: "FASTRR_WEBHOOK_SECRET",
    platform: "fastrr",
    label: "Fastrr webhook shared secret",
    required: false,
    secret: true,
    validate: (value) =>
      value.length < 24 ? "Must be at least 24 characters." : null,
    rotateAfterDays: 180,
    source:
      "You choose this value, then paste the same string into the Fastrr webhook configuration.",
  },

  // --------------------------------------------------------------- news
  {
    key: "NEWS_FEEDS",
    platform: "news",
    label: "News RSS feed URLs",
    required: false,
    secret: false,
    rotateAfterDays: null,
    source:
      "Comma-separated RSS/Atom URLs. Leave unset to use the built-in India retail and D2C feed list.",
  },

  // ------------------------------------------------------------- legacy
  {
    key: "AIRTH_API_URL",
    platform: "legacy",
    label: "Apps Script web app URL",
    required: false,
    secret: false,
    validate: matches(/^https:\/\/script\.google\.com\//, "Expected a script.google.com URL."),
    rotateAfterDays: null,
    source:
      "Apps Script → Deploy → Manage deployments → Web app URL. Retire once every platform is migrated.",
  },
  {
    key: "AIRTH_API_TOKEN",
    platform: "legacy",
    label: "Apps Script API token",
    required: false,
    secret: true,
    validate: nonEmpty("Token"),
    rotateAfterDays: 90,
    source: "Apps Script → run createAIRTHAppApiToken(). Running it again invalidates the old token.",
  },
];

const BY_KEY = new Map(CREDENTIALS.map((spec) => [spec.key, spec]));

/** Reads a credential, returning null when unset. Never throws. */
export function readCredential(key: string): string | null {
  const value = process.env[key];
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Reads a credential that the caller cannot proceed without. */
export function requireCredential(key: string): string {
  const value = readCredential(key);
  if (value === null) {
    const spec = BY_KEY.get(key);
    throw new MissingCredentialError(key, spec?.source);
  }
  return value;
}

export class MissingCredentialError extends Error {
  readonly key: string;
  readonly source?: string;
  constructor(key: string, source?: string) {
    super(`${key} is not configured.${source ? ` Get it from: ${source}` : ""}`);
    this.name = "MissingCredentialError";
    this.key = key;
    this.source = source;
  }
}

export type CredentialStatus = {
  key: string;
  platform: Platform;
  label: string;
  required: boolean;
  present: boolean;
  valid: boolean;
  problem: string | null;
  /** Masked for secrets, full value for non-secrets, null when unset. */
  preview: string | null;
  rotateAfterDays: number | null;
  source: string;
};

/** Masks a secret so it can be shown in the UI without leaking it. */
function mask(value: string, neverPreview = false): string {
  // Fixed width: a variable-length mask leaks the length of the secret, which
  // narrows a brute-force search for no benefit to the reader.
  if (neverPreview) return "•".repeat(12);
  if (value.length <= 8) return "•".repeat(value.length);
  return `${value.slice(0, 3)}${"•".repeat(Math.min(12, value.length - 6))}${value.slice(-3)}`;
}

/** Inspects every credential without exposing secret values. Safe to send to the browser. */
export function inspectCredentials(): CredentialStatus[] {
  return CREDENTIALS.map((spec) => {
    const value = readCredential(spec.key);
    const present = value !== null;
    const problem = present && spec.validate ? spec.validate(value) : null;
    return {
      key: spec.key,
      platform: spec.platform,
      label: spec.label,
      required: spec.required,
      present,
      valid: present && problem === null,
      problem: present ? problem : spec.required ? "Not configured." : null,
      preview: value === null ? null : spec.secret ? mask(value, spec.neverPreview) : value,
      rotateAfterDays: spec.rotateAfterDays,
      source: spec.source,
    };
  });
}

/** True when every credential a platform needs is present and well-formed. */
export function platformConfigured(platform: Platform): boolean {
  const specs = CREDENTIALS.filter((spec) => spec.platform === platform);
  if (specs.length === 0) return false;
  return specs.every((spec) => {
    const value = readCredential(spec.key);
    if (value === null) return !spec.required && OPTIONAL_KEYS.has(spec.key);
    return spec.validate ? spec.validate(value) === null : true;
  });
}

/**
 * Keys a platform can function without. Everything else in that platform's group
 * must be present for it to count as configured.
 */
const OPTIONAL_KEYS = new Set([
  "GOOGLE_ADS_LOGIN_CUSTOMER_ID",
  "SHOPIFY_CLIENT_ID",
  "SHOPIFY_CLIENT_SECRET",
  "SHOPIFY_ADMIN_ACCESS_TOKEN",
  "NEWS_FEEDS",
  "DASHBOARD_PASSWORD",
  "DASHBOARD_PASSWORD_HASH",
  "CRON_SECRET",
]);

/** Fails fast at boot if anything genuinely required is missing or malformed. */
export function assertRequiredCredentials(): void {
  const broken = inspectCredentials().filter((status) => status.required && !status.valid);
  if (broken.length > 0) {
    const detail = broken.map((status) => `  - ${status.key}: ${status.problem}`).join("\n");
    throw new Error(`Required configuration is missing or invalid:\n${detail}`);
  }
}

// ---------------------------------------------------------------------------
// Connector health, without the detail
// ---------------------------------------------------------------------------

/**
 * Whether each data source is connected — and nothing else.
 *
 * inspectCredentials() reports per key: its name, a partial preview, and the
 * specific validation problem. That is the right level for someone fixing a
 * broken connector and the wrong level for a screen anyone signed in can open,
 * because it travels to the browser whether or not a component renders it.
 * Hiding a panel does not un-send its data.
 *
 * So this collapses the whole picture to one line per platform: connected, or
 * not. A key name, a preview, and the reason a key is malformed are all absent
 * from the response, which means they cannot be read out of it.
 */
export type ConnectorHealth = {
  platform: Platform;
  label: string;
  /** Every required key for this platform is present and well-formed. */
  connected: boolean;
  /** Nothing has been configured for it at all. */
  unconfigured: boolean;
};

/** The platforms worth reporting. Internal plumbing is deliberately absent. */
const REPORTED: Array<{ platform: Platform; label: string }> = [
  { platform: "meta", label: "Meta Ads" },
  { platform: "google-ads", label: "Google Ads" },
  { platform: "ga4", label: "GA4" },
  { platform: "shopify", label: "Shopify" },
  { platform: "shiprocket", label: "Shiprocket" },
  { platform: "fastrr", label: "Fastrr checkout" },
];

export function connectorHealth(): ConnectorHealth[] {
  const all = inspectCredentials();

  return REPORTED.map(({ platform, label }) => {
    const keys = all.filter((item) => item.platform === platform);
    const present = keys.filter((item) => item.present);
    return {
      platform,
      label,
      // Required keys must be valid; optional ones only when they are set at all.
      connected:
        present.length > 0 &&
        keys.every((item) => (item.required || item.present ? item.valid : true)),
      unconfigured: present.length === 0,
    };
  });
}
