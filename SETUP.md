# Setup and migration

Do these in order. Each step leaves the dashboard working, so you can stop at any
point and pick it up later.

Nothing here requires taking the current dashboard down.

---

## Step 0 — It already works

The reorganised app still reads from your existing Apps Script endpoint. Deploy
it and everything renders exactly as before, just faster:

- history is fetched once per page load instead of every 10 seconds
- the live counter polls a ~2KB endpoint instead of a 234KB one
- Apps Script invocations drop by roughly 99%

That alone should end the timeouts. Everything below is migration.

---

## Step 1 — Set the password (5 minutes)

Two supported ways. Set one or the other in Vercel → Settings → Environment
Variables, as type **Secret**. If both exist, the hash wins.

**`DASHBOARD_PASSWORD`** — the password itself. Change it by editing the
variable and redeploying. Marked Secret, Vercel hides the value once saved.

**`DASHBOARD_PASSWORD_HASH`** — stricter. Generate it with:

```bash
npm run hash-password | pbcopy
```

It cannot be turned back into the password, so anyone who reaches the
environment learns nothing reusable. The cost is that changing the password
means running the command again rather than typing the new one.

Pick by how the password is treated elsewhere: if it is unique to this
dashboard, the plain variable is a reasonable choice and far easier to rotate.
If it is shared with anything else, use the hash — and better, stop sharing it.

To switch from the hash back to the plain variable, delete
`DASHBOARD_PASSWORD_HASH` and redeploy.

Also set a strong `SESSION_SECRET` if you have not:

```bash
openssl rand -base64 48
```

Changing `SESSION_SECRET` logs everyone out. Do it once, at a quiet moment.

---

## Step 2 — Create the database (10 minutes)

Vercel dashboard → **Storage** → **Create Database** → **Postgres**.

Copy the connection string into `DATABASE_URL`, both in Vercel and in your local
`.env.local`. Then:

```bash
npm run db:migrate
```

This creates every table and is safe to re-run. Nothing changes on the dashboard
yet — the tables are empty, so reads still fall back to Apps Script.

---

## Step 3 — Migrate one platform at a time

**Order matters.** Commerce first: the ads sync needs Shopify's UTM data to
calculate verified revenue.

For each platform: add its credentials, run its sync manually, check the numbers
against the Apps Script dashboard, then move on.

To run a sync by hand, set `CRON_SECRET` locally and call it:

```bash
curl -H "Authorization: Bearer $CRON_SECRET" "http://localhost:3311/api/cron/commerce?days=30"
```

### 3a. Commerce — Shiprocket + Shopify

```
SHIPROCKET_API_EMAIL
SHIPROCKET_API_PASSWORD
SHOPIFY_STORE_DOMAIN
SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET   (the pair your Apps Script uses)
```

Then `/api/cron/commerce?days=30`. Check that official revenue matches. Once it
does, backfill further: `?days=365`.

### 3b. Analytics — GA4

This needs a **service account**, which is new. Inside Apps Script, GA4
authenticated as you; a web app has no ambient identity.

1. Cloud Console → IAM → Service Accounts → Create.
2. Keys → Add Key → JSON. Copy the `private_key` value verbatim.
3. **In GA4**: Admin → Property Access Management → add the service account
   email as a **Viewer**. Skipping this is the most common failure — every
   report comes back empty with no error.

```
GA4_PROPERTY_ID
GOOGLE_SERVICE_ACCOUNT_EMAIL
GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY
```

Then `/api/cron/analytics?days=30`.

This is what unlocks **CVR & Geography** — the screen currently showing a
placeholder. Sessions from GA4 join to orders from commerce on city and state.

### 3c. Ads — Meta

```
META_ACCESS_TOKEN        (System User token, needs ads_read)
META_AD_ACCOUNT_IDS      (digits only, comma separated, no act_ prefix)
```

Then `/api/cron/ads?days=30`. This unlocks the campaign table on the Meta Ads
Center.

### 3d. Ads — Google

Also new: your `Google Daily` sheets were filled by a script running *inside* the
Google Ads UI, which cannot run here. This replaces it with the real API.

```
GOOGLE_ADS_DEVELOPER_TOKEN     ads.google.com -> Tools -> API Center
GOOGLE_ADS_CLIENT_ID           Cloud Console -> Credentials -> OAuth client
GOOGLE_ADS_CLIENT_SECRET
GOOGLE_ADS_REFRESH_TOKEN       one-time consent flow
GOOGLE_ADS_CUSTOMER_ID         9896512193   (your AIRTH account, dashes stripped)
```

