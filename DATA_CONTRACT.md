# AIRTH Marketing Command Center — live data contract

The dashboard refreshes `/api/dashboard-data?days=730` every 10 seconds. The Next.js server keeps credentials private, deduplicates simultaneous requests, and caches a successful Apps Script response for nine seconds.

## Existing required response

```json
{
  "ok": true,
  "generatedAt": "2026-08-24T10:30:00.000Z",
  "daily": [{
    "date": "2026-08-23", "revenue": 32300, "orders": 10,
    "sessions": 400, "spend": 9800,
    "google": { "spend": 5100, "verifiedRevenue": 18000, "verifiedOrders": 6 },
    "meta": { "spend": 4700, "verifiedRevenue": 14300, "verifiedOrders": 4 }
  }]
}
```

`revenue` must represent one website sales source of truth. Do not add Shopify and Shiprocket revenue together.

## Realtime payload used by V2

```json
"realtime": {
  "ga4": {
    "available": true,
    "summary": { "activeUsers": 2, "views": 4, "events": 7, "keyEvents": 0 },
    "cities": [], "devices": [], "events": [], "pages": []
  },
  "fastrr": {
    "available": true,
    "funnel": {
      "cartInitiated": 31, "phoneReceived": 22,
      "paymentInitiated": 15, "orderPlaced": 8
    },
    "checkoutConversionRate": 25.81,
    "paymentConversionRate": 53.33
  }
}
```

Use Fastrr webhooks and server-side aggregate storage. Do not send customer names,
phone numbers, email addresses, delivery addresses, cart IDs, or order-level records
to the dashboard.

## Optional connector health

```json
"connectors": [
  { "name": "Shopify", "status": "connected", "updatedAt": "2026-08-24T10:30:00.000Z", "message": "Daily orders current" },
  { "name": "GA4", "status": "delayed", "updatedAt": "2026-08-24T09:55:00.000Z", "message": "35 minutes behind" }
]
```

Allowed status values are `connected`, `delayed`, `error`, and `unavailable`.

## Optional campaign rankings

```json
"campaigns": [
  { "name": "Performance Max", "platform": "Google Ads", "spend": 5000, "revenue": 17000, "orders": 5, "roas": 3.4, "change": 0.12 }
]
```

Campaign revenue must use one documented attribution model. Do not mix platform-reported and verified revenue under the same label.

## Optional news and internal events

```json
"news": [
  { "title": "Raksha Bandhan promotion launched", "date": "2026-08-19", "source": "AIRTH campaign calendar" }
]
```

News is context, not proof of causality. Only approved sources should be passed to the dashboard.

## Metric rules

- Website conversion rate = website orders / GA4 sessions.
- AOV = website revenue / website orders.
- Blended ROAS = website revenue / Meta and Google spend.
- Blended CAC = Meta and Google spend / website orders.
- Verified channel ROAS = verified attributed revenue / channel spend.
- Every source must use the same timezone and date boundary: Asia/Kolkata.
- Current and comparison periods include both selected dates.

## Contracts required for the next intelligence layer

Add each source independently; failure of one connector must not stop the existing
dashboard response.

- `geoDaily`: date, state, city, sessions, orders, revenue, CVR, and AOV. Historical
  GA4 provides sessions; official commerce data provides orders and revenue.
- `trafficDaily`: date, source, medium, campaign, landing page, sessions, orders,
  revenue, and an explicit unattributed bucket.
- `campaignDaily`: platform, date, account, campaign, ad group/ad set, creative or
  placement, spend, impressions, clicks, verified orders, and verified revenue.
- `environmentDaily`: date, city, AQI, PM2.5, PM10, provider, station, and observation
  time. OpenAQ values must retain pollutant units and must not be relabelled as a
  calculated AQI without a documented conversion.
- `news`: date, title, source URL, geography, topic, and fetched timestamp. News is
  explanatory context only and must not be stated as causal evidence.
