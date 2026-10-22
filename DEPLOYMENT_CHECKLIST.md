# AIRTH V2 deployment checklist

## Before every deployment

1. Confirm `.env.local` is present locally and absent from Git.
2. Run `npm run lint`.
3. Run `npm run build`.
4. Test login, logout, date selection, comparison dates, and manual refresh.
5. Confirm `/api/dashboard-data` returns `401` before login and live data after login.
6. Confirm Data Health reports the expected source timestamps.

## Required Vercel environment variables

- `DATABASE_URL` — Postgres connection string. Every dataset is read from it,
  and there is no fallback source, so the dashboard cannot start without it.
- `DASHBOARD_PASSWORD` — dashboard user password
- `SESSION_SECRET` — long random signing secret

Changing a value in Vercel requires a redeployment. Never prefix these variables
with `NEXT_PUBLIC_` and never commit their values.

## Release commands

```bash
git add -A
git commit -m "Update AIRTH marketing dashboard"
git push origin main
```

The connected Vercel project deploys `main` automatically. Check the Vercel build
log and then verify the production URL in a private browser window.

## Recovery

- Connector failure: rotate only that connector's secret and redeploy.
- Apps Script change: create a New version in the existing Web App deployment.
- Broken UI deployment: use Vercel's previous successful deployment or revert the
  Git commit; do not overwrite `.env.local`.
- Incorrect data: inspect Data Health and the source sheet refresh log before
  changing dashboard formulas.