The connector reproduces everything the old Google Ads Script collected:

| Report | Feeds |
|---|---|
| Daily account spend | Overview, blended ROAS |
| Campaign | Google Ads Center campaign table |
| Ad group | Campaign detail |
| Keywords | What you bid on |
| Search terms | **Queries spending without converting** |
| Regional delivery | Regional spend, by location of presence |

Ad groups, keywords, search terms and regions are optional: Performance Max has
no keywords, and Google withholds search terms below its privacy thresholds.
If any are unavailable the sync records a warning and continues — daily spend
and campaigns are never lost to them.

The developer token needs approval from Google for production access — basic
access is usually granted quickly, but apply early.

### 3e. Live checkout — Fastrr

```bash
openssl rand -hex 24
```

Set it as `FASTRR_WEBHOOK_SECRET`, then give Fastrr this webhook URL:

```
https://your-dashboard.vercel.app/api/webhooks/fastrr
```

with header `X-Fastrr-Secret` set to the same value.

The endpoint stores only aggregate stage counts. No customer data is persisted —
verify this yourself in `app/api/webhooks/fastrr/route.ts` before pointing real
checkout traffic at it.

### 3f. News

Optional. Works with no configuration using a built-in India retail feed list.
Override with `NEWS_FEEDS` (comma-separated RSS URLs).

---

## Step 4 — Turn on the schedule

You are on the **Hobby** plan, which allows **2 cron jobs, daily only**, and caps
functions at **60 seconds**. `vercel.json` therefore ships with no crons — a
config exceeding those limits makes the whole deployment fail.

Nothing needs a cron until you have a database. Until then the dashboard reads
the Apps Script endpoint, and the live counter refreshes itself on demand.

**On Hobby**, add at most two, once a day, to `vercel.json`:

```json
{
  "crons": [
    { "path": "/api/cron/commerce",  "schedule": "0 1 * * *" },
    { "path": "/api/cron/analytics", "schedule": "0 2 * * *" }
  ]
}
```

Run the others by hand when you need them (see the curl command above).

**On Pro**, you get 40 crons on any schedule and 300-second functions, which is
what the full pipeline is designed for:

```json
{
  "crons": [
    { "path": "/api/cron/commerce",  "schedule": "15 */2 * * *" },
    { "path": "/api/cron/analytics", "schedule": "30 */2 * * *" },
    { "path": "/api/cron/ads",       "schedule": "45 */2 * * *" },
    { "path": "/api/cron/realtime",  "schedule": "*/5 * * * *" },
    { "path": "/api/cron/news",      "schedule": "0 6,14 * * *" }
  ]
}
```

Vercel sets `CRON_SECRET` automatically for scheduled invocations.

Check Data health in the dashboard after the first scheduled run — it shows when
each connector last succeeded and what the error was if it did not.

---

## Step 5 — Retire the Apps Scripts

Only when every platform has been verified against the old numbers for a few days.

1. Remove `AIRTH_API_URL` and `AIRTH_API_TOKEN` from Vercel.
2. Confirm the dashboard still renders — Data health should show every connector
   served from `postgres`.
3. Delete `lib/sources/apps-script.ts` and its branch in `lib/sources/index.ts`.
4. Turn off the Apps Script triggers.

Keep the scripts themselves. They are the reference for every API quirk that was
already solved, and they cost nothing to leave sitting in Drive.

---

## Rotating a key later

1. Reissue it at the provider.
2. Update the variable in Vercel → Settings → Environment Variables.
3. Redeploy.
4. Check **Data health** — the connector should go green within one sync.

The Data health screen lists every key, whether it is present and well-formed,
and where to reissue it. Secret values are never shown.

---

## When something breaks

Open **Data health** first. It answers "which connector, and what was the error"
without reading logs.

| Symptom | Likely cause |
|---|---|
| One connector red, others fine | That platform's credentials — the screen names the key |
| GA4 returns empty, no error | Service account not added as Viewer *in GA4* (step 3b.3) |
| Google Ads 403 | Developer token not approved, or missing `GOOGLE_ADS_LOGIN_CUSTOMER_ID` for an MCC |
| Meta 400 on long ranges | Rate limit; the connector already retries and windows requests |
| Everything falls back to Apps Script | `DATABASE_URL` unset, or tables empty — run a sync |
| Revenue looks doubled | Something is summing Shopify and Shiprocket. See ARCHITECTURE.md |
