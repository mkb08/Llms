export interface LearningMethodSpec {
  id: string;
  rank: number;
  name: string;
  roleInHybrid: string;
  mathFormula: string;
  pros: string[];
  cons: string[];
  latencyImpact: string;
  sampleEfficiency: string;
  selectedForHybrid: boolean;
}

export const LEARNING_COUNCIL_METHODS: LearningMethodSpec[] = [
  {
    id: 'counterfactual-replay',
    rank: 1,
    name: 'Counterfactual Full-Matrix Shadow Replay',
    roleInHybrid: 'Core Multiplier (100x-300x Signal Yield per 5m Window)',
    mathFormula:
      'Y_counter(s, d, b, t) = 1[ forall tau in [t, t+d]: S(tau) != B(t, b) ] ; R_counter = Y * Payout(s,d,b,t) - Stake',
    pros: [
      'Evaluates every valid (symbol, second in 120..300s, duration, barrier) cell whether traded or skipped',
      'Eliminates survivorship and selection bias from agents only trading conservative cells',
      'Directly answers Agent 17 forensic question: was second t+12 or barrier +1.5 superior?',
    ],
    cons: [
      'Requires tick-level high-frequency storage and clean proposal quote snapshots to avoid look-ahead bias',
      'High CPU burst at window close (t=300s) if matrix dimensions are unbounded',
    ],
    latencyImpact: '0.0 ms live trading latency (executes asynchronously at t=300s window settlement)',
    sampleEfficiency: 'Extreme (generates ~250-500 labeled matrix counterfactuals per 5-minute window)',
    selectedForHybrid: true,
  },
  {
    id: 'bayesian-beta-binomial',
    rank: 2,
    name: 'Hierarchical Beta-Binomial & Dirichlet Survival Priors',
    roleInHybrid: 'Base Survival Probability Estimator P_surv(cell | regime)',
    mathFormula:
      'P_surv ~ Beta(alpha_0 + sum(w_i * win_i), beta_0 + sum(w_i * loss_i)) with exponential decay w_i = exp(-lambda * age_i)',
    pros: [
      'Closed-form O(1) conjugate updates after every window with exact credible intervals (LCB for conservative Kelly sizing)',
      'Hierarchical shrinkage pools sparse cells (e.g., t=265s, +1.8 barrier) back toward parent regime priors',
      'Zero catastrophic forgetting when decayed exponentially across rolling 500-window horizons',
    ],
    cons: [
      'Assumes conditional exchangeability within a discretized regime bucket',
      'Cannot model smooth non-linear interactions across continuous tick acceleration without contextual features',
    ],
    latencyImpact: '< 0.05 ms lookup during Last-3-Minutes execution',
    sampleEfficiency: 'High (meaningful shrinkage from 5-15 observations using parent regime prior)',
    selectedForHybrid: true,
  },
  {
    id: 'linucb-thompson',
    rank: 3,
    name: 'Contextual Multi-Armed Bandits (LinUCB / Thompson Sampling)',
    roleInHybrid: 'Intra-Window Micro-Timing & Barrier Cell Selector',
    mathFormula:
      'theta_a = A_a^-1 b_a ; score(a | x_t) = x_t^T theta_a + alpha * sqrt(x_t^T A_a^-1 x_t) ; EV_net = score * payout - 1',
    pros: [
      'Balances exploitation of winning Last-3-Min cells with structured exploration of adjacent offsets/seconds',
      'Conditions directly on real-time Min 0-2 Recon context vector x_t (range, sweep ratio, Hurst, vol ratio)',
      'Fast incremental Sherman-Morrison rank-1 matrix updates without batch retraining',
    ],
    cons: [
      'Linear reward assumption struggles if touch hazard is strongly non-monotonic in volatility',
      'Exploration cost on Real accounts must be bounded by counterfactual shadow exploration + EV floor',
    ],
    latencyImpact: '< 0.25 ms for 64 matrix arms per second',
    sampleEfficiency: 'High when warm-started with Counterfactual Shadow Replay outcomes',
    selectedForHybrid: true,
  },
  {
    id: 'hedge-meta-learning',
    rank: 4,
    name: 'Dynamic Agent Credibility Meta-Learning (Hedge / Multiplicative Weights)',
    roleInHybrid: 'Real-Time Voting Weight Calibration for Agents 1-19',
    mathFormula:
      'w_k^(t+1) = w_k^(t) * exp(-eta * loss(v_k^(t), y^(t))) / Z_t ; Brier / Log-Loss calibration per agent',
    pros: [
      'Mathematically guarantees regret bound O(sqrt(T ln N)) relative to the single best oracle agent in hindsight',
      'Automatically silences agents whose thesis fails in a regime shift and amplifies accurate specialists (e.g. Red-Team Critic)',
      'Transparent, auditable agent credibility leaderboard inside the War Room',
    ],
    cons: [
      'Requires disciplined per-agent probabilistic votes (0..1 survival estimate) rather than vague prose',
      'Slow to react if learning rate eta is too conservative during abrupt volatility regime transitions',
    ],
    latencyImpact: '< 0.02 ms dot-product aggregation in Agent 20 Consensus Arbiter',
    sampleEfficiency: 'Moderate-High (updates across all 20 agents on every settled window)',
    selectedForHybrid: true,
  },
  {
    id: 'episodic-rag-veto',
    rank: 5,
    name: 'Episodic Forensic Memory RAG + Symbolic Veto Extraction',
    roleInHybrid: 'Hard Tail-Risk Guardrail & LLM Autopsy Injection',
    mathFormula:
      'sim(x_t, e_i) = cosine(z(x_t), z(e_i)) ; Veto(x_t) = 1 if exists rule R_j(x_t) with historical touch_rate > theta_veto',
    pros: [
      'Prevents repeating rare catastrophic tail-risk losses (e.g., hour-boundary jump spikes or unswept magnet traps)',
      'Converts Agent 17 post-mortem narratives into deterministic zero-latency symbolic predicates',
      'Gives LLM agents concrete historical precedents ("Window #412 touched +0.85 at t=274s under identical vol_ratio")',
    ],
    cons: [
      'Vector retrieval adds 5-15 ms I/O if queried naively inside the tick loop',
      'Symbolic rules can overfit single outlier losses unless pruned by statistical support thresholds',
    ],
    latencyImpact: '0.1 ms for compiled symbolic veto predicates; 8 ms async for episodic RAG retrieval',
    sampleEfficiency: 'Very High for rare tail-risk avoidance (1-3 outlier autopsies yield permanent guardrails)',
    selectedForHybrid: true,
  },
  {
    id: 'online-hazard-calibration',
    rank: 6,
    name: 'Online Logistic / Survival Hazard Calibration (FTRL-Proximal)',
    roleInHybrid: 'Continuous First-Passage Probability Calibration Layer',
    mathFormula:
      'logit P_touch(t, d, b) = w^T phi(FPT_theory, vol_ratio, velocity, dist_to_magnet) ; w updated via Follow-The-Regularized-Leader',
    pros: [
      'Corrects systematic bias between theoretical Wiener FPT math and Deriv empirical jump/synthetic dynamics',
      'Outputs well-calibrated probabilities required for accurate Fractional Kelly sizing',
    ],
    cons: [
      'Sensitive to feature scaling and non-stationarity across different Deriv symbol classes',
      'Less interpretable to the 20-agent council than Beta priors + explicit symbolic rules',
    ],
    latencyImpact: '< 0.1 ms inference',
    sampleEfficiency: 'Moderate (requires 150-300 windows before L1/L2 weights stabilize)',
    selectedForHybrid: false,
  },
  {
    id: 'evolutionary-genetic',
    rank: 7,
    name: 'Evolutionary / Genetic Cohort Weight Optimization',
    roleInHybrid: 'Offline Overnight Hyperparameter Sweep (Excluded from Live Loop)',
    mathFormula:
      'W_gen+1 = Mutate(Crossover(TopK(Fitness_Sharpe_Sortino(W_gen)))) across 500-window cohorts',
    pros: [
      'Discovers non-convex threshold combinations (e.g., early-exit resale take-profit % vs remaining time)',
      'Derivative-free optimization over complex simulated early-sell trajectories',
    ],
    cons: [
      'High risk of overfitting historical noise across small cohorts',
      'Too sample-inefficient and slow for window-by-window online adaptation',
    ],
    latencyImpact: 'High (batch offline evaluation)',
    sampleEfficiency: 'Low (requires hundreds of windows per generation)',
    selectedForHybrid: false,
  },
];

