# AIRTH Marketing Command Center — Local Setup

## First-time setup

1. Install Node.js 22 or newer.
2. Open this folder in VS Code.
3. Create `.env.local` in the main folder, beside `package.json`.
4. Add exactly these two lines using your real values:

```env
VITE_AIRTH_API_URL=https://script.google.com/macros/s/YOUR_DEPLOYMENT_ID/exec
VITE_AIRTH_API_TOKEN=YOUR_PRIVATE_TOKEN
```

5. Open **Terminal → New Terminal** in VS Code and run:

```bash
npm install
npm run dev
```

6. Open the local URL shown in Terminal, normally `http://localhost:5173`.

## Automatic refresh

- The app fetches fresh Google Sheet data immediately when opened.
- It refreshes automatically every 5 minutes while open.
- Click the status badge at the top to refresh immediately.
- The source Google Sheet continues using its existing scheduled daily refresh.

## Connection status

- **Live data**: the connector is working.
- **Refreshing**: the app is currently requesting fresh data.
- **Demo data**: `.env.local` is missing or incomplete.
- **Connection issue**: click the badge to retry and read the message shown.

Keep `.env.local` private. Never upload it to GitHub or share its token.
