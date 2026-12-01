# NOTOUCH 20-Agent Syndicate

Autonomous 20-Agent Deriv `NOTOUCH` quantitative trading, real-time tick streaming, and self-learning research platform.

## Architecture (Canonical Runtime: TypeScript)

- **Backend (`server.ts`, `server/*.ts`)**: Express + `ws` + Vite middleware. Connects to Deriv Options WebSocket (`api.derivws.com`), streams live ticks to the browser over `/ws`, runs the 5-minute window chronometer & First-Passage-Time (FPT) matrix, 20-agent council, and SQLite/Neon PostgreSQL persistence.
- **Frontend (`src/`)**: React 19 + Vite + Tailwind CSS v4. Receives instant `tick`, `snapshot`, and `war_room_state` frames over WebSocket with `requestAnimationFrame` batching.
- **Learning stack (`server/tradeLedger.ts`, `matrixLab.ts`, `shadowBroker.ts`, `rlPolicy.ts`, `strategyDiscovery.ts`, `lessonStore.ts`, `patternLab.ts`, `learningAgent.ts`, `learningOrchestrator.ts`)**: Authoritative trade ledger, background paper-trading matrix lab, per-trade online learning, universal learning agent with a guard toggle, curated research ingestion. See `docs/LEARNING_STACK.md`.
- **Legacy Python (`*.py`, `app.py`)**: Parallel FastAPI prototype (kept for reference; TypeScript `server.ts` is the canonical production runtime).

## Quick Start

```bash
npm install
cp .env.example .env   # Configure DERIV_APP_ID, GEMINI_API_KEY, etc.
npm run dev            # Starts Express + Vite on http://localhost:3000
```

## Scripts

- `npm run dev` — Run development server (`tsx server.ts`)
- `npm run build` — Build production frontend (`dist/`)
- `npm start` — Run production server (`NODE_ENV=production tsx server.ts`)
- `npm run lint` — TypeScript typecheck (`tsc --noEmit`)
- `npm test` — Run unit tests (`tsx --test tests/*.test.ts`)

## Deployment Notes

- **Vercel + Render split**: Set `VITE_BACKEND_WS_URL=wss://<your-render-service>.onrender.com` in Vercel environment variables so live WebSocket ticks connect directly to Render instead of hitting Vercel's serverless proxy.
- **Render**: Upgrade off `free` plan to avoid 15-minute idle spin-downs.
