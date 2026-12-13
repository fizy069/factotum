# Errand

Errand is one personal agent repo: a server and SQLite store, self-implemented Google OAuth for Gmail and Calendar, a persistent Playwright browser with live takeover, approval cards, markdown memory, and reminders with Expo Push.
One Expo app covers iOS, Android, and Web.

## Setup

Prerequisites: Node 22+, npm, and Playwright Chromium.

```bash
npx playwright install chromium
npm install
cp .env.example .env
```

In `.env`, set the LLM key that matches `PI_PROVIDER` (default `anthropic`): `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `GEMINI_API_KEY`.

Set Google OAuth: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and redirect URI `http://localhost:3001/api/google/callback`.

## Run the server

```bash
npm run dev:server
```

Health check: [http://localhost:3001/api/health](http://localhost:3001/api/health)

## Run the phone app and the web app

**Web:** `npm run dev:web` — Expo web at [http://localhost:8081](http://localhost:8081).

**Phone (iOS / Android):** `npm run dev:app` — scan the QR code in Expo Go, or:

```bash
npm run ios -w @personal-assistant/app
npm run android -w @personal-assistant/app
```

On a physical phone, set Server URL to your machine's LAN IP in the Auth or Settings screen.

## Acceptance scripts

- “What conflicts do I have Thursday, and draft a note to move the afternoon meeting.”
- “Find three flights home next Friday under [budget] and hold the best one at the payment step.”
- “I forwarded a receipt. Draft the return email and wait for me to send it.”

```bash
npm test
npm run build
```

## Pi packages

**Imported in `apps/server/src/`:** `@earendil-works/pi-coding-agent` (`agent/runner.ts`, `agent/tools.ts`).

**In `apps/server/package.json`, not imported in source.** Both are also dependencies of `pi-coding-agent`:

- `@earendil-works/pi-agent-core`
- `@earendil-works/pi-ai`
