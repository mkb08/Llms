# Learning Engine — 10 Implementation Approaches (Decision Document)

**Status:** Approved and implemented — see `docs/LEARNING_STACK.md` for the shipped
architecture (all ten ways). This document is kept as the decision record.
**Scope:** Request #2 (trade persistence → continuous learning → background matrix lab → universal learning agent with guard).
**Base:** current `main` @ `545c23f` + the completed Request #1 work on this branch (saved stake + saved max-open-positions).

---

## 1. What the system already has (so we build on it, not around it)

| Layer | Current implementation | What it gives us |
|---|---|---|
| Data store | `server/dataCollector.ts` — SQLite (WAL) as hot cache, Neon/Postgres mirrored write-through; tables `windows`, `ticks`, `matrix_snapshots`, `post_mortems`, `beta_priors`, `agent_weights`, `system_settings` | Tick archive, quote archive, dual persistence, cloud brain priors |
| Window model | `server/windowMatrix.ts` — 5-min chronometer, Min 0–2 recon lock, Last-3m gate at t=120s, FPT survival math, vol ratio, Hurst, drift/velocity | Deterministic, testable signal primitives |
| Brain | `server/selfLearningEngine.ts` — Beta-Binomial priors per `symbol:subwindow:direction:regime`, LinUCB contextual arms, Hedge/Brier agent weights, symbolic veto rules, counterfactual replay at window close → `post_mortems` | Online learning skeleton + lessons |
| Council | `server/agentsNotouch.ts` — 20 agents, weighted survival, consensus gate (0 hard vetoes, ≥14 approvals) | Interpretable decision layer, already weighted by learning |
| Execution | `server/warRoomCouncil.ts` — scans the NOTOUCH universe, quotes barrier×duration matrices, auto-selects market, Agent 16 guardian (TP/rescue), Agent 20 execution, strict max-open-positions fill | Live/shadow controller, the place any new decision gate must plug into |
| Cloud brains | `server/brainRouter.ts` — Gemini key pool w/ cooldown, Groq, Nvidia NIM fallback, strict JSON schema | LLM reasoning slot already available |

**What is missing relative to your request**

1. No authoritative **trade ledger**: `matrix_snapshots.was_traded` is a flag, not a record of the actual contract, its context, decision and settlement.
2. Learning fires **per window**, not **per closed trade**.
3. No **continuous background execution** of every matrix config; the counterfactual replay only scores cells that happened to be quoted, and only at t=300s.
4. No **unified feature/lesson store** and no promotion path from "learned" → "live gate".
5. No **universal learning agent** with a guard toggle as the final decision-maker.
6. No calibrated **"did the new knowledge actually improve decisions?"** evaluation loop (shadow vs live divergence).
7. Internet research / digit-pattern knowledge has no ingestion, provenance or falsification path.

---

## 2. Shared building blocks every approach needs

Regardless of which way we go, these four pieces are prerequisites. They are what make "every trade, forever, learned from immediately" true rather than aspirational.

**A. Authoritative trade ledger (dual-write, like every other table)**
`trades` (one row per contract, live or shadow) + `trade_events` (append-only state machine: `DECIDED → BOUGHT → (SOLD_EARLY | SETTLED) → LEARNED`).
Columns: account/loginid, mode (`live|shadow`), contract_id (nullable for shadow), symbol, contract_type, direction, barrier (offset + resolved level), duration, entry window_id/elapsed_sec, stake, ask, payout, yield, break-even prob, FPT/posterior/blended probs, EV, Kelly, council verdict + full 20-agent vote JSON, learning-agent verdict + confidence + model version, quote age at fill, buy/sell price, profit, settlement source (`poc|profit_table|virtual`), full context JSON (vol ratio, Hurst, drift, velocity, recon range, regime bucket).
Triggers: `derivService` settlement path (`proposal_open_contract` with `is_sold=1`/`status!=='open'`, plus `profit_table` backfill) and the virtual settlement timer in the shadow broker.

**B. Post-trade learning trigger**
A single `onTradeClosed(tradeId)` entry point — idempotent (event row), ordered, retried. It fans out to: ledger finalize → Beta/LinUCB/Hedge updates → lesson artifact generation → learning-agent training sample → promotion checks. Must never block the trading loop (queue + micro-batch).

**C. Shadow execution engine**
The same `WarRoomController` decision code path, but with a broker interface (`propose / buy / sell / settlement`) that can be backed by (a) real Deriv WS, (b) a paper/virtual broker, (c) a deterministic tick-replay broker for offline backfill. This is the only way "it trades behind the scenes like it would on my Deriv account" stays honest — same code, different broker.

