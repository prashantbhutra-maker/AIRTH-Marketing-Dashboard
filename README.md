# AIRTH Marketing Dashboard

Private, password-protected marketing intelligence dashboard for AIRTH.

## Included

- Live Google Apps Script data through a server-side connector
- API token hidden from visitors and browser source
- Password-protected dashboard with secure HTTP-only sessions
- Automatic refresh every five minutes and manual refresh
- Modular `lib/connectors` folder for future data sources
- Standard Next.js project compatible with Vercel

## Environment variables

Copy `.env.example` to `.env.local` for local development and provide:

```env
AIRTH_API_URL=https://script.google.com/macros/s/YOUR_DEPLOYMENT_ID/exec
AIRTH_API_TOKEN=YOUR_PRIVATE_API_TOKEN
DASHBOARD_PASSWORD=YOUR_PRIVATE_DASHBOARD_PASSWORD
SESSION_SECRET=YOUR_LONG_RANDOM_SESSION_SECRET
```

Never commit `.env.local`. Add the same four variables privately in Vercel.

## Local development

```bash
npm install
npm run dev
```

Open `http://localhost:3000`.

## Customisation

- Dashboard UI and calculations: `app/dashboard-client.tsx`
- Styling: `app/globals.css`
- AIRTH Apps Script connector: `lib/connectors/airth-apps-script.ts`
- Data API route: `app/api/dashboard-data/route.ts`
- Authentication: `lib/auth.ts` and `app/api/login/route.ts`

Add future platform integrations as separate server-side files under `lib/connectors`. Keep credentials in server environment variables without `NEXT_PUBLIC_` or `VITE_` prefixes.
