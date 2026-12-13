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

In `.env`, set `PI_PROVIDER` and `PI_MODEL`.

- Cloud providers need the matching key: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `GEMINI_API_KEY`. The default is `anthropic` / `claude-sonnet-4-6`.
- Local Ollama: set `PI_PROVIDER=ollama` and `PI_MODEL` to an installed model, for example `qwen3:4b`. Ollama listens on `http://127.0.0.1:11434` unless `OLLAMA_BASE_URL` says otherwise. Ollama's default context is 4096 tokens, which fits short turns. For longer tasks, set `OLLAMA_CONTEXT_LENGTH=32768` before starting Ollama, or set `PARAMETER num_ctx` in a Modelfile.

```bash
ollama pull qwen3:4b
```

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