**D. Learning agent + guard**
A decision authority enum: `OFF → ADVISORY → VETO_ONLY → FINAL_ARBITER`. Hard safety rules (balance ≥ stake, infra latency, strict max positions, vol-shock veto, session validity) are **always** evaluated outside the agent and cannot be overridden — that is the guard. Every agent decision is logged with model version, inputs hash, confidence and eventual outcome, so the guard can auto-demote the agent when its calibration degrades.

---

## 3. The ten ways

Each way is a complete, buildable architecture for your request. They are ranked by how directly they satisfy "every trade learned from, all matrices tried in the background, one universal learning agent decides". They can be combined (see §4), but each works alone.

---

### Way 1 — Event-sourced trade ledger + post-trade learning loop (data-first)

**Core idea.** Make the trade — not the window — the unit of truth. Every executed contract (live now, shadow later) becomes an immutable event stream with its complete decision context. A settlement event triggers the learning pipeline for exactly that trade.

**How it lands in this codebase.** New `trades`/`trade_events` tables in `dataCollector` (SQLite + Postgres mirroring). `buyContract` writes `DECIDED`/`BOUGHT`; `derivService`'s POC handler writes `SETTLED`; a queue in `selfLearningEngine` runs `onTradeClosed` → per-trade Beta update on the exact bucket (instead of a window-level dummy vote), per-trade Hedge update using the recorded agent votes (currently a uniform placeholder is used — this is the single biggest correctness gain available), and per-trade LinUCB reward using `(sell − buy)/buy`.

**Effectiveness.** High foundational value, low risk. Immediately fixes three real defects: placeholder agent votes, no per-trade attribution, and no historical record of what was actually traded. Learning quality improves even with no new model, because rewards become real rather than reconstructed.
**Limits.** It records and learns; it does not by itself try new timings/barriers or produce new signal volume.
**Cost.** ~1.5–2 days. Storage negligible (<200 bytes/trade + JSON votes).

---

### Way 2 — Global matrix bandit lab (every config is an arm, continuously evaluated in the background)

**Core idea.** Turn the entire strategy matrix into an explicit arm registry: `arm = symbol × entry-second bucket × duration × barrier band × direction × regime`. A background lab replays stored ticks and quote snapshots to score **every arm at every second of every window**, inside or outside the Last-3m gate, traded or skipped. A hierarchical contextual bandit (Thompson sampling over Beta, LinUCB for continuous context) decides which arms are worth live execution.

**How it lands.** Extend `selfLearningEngine`'s existing replay (today: one pass at window close, only quoted cells) into a rolling evaluator with priority: recently profitable arms, arms near the gate boundary, arms with high uncertainty (UCB). Use `matrix_snapshots` + `ticks` already being archived. Promotion rule: an arm needs `n ≥ N_min`, LCB > break-even, and shadow-parity before it can be surfaced live. Only the saved stake is fixed (from `system_settings`, i.e. Request #1) — every other dimension is free.

**Effectiveness.** This is the highest-yield learning mechanism per unit of compute: ~10⁴–10⁵ labelled counterfactuals per hour from data you already store, no extra market data cost. It directly answers "which strategy has the best win rate and should provide signals".
**Limits.** Look-ahead bias is the main risk — must only use ticks strictly after the entry second, and quote prices captured before entry. Needs disciplined purging/embargo between training and evaluation windows.
**Cost.** ~3–4 days, CPU-bound background job (not on the trading loop).

---

### Way 3 — Digital twin / paper broker (true shadow trading on every config)

**Core idea.** Build `ShadowBroker` implementing the same interface the live bridge exposes (`priceProposalMatrix`, `buyContract`, `sellContractEarly`, portfolio/settlement events) with a virtual wallet, contract lifecycle timers and settlement driven by the live tick stream. Run one shadow controller per strategy permutation (or a vectorised "config swarm"). Same Agent 16 TP/rescue logic, same council, same ledger — only the broker differs.

**How it lands.** Extract a `Broker` interface from `DerivSessionBridge` (buy/sell/quotes/subscribe); `WarRoomController` accepts either. `ShadowBroker` simulates payout from the last observed quote surface and settles by replaying ticks through the contract's window. `mode='shadow'` rows land in the same `trades` table.

**Effectiveness.** Highest fidelity to "the system trades behind the scenes exactly like on my Deriv account". Catches execution-behaviour problems (quote staleness, early-sell logic, cap handling) that pure counterfactual maths cannot. Also produces a continuous, unbiased live-vs-shadow comparison for the guard.
**Limits.** Fidelity depends on quote quality; when no Deriv session exists you need a calibrated payout surface (derivable from archived `matrix_snapshots`). Simulated settlements are optimistic on fills/slippage unless modelled.
**Cost.** ~4–5 days; needs an explicit fill/slippage model (±1% like live `guardedMaxPrice`).