export interface PhaseRoadmapItem {
  phase: string;
  title: string;
  status: 'COMPLETED' | 'NEXT_AWAITING_CONFIRMATION' | 'QUEUED';
  modules: string[];
  summary: string;
}

export const PHASE_ROADMAP: PhaseRoadmapItem[] = [
  {
    phase: 'Phase 1',
    title: 'Core Architecture, Official Deriv OAuth/WS & Cognitive Brain Router',
    status: 'COMPLETED',
    modules: [
      'config.py',
      'deriv_oauth_and_ws.py',
      'brain_router.py',
      'requirements.txt',
      'server.ts + server/derivService.ts + server/brainRouter.ts',
      'Dockerfile + cloudbuild.yaml + vercel.json',
    ],
    summary:
      'Self-Learning Council Blueprint, official Deriv OAuth 2.0 + fallback parser, Real/Demo switcher, live NOTOUCH universe/proposal scanner, and multi-key Gemini/Groq/Nvidia router.',
  },
  {
    phase: 'Phase 2',
    title: '5-Min Chronometrist, Config Matrix Tensor & Self-Learning Engine',
    status: 'COMPLETED',
    modules: [
      'window_clock_and_matrix.py',
      'data_collector.py',
      'self_learning_engine.py',
      'server/windowMatrix.ts + server/dataCollector.ts + server/selfLearningEngine.ts',
    ],
    summary:
      'Exact 0-120s Recon vs 120-300s Last-3-Min Sniper gate, multi-dimensional matrix tensor, SQLite/DuckDB tick ledger, and Counterfactual Bayesian-Bandit + Hedge engine.',
  },
  {
    phase: 'Phase 3',
    title: '20 Specialized NOTOUCH Quantitative Agents',
    status: 'COMPLETED',
    modules: ['agents_notouch.py', 'server/agentsNotouch.ts'],
    summary:
      'All 20 quantitative agents (Chronometrist, Trap Mapper, FPT Mathematician, Barrier Optimizer, Red-Team Critic, Sandbox Verifier, Live Guardian, Post-Mortem Surgeon).',
  },
  {
    phase: 'Phase 4',
    title: 'Live War Room Consensus, Mid-Trade Rescue & Full War Room UI',
    status: 'COMPLETED',
    modules: ['war_room_council.py', 'app.py', 'server/warRoomCouncil.ts', 'src/components/WarRoomSection.tsx'],
    summary:
      'Autonomous live 20-agent debate loop, consensus execution gate inside Last-3-Min window, Agent 16 tick-by-tick early-sell rescue loop, and live War Room dashboard.',
  },
];

