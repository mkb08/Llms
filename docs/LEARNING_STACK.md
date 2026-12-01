# Learning Stack — Implemented Architecture (Request #2)

All ten approved approaches are implemented. This document is the map; the proposal
with the original reasoning is in `docs/LEARNING_ENGINE_PROPOSAL.md`.

## What runs where

| Way | Module | What it does | Trigger |
|---|---|---|---|
| 1 | `server/tradeLedger.ts` | Authoritative `trades` + `trade_events` ledger. Every executed contract (live **and** paper) stored with its full decision context, agent verdict, expert probabilities and settlement. | On decision, fill, settlement |
| 2 | `server/matrixLab.ts` | Arm registry `symbol × entry second × barrier band × duration × direction`; dense counterfactual replay of every closed window (deep markets: full grid, light markets: reduced grid) | Window close (queued) |
| 3 | `server/shadowBroker.ts` + lab swarm | Digital twin: virtual wallet, paper fills, settlement by live tick stream (barrier touch = loss). Payout surface calibrated from archived real quotes. | Every 15 s |
| 4 | `server/selfLearningEngine.ts` + ledger pipeline | Per-trade Beta posteriors, LinUCB, Hedge/Brier agent weights — now updated from **each closed trade**, not once per window | Every closed trade |
| 5 | `server/rlPolicy.ts` | Tabular Q over market state (volatility × phase × Hurst) learning enter-vs-wait advantage | Window close (deep markets) |
| 6 | `server/learningAgent.ts` | Universal learning agent: online logistic meta-learner + Brier-weighted Hedge experts; **FINAL_ARBITER** when the guard is ON | Every executable signal + every closed trade |
| 7 | `server/lessonStore.ts` | Structured lesson artifact per trade, rolling support-weighted rules, curated research ingestion with provenance | Per trade / every 2 min / on demand |
| 8 | `server/strategyDiscovery.ts` | Evolutionary search over a strategy DSL, fitness from payout-aware arm statistics, champion/retire lifecycle | Every 5 min |
| 9 | `server/learningOrchestrator.ts` | Bounded learning worker: owns all timers and the single idempotent post-trade pipeline; never blocks execution | Continuous |
| 10 | `server/patternLab.ts` | Digit uniformity (chi-square, multiple-testing aware), runs test, Markov continuation; falsification-first | Window close (deep markets) |

## Data flow

```
Deriv WS ─┬─ ticks ──► RECON_TRACKER ──► DATA_COLLECTOR (ticks, windows)
          │                     └──────► at window close: MATRIX_LAB queue,
          │                                            PATTERN_LAB, RL_POLICY
          └─ proposal_open_contract ──► TRADE_LEDGER.close()
                                            └─► LEARNING_ORCHESTRATOR.onTradeClosed()
                                                  ├─ Beta prior (exact bucket)
                                                  ├─ LinUCB (config family)
                                                  ├─ Hedge weights (real agent votes)
                                                  ├─ LEARNING_AGENT (online logistic + experts)
                                                  └─ LESSON_STORE artifact
War Room ──► council ──► LEARNING_AGENT.decide() (if guard ON) ──► buy ──► TRADE_LEDGER
```

## Guard semantics (as approved)

- Toggle is **OFF by default**. When ON, the agent is immediately `FINAL_ARBITER` —
  its approval is required for every live signal and it can veto council-approved trades.
- Hard safety rules live **outside** the agent and cannot be overridden by it:
  window gate, balance ≥ stake, latency, session validity, volatility veto rules,
  and the strict saved max-open-positions cap.
- Every decision is logged with its probabilities, expert weights, model version and
  eventual outcome, so calibration is always auditable.
- The agent learns from the first closed trade; before that it shrinks toward the
  Brier-weighted expert consensus, so it behaves sensibly from the first decision.

## Background lab scope (as approved)

- Deep grid: `R_100, 1HZ100V, R_75, 1HZ75V, R_50, 1HZ50V`
- Light grid: every other symbol that produces ticks
- The **only** retained config is the saved stake from `system_settings`
  (`war_room_strict_settings`); barrier, duration, entry second and direction are all
  explored.
- Paper trades are capped (40 open globally, ≤ savedMax+2 per symbol) and never touch
  a real balance.

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/learning/stack` | Full diagnostics of the whole stack |
| GET/POST | `/api/learning/agent` | Agent diagnostics / `{ enabled: boolean }` guard toggle |
| GET | `/api/learning/ledger?limit=&mode=` | Trade ledger + aggregate stats |
| GET | `/api/learning/lab?symbol=` | Arm summary / per-symbol arms |
| GET | `/api/learning/patterns` | Digit, runs and continuation statistics |
| GET | `/api/learning/strategies` | Population, champion, best genomes |
| GET | `/api/learning/rl` | Q-table summary |
| GET | `/api/learning/lessons` | Lesson artifacts |
| GET/POST | `/api/learning/research` | Curated sources / ingest `{ url }` |
| POST | `/api/learning/research/status` | `{ id, status }` mark validated/rejected |
| GET | `/api/learning/worker` | Learning worker counters |

## New tables (SQLite + Postgres mirrored)

`trades`, `trade_events`, `shadow_arms`, `pattern_stats`, `rl_q`,
`strategy_genomes`, `lesson_artifacts`, `research_sources`, `system_settings`
(strict settings, agent config, agent model).

## Verification

- `npm test` — 16 tests covering strict position limits, payout monotonicity, agent
  gating + learning, ledger idempotency, matrix-lab replay, pattern statistics and the
  post-trade learning pipeline.
- `npm run lint` — typecheck.
- Boot the server and open **Learning & Brain** to see the live guard toggle, ledger,
  matrix lab, lessons, patterns, strategy population and curated research panel.