---

### Way 4 — Hierarchical Bayesian continual learning with drift detection

**Core idea.** Replace flat Beta buckets with a hierarchy — global → symbol → regime → sub-window → barrier band → duration — with shrinkage and exponential decay, plus CUSUM / Page–Hinkley change-point detection that widens priors (raises uncertainty) the moment a market's behaviour shifts. Selection by Thompson sampling.

**How it lands.** `beta_priors` gains parent keys and a hierarchy resolution; `getPosterior` walks from the most specific node with enough samples to the parent. Every closed trade updates the whole chain once (cheap). Drift alarm demotes a bucket's weight and logs a lesson.

**Effectiveness.** Best sample efficiency and calibration per trade; gives honest credible intervals for Kelly sizing; avoids catastrophic forgetting on regime change. Directly improves the LCB the agents already consume.
**Limits.** Discretisation loses smooth interactions; drift detectors can false-positive and temporarily over-throttle.
**Cost.** ~2–3 days; pure math, no infra.

---

### Way 5 — Offline RL / contextual Q-learning over entry timing

**Core idea.** Model the real question the matrix lab poses: *enter now with config X, wait 5 s, or skip?* State = window/recon features; actions = `(enter, barrier band, duration)` or `wait` or `skip`; reward = realised P&L / stake. Train a linear/tabular fitted-Q (or small PPO) continuously from the shadow ledger, with an ensemble for uncertainty.

**How it lands.** New `rl_policy` module in the learning engine; replay buffer from `trades`; nightly batch + incremental TD updates per closed shadow trade. The policy emits an advantage estimate for the candidate the council already selected; guard requires advantage > threshold + ensemble agreement.

**Effectiveness.** Directly captures timing value ("all entry points, all timings") that bandits treat as independent arms; can learn "wait 10 s" behaviours. Expected gain is real but modest — a few percentage points of EV — and only after a few thousand shadow trades.
**Limits.** Sample-hungry, sensitive to distribution shift, hard to explain. Not a first-phase choice; strong as an additive scorer once the ledger and lab are mature.
**Cost.** ~4–6 days incl. validation harness.

---

### Way 6 — Meta-learner "universal learning agent" as an online stacked ensemble (recommended decision layer)

**Core idea.** The universal agent is a **meta-model**, not another opinion. It consumes: the 20 council votes + weights, Beta posteriors, LinUCB score, FPT/EV/Kelly, regime features, arm statistics from the lab, and its own track record. It outputs `P(win)`, `EV`, `confidence`, and a decision. Trained **online** on every closed trade (logistic / small GBDT / online stacking with Hedge over experts). The guard toggle sets its authority: `ADVISORY` (log to debate log), `VETO_ONLY`, or `FINAL_ARBITER` (its approval is required in addition to the council).

**How it lands.** New `learningAgent.ts`; `runSingleCycle` inserts one call between council consensus and execution. Model state persisted in `system_settings`/new `model_versions` table, versioned; shadow outcomes give it training labels before it is ever allowed to block live money. Guard auto-demotes if rolling Brier score degrades vs the council baseline.

**Effectiveness.** The most robust way to make "the brain decides" true without gambling the account on one fragile model: it aggregates everything the program knows, is inspectable, learns from the very first shadow trade, and the guard makes it impossible for it to override hard risk rules. This is the component your request most specifically describes.
**Limits.** Garbage-in risk if upstream agents are correlated; needs disciplined feature logging (covered by Way 1).
**Cost.** ~3–5 days depending on model choice (start logistic + Hedge, upgrade later).

---

### Way 7 — Neuro-symbolic LLM learning agent with RAG lessons, provenance and guard

**Core idea.** Extend `brainRouter` from "one-off candidate evaluation" into a continuous learning agent: after each closed trade (and in daily/weekly roll-ups) generate **structured lesson artifacts** — `{condition, action, expected_effect, support_n, effect_size, confidence, evidence_refs}` — stored and versioned. The agent retrieves the top-k relevant artifacts + recent post-mortems + curated external research notes, and returns a decision with rationale. Guard: hard rules outside the model; LLM can veto or approve within bounds; it can never size, never exceed max positions, never bypass balance/latency checks.

**How it lands.** `lesson_artifacts`, `research_sources` tables; a retrieval function (keyword/embedding-lite, no new infra required); prompt caching and key-pool rotation already exist. Calibration ledger per model to compare LLM advice vs realised outcomes (Brier, precision of vetoes).

