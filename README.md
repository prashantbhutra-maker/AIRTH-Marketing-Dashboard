# AIRTH Marketing Command Center

Internal marketing dashboard. One verified view of revenue, demand, attribution,
checkout activity, and the decisions that need attention.

Connects Shiprocket, Shopify, Meta Ads, Google Ads, GA4, and Fastrr checkout.

---

## Running it locally

```bash
npm install
cp .env.example .env.local     # fill in the values you have
npm run dev
```

Only `SESSION_SECRET` and a password are strictly required. Every connector is
optional — one that is not configured reports itself unavailable on the Data
health screen and the rest keep working.

| Command | What it does |
|---|---|
| `npm run dev` | Development server |
| `npm run build` | Production build |
| `npm run typecheck` | TypeScript, no emit |
| `npm run lint` | ESLint |
| `npm run hash-password` | Generate `DASHBOARD_PASSWORD_HASH` |
| `npm run db:migrate` | Apply `lib/db/schema.sql` (idempotent) |

---

## Where things live

Each file owns one thing, so "X is broken" points at one file to open.

| If this is broken | Open this |
|---|---|
| Meta numbers | `lib/connectors/meta.ts` |
| Google Ads numbers | `lib/connectors/google-ads.ts` |
| Sessions, geography, live users | `lib/connectors/ga4.ts` |
| Orders, revenue | `lib/connectors/shiprocket.ts` |
| UTM attribution | `lib/connectors/shopify.ts` |
| Live checkout funnel | `app/api/webhooks/fastrr/route.ts` |
| News feed | `lib/connectors/news.ts` |
| An API key | `lib/config/credentials.ts` |
| One screen's layout | `app/components/sections/<screen>.tsx` |
| Recommendations | `lib/insights/engine.ts` |
| Styling | `styles/` — **read the import-order warning in ARCHITECTURE.md** |

Deeper detail:

- **[ARCHITECTURE.md](ARCHITECTURE.md)** — how it fits together, the
  source-of-truth rules, and why the old version timed out.
- **[SETUP.md](SETUP.md)** — step-by-step setup and the migration off Apps Script.
- **[DATA_CONTRACT.md](DATA_CONTRACT.md)** — the legacy Apps Script payload shape.

---

## Two rules worth knowing before you change anything

**Never add Shopify revenue to Shiprocket revenue.** Shiprocket is official;
Shopify validates and supplies attribution. Summing them double-counts every sale.

**Never use a platform's own conversion numbers as revenue.** Meta and Google
each credit themselves for the same order under different attribution windows.
Verified revenue comes from commerce data reconciled by UTM.

Both rules exist because breaking them produces numbers that look completely
plausible and are wrong.

---

## Security

- Access is gated by a password with a signed session cookie and rate-limited
  login. Set `DASHBOARD_PASSWORD_HASH` via `npm run hash-password`; the plaintext
  `DASHBOARD_PASSWORD` is a deprecated fallback.
- API keys live only in Vercel environment variables. The **Data health** screen
  shows which are present and well-formed without ever revealing a value —
  passwords are fully masked, tokens show first and last three characters so you
  can tell which key is loaded.
- The Fastrr webhook stores only aggregate stage counts. No customer name, phone,
  email, address, cart ID, or order ID is persisted anywhere, including logs.
- Never paste real credentials into chat, tickets, or Slack. Rotate at the
  provider, update in Vercel, redeploy, then confirm on Data health.
