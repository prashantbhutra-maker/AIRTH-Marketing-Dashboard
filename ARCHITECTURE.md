# Architecture

How the dashboard is put together, and why. Read this before changing anything
structural — several decisions here look arbitrary until you know what they are
avoiding.

## The shape of it

```
Platform APIs          Cron jobs              Postgres            Dashboard
─────────────          ─────────              ────────            ─────────
Meta          ─┐
Google Ads    ─┤
GA4           ─┼──►  /api/cron/*      ──►   normalised    ──►   /api/metrics/*
Shopify       ─┤     (scheduled)             tables              (instant reads)
Shiprocket    ─┘
Fastrr        ────►  /api/webhooks/fastrr ──►  aggregates
```

The single most important property: **the browser never waits on a platform
API.** Cron jobs write to Postgres on a schedule; page loads read Postgres. A
slow or broken upstream delays the next sync, not the person looking at the screen.

## Why the old version timed out

Worth stating plainly, because it is easy to reintroduce.

The previous dashboard polled one endpoint every 10 seconds asking for **730 days**
of daily history — a 234KB response — in order to refresh a live active-users
counter. The server cached that response for 9 seconds, i.e. it expired *before*
the next poll, so every single request went live to Apps Script, which reopened
the spreadsheet and rebuilt the whole payload each time.

One open tab was roughly 8,640 Apps Script invocations and ~84MB of transfer per
day. Four teammates with two tabs each was ~69,000 invocations a day against a
quota that does not allow it. The timeouts were self-inflicted rate limiting.

The fix is structural, not a tuning change: **history and live data have
different refresh needs and must not share an endpoint.**

| Endpoint | Size | Refresh | Why |
|---|---|---|---|
| `/api/metrics/daily` | ~100KB | once on load | Changes at most once per sync |
| `/api/metrics/realtime` | ~2KB | every 10s | Changes constantly, cheap to poll |

## Directory map

Each file owns one thing, so "X is broken" points at one file.

```
lib/
  config/credentials.ts   Every API key: validation, rotation, where to get it
  http/client.ts          The one HTTP client — timeout, retry, concurrency
  db/
    schema.sql            Table definitions (idempotent; npm run db:migrate)
    client.ts             Neon connection + sync run recording
    upsert.ts             Bulk upsert helper
  connectors/             One file per platform. Fetch and normalise only.
    meta.ts  google-ads.ts  ga4.ts  shopify.ts  shiprocket.ts  news.ts
    google-auth.ts        Shared OAuth for the two Google APIs
  sync/                   Connector output -> database. Orchestration only.
    commerce.ts  ads.ts  analytics.ts  window.ts
  sources/                Where reads come from (see "Migration" below)
    index.ts  postgres.ts  apps-script.ts
  metrics/                Pure functions. No I/O, trivially testable.
    range.ts  geo.ts  campaigns.ts  traffic.ts
  insights/engine.ts      Metrics -> recommendations
  dashboard/              UI-facing types and data hooks

app/
  components/sections/    One file per screen
  components/ui.tsx       Shared presentational primitives
  api/metrics/            Read endpoints
  api/cron/               Scheduled sync jobs
  api/webhooks/fastrr/    Live checkout events

styles/                   CSS split by concern — SEE THE WARNING BELOW
```

## Migration: how it happens without downtime

Five platforms cannot move at once, and the team needs a working dashboard
throughout. So reads go through `lib/sources/`, which:

1. tries Postgres for the dataset,
2. falls back to the Apps Script endpoint if Postgres has nothing,
3. treats "table exists but is empty" as a miss, not an answer.

Practically: port one connector, run its cron, and that dataset starts being
served from Postgres on the next request. **No deploy needed to flip it.** If a
migration turns out to be wrong, empty the table and reads fall back again.

The Apps Scripts remain the reference implementation. Do not delete them until
each platform has been verified against them for a few days.

## Source-of-truth rules

These are not stylistic. Breaking them produces numbers that look plausible and
are wrong.

- **Orders and revenue** come from Shiprocket. Shopify *validates*; it is never
  added to Shiprocket. Summing them double-counts every sale.
- **Sessions** come from GA4 only.
- **Ad spend** is platform-reported. It is the one figure each platform is
  authoritative about.
- **Verified revenue** is derived from Shopify's UTM attribution, never from a
  platform's own conversion count. Meta and Google each credit themselves for
  the same order under different attribution windows; adding those together
  routinely exceeds real revenue.
- **Everything is Asia/Kolkata calendar dates.** A timestamp converted in the
  wrong zone moves a day's revenue onto the wrong date.

### One caveat, stated honestly

UTM attribution resolves to a *platform*, not a campaign. Campaign-level revenue
in `campaign_daily` is apportioned across a day's campaigns in proportion to
spend. That is good enough to rank campaigns against each other on the same day.
It is **not** good enough to defend an exact rupee figure for one campaign.

## Why syncs re-fetch a trailing window

Every sync reloads the last 14 days, not just yesterday. All five platforms
restate recent data: Meta reattributes conversions days after the click,
Shiprocket flips orders to RTO or cancelled long after they were placed, and GA4
keeps processing for up to 48 hours. Syncing only yesterday leaves last week
permanently wrong.

Every write is an upsert on the table's natural key, so re-running a sync
overwrites a day rather than doubling it. Syncs are safe to retry and safe to
overlap.

## CSS: import order is load-bearing

`app/globals.css` imports the files in `styles/` in a specific order. Several
class names are defined **twice** — the legacy shell sets a baseline and the
workspace layer overrides it (`.metric-grid` and `.insight-grid` both change
`grid-template-columns`).

**Reordering those imports silently changes the layout.** Add new rules to
`styles/additions.css`, which is imported last.

## Vercel plan limits

Hobby allows **2 cron jobs, daily only**. `vercel.json` declares five, some
running every few hours — that needs Pro.

On Hobby, the realtime snapshot still works: `/api/metrics/realtime` refreshes it
inline when stale, deduplicated so simultaneous pollers share one upstream call.
The other syncs would run once a day, which is fine for history and stale for
today's numbers.

## Privacy

The Fastrr webhook receives real customer checkout payloads. It stores **only** a
stage name and a minute bucket. No name, phone, email, address, cart ID, order
ID, or raw payload is persisted anywhere, including logs. Keep it that way — the
aggregate counts are all the dashboard needs and all it is allowed to know.

Credential values never reach the browser. The health endpoint reports presence
and shape only; passwords are fully masked, tokens show first/last three
characters so you can tell which key is loaded.