**Effectiveness.** Uniquely captures qualitative context ("this pattern of exhaustion usually fails after a sweep"), explains itself, and can ingest "reviews from the internet" in a governed way. But LLM advice is noisy and costly per call; used as an *additional* veto/justification layer it adds safety and interpretability rather than raw alpha.
**Limits.** Internet sources are low-signal, often marketing, sometimes wrong; must be allowlisted, timestamped, cited and falsified by the lab, never trusted as data. Token cost and latency require caching/async execution.
**Cost.** ~3–4 days + ongoing token budget.

---

### Way 8 — Automated strategy discovery (evolutionary search over a strategy DSL)

**Core idea.** Represent strategies as declarative rules over the available features (entry sub-window, barrier band, vol regime, Hurst band, drift sign, duration, confirmation conditions). Evolve a population against the shadow ledger with walk-forward validation; champions get a paper-trade probation before they can gate live signals; retired automatically on decay.

**How it lands.** New `strategyGenome.ts` + evaluator reusing the Way 2 lab for fitness. Champion configs stored with lineage and identical evaluation protocol, so results are comparable. Multiple-testing control (deflated Sharpe / Benjamini–Hochberg) to stop overfitting.

**Effectiveness.** Can discover non-obvious combinations humans won't enumerate, and it self-retires failing strategies. Highest upside for "constantly trying every strategy matrix config", highest overfitting risk.
**Limits.** Meta-overfitting, compute cost, explainability. Needs a long shadow history before promotion (weeks, not hours).
**Cost.** ~5–7 days, plus compute; best as phase 3+.

---

### Way 9 — Decoupled streaming learning service (worker + feature store)

**Core idea.** Move learning out of the API process entirely: a worker subscribes to tick/ledger events, maintains a feature store, trains incrementally (SGD logistic, bandit updates), and publishes versioned model weights that the trading loop reads from a cached table. The trading loop never waits for training.

**How it lands.** Either a second Node process (`npm run worker`) sharing the same Postgres, or a bounded-concurrency async pool inside the existing server with strict CPU budgets. Model artefacts versioned in `model_versions`; the API exposes `/api/learning/models` and a rollback switch.

**Effectiveness.** Necessary once the lab and ledger grow: protects signal-to-execution latency (currently 5 s cycles, 8 s quote freshness), enables retraining bursts without risking the trade loop, and makes deployments reproducible. It does not itself add intelligence — it makes the other ways safe at scale.
**Limits.** Ops complexity (two processes / queue), shared-state consistency, and Render free-tier memory limits.
**Cost.** ~3–4 days infra + hardening.

---

### Way 10 — Pattern / digit / sequence intelligence lab (falsification-first)

**Core idea.** Add a dedicated lab for micro-patterns: last-digit distributions, runs and repetition bias, Markov transitions of tick direction, motif n-grams, cross-asset lead-lag, volatility clustering. Score each candidate pattern in the same shadow protocol and promote only those that survive multiple-testing correction and shadow parity.

**How it lands.** New feature extractors over the tick archive; pattern stats stored per symbol/session; fed to the council as an evidence agent (not a hard gate) and to the learning agent as features.

**Effectiveness — honest assessment.** Deriv synthetic indices are generated by a volatility process with pseudo-random digits; **last-digit bias is expected to be ~zero**, so this lab's most likely product is a *negative* result, which is itself valuable (it stops the system from ever being sold a "digit strategy" myth). What is genuinely exploitable in this family is short-horizon **volatility clustering, sweep/exhaustion structure and drift asymmetry** — which the existing FPT/recon stack already models and which the pattern lab can sharpen.
**Limits.** Highest false-discovery risk of all ten; requires strict statistics or it will invent edges that do not exist.
**Cost.** ~2–3 days for the extractors + protocol; cheap to run.

---

## 4. Comparison