export const PROJECT_FILE_TREE = `notouch-syndicate/
├── requirements.txt             # Python FastAPI, websockets, google-genai, DuckDB, SciPy
├── .env.example                 # Deriv App ID, Gemini/Groq/Nvidia keys, Cloud Run / Vercel env
├── config.py                    # Typed config & Last-3-Minutes Doctrine thresholds
├── deriv_oauth_and_ws.py        # Official Deriv OAuth 2.0, Real/Demo switcher, NOTOUCH WS bridge
├── brain_router.py              # Async multi-key Gemini/Groq/Nvidia router + JSON schema lock
├── window_clock_and_matrix.py   # 5m Chronometrist, Min 0-2 Recon, FPT & Config Matrix Tensor
├── data_collector.py            # Async SQLite WAL + DuckDB self-collected ledger
├── self_learning_engine.py      # Counterfactual Replay, Beta-Binomial, LinUCB, Hedge & Vetoes
├── agents_notouch.py            # All 20 specialized NOTOUCH quantitative agents
├── war_room_council.py          # Autonomous 20-agent live debate & Agent 16 Best-Way-Out loop
├── app.py                       # FastAPI + WebSocket production entrypoint
├── Dockerfile / cloudbuild.yaml # Google Cloud Run container + WebSocket session affinity
├── vercel.json                  # Vercel Edge SPA + rewrite proxy to Cloud Run backend
└── server.ts + src/             # Live Full-Stack AI Studio / Cloud Run Express + React UI`;
