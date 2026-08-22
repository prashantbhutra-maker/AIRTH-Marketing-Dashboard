# Local setup

1. Duplicate `.env.example` and rename the copy `.env.local`.
2. Replace its four placeholders with your private values.
3. In VS Code, open **Terminal → New Terminal**.
4. Run:

```bash
npm install
npm run dev
```

5. Open `http://localhost:3000`.

Use the deployed Google Apps Script URL ending in `/exec`. Do not use `/dev`.

Generate a session secret on Mac with:

```bash
openssl rand -base64 32
```

Keep `.env.local` private. It is ignored by Git and must never be uploaded to GitHub.