| # | Way | Learning signal volume | Per-trade learning | Background matrix coverage | Explainability | Risk | Build effort | Best role |
|---|---|---|---|---|---|---|---|---|
| 1 | Event-sourced ledger + post-trade loop | — | ★★★★★ | — | ★★★★★ | Very low | 2 d | **Foundation (must-have)** |
| 2 | Global matrix bandit lab | ★★★★★ | ★★★★ | ★★★★★ | ★★★★ | Medium (bias) | 4 d | **Core learner** |
| 3 | Digital twin / paper broker | ★★★★ | ★★★★ | ★★★★ | ★★★★★ | Medium (fill model) | 5 d | **Shadow executor** |
| 4 | Hierarchical Bayes + drift | ★★★ | ★★★★★ | ★★ | ★★★★★ | Low | 3 d | Calibration layer |
| 5 | Offline RL / Q-learning | ★★★★ | ★★★ | ★★★★★ | ★★ | High | 6 d | Timing scorer (phase 3) |
| 6 | Meta-learner learning agent | ★★★★ | ★★★★★ | ★★★ | ★★★★ | Medium | 4 d | **Decision layer (your request)** |
| 7 | LLM lessons + RAG + guard | ★★ | ★★★ | ★★ | ★★★★ | Medium (cost/noise) | 4 d | Veto & explanation |
| 8 | Evolutionary strategy discovery | ★★★★★ | ★★ | ★★★★★ | ★★ | High (overfit) | 7 d | Phase 4 alpha search |
| 9 | Decoupled learning worker | — | — | — | — | Low | 4 d | Scale & safety |
| 10 | Pattern/digit lab | ★★★★ | ★★ | ★★★★★ | ★★★ | High (false discovery) | 3 d | Hypothesis testing |

---

## 5. Recommended architecture (my recommendation for approval)

A **blended build**, not one single way, in four phases. Each phase ships value on its own and is independently testable.

**Phase 1 — Truth layer (Way 1 + the guard skeleton from Way 6)**
`trades` + `trade_events`, settlement hooks for live and (virtual) shadow, `onTradeClosed()` pipeline, per-trade Beta/LinUCB/Hedge updates replacing the current uniform placeholder votes, learning agent registered in `ADVISORY` mode with everything logged. Outcome: every trade forever, learned from at close, auditable.

**Phase 2 — Background matrix lab (Way 2 + Way 3)**
`Broker` interface + `ShadowBroker`; config-swarm shadow controllers; rolling arm registry and priority replay over stored ticks; the saved stake (Request #1) is the only retained config. Outcome: continuous behind-the-scenes trading of all entry points/timings/barriers/durations, ranked by win rate and LCB.

**Phase 3 — Universal learning agent (Way 6 + Way 4)**
Online stacked meta-learner fed by council votes, lab arm stats, Bayes posteriors and pattern features; hierarchical priors + drift detection; guard toggle `OFF/ADVISORY/VETO_ONLY/FINAL_ARBITER` with automatic demotion on calibration loss. Outcome: a single learning agent that is the final decision-maker for every signal, with guard rails that cannot be overridden.

**Phase 4 — Knowledge ingestion (Way 7 + Way 10 + optional 8/9)**
Lesson artifacts from every trade, curated internet research ingestion with provenance and falsification, digit/pattern lab producing honest verdicts, evolutionary search only after the lab has weeks of shadow history. Outcome: learning from every source, with evidence standards.

**Why this order.** It makes your requirement literally true (every trade stored and learned from, all configs tried in the background, one learning agent deciding) while never putting unvalidated models in front of real money, and it reuses the tables, replay maths and council weights already in the repo.

**Indicative effort.** Phase 1 ≈ 2–3 days, Phase 2 ≈ 5–7, Phase 3 ≈ 5–7, Phase 4 ≈ 6–9. Each phase ends with tests, a DB migration (SQLite + Postgres, same mirroring pattern), and a UI panel.

**KPIs we would hold the build to.** Calibration (Brier vs baseline), per-bucket win rate vs break-even, realised EV per trade, shadow-vs-live divergence, veto precision/recall of the learning agent, and max concurrent positions never exceeding the saved strict cap.

---

## 6. Decisions I need from you before writing Fix-2 code

1. **Which way(s)?** The blended 4-phase plan above, or a single way to start with (e.g. Way 1+6 only)?
2. **Guard default.** When the learning agent ships, should it start `ADVISORY` (logs only), `VETO_ONLY`, or go straight to `FINAL_ARBITER`? My strong recommendation: `ADVISORY` until it has ≥100 shadow-settled trades, then auto-escalate with your one-click override.
3. **Shadow scope.** Run the matrix lab on all ~15 NOTOUCH symbols continuously (heavier CPU, best coverage), or rotate symbols in batches to stay within the Render CPU/RAM budget?
4. **Internet learning.** Curated, allowlisted, cited sources only (recommended), or open-ended web ingestion? Open-ended ingestion will mostly import marketing noise and cannot be trusted as training data.
5. **Live authority of the background lab.** Confirm that shadow trades never touch real balances and that shadow stakes always come from your saved stake only.

Once you approve a direction (and answer 2–3 above), I will implement it strictly scoped, with the same test/migration discipline used for Fix 1.
