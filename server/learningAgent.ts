import { DATA_COLLECTOR } from './dataCollector.ts';
import { TRADE_LEDGER, TradeRow } from './tradeLedger.ts';

/**
 * Way 6 — Universal Learning Agent (meta-learner) with a hard guard.
 *
 * The agent is the FINAL decision-maker for every signal when the guard toggle
 * is ON (FINAL_ARBITER). It is an online stacked ensemble:
 *   - an online logistic model over the full context vector (learns per closed trade)
 *   - Hedge experts (council survival, FPT, matrix bandit, RL) weighted by Brier loss
 *
 * Hard safety rules (balance, latency, session, strict max-open-positions, vol
 * shock, gate) are evaluated OUTSIDE the agent and can never be overridden — that
 * is the guard. The agent can only add a veto or an approval on top of them.
 */

export type AgentAuthority = 'OFF' | 'FINAL_ARBITER';

export interface LearningAgentConfig {
  enabled: boolean;
  authority: AgentAuthority;
  /** Extra win-probability margin required above break-even. */
  minMargin: number;
  /** Minimum model confidence required to approve. */
  minConfidence: number;
  updatedAt: number;
}

export interface LearningCandidate {
  symbol: string;
  direction: string;
  barrier: string;
  durationSec: number;
  stake: number;
  ask: number;
  payout: number;
  breakEven: number;
  fptProb: number;
  posteriorProb: number;
  blendedProb: number;
  ev: number;
  kelly: number;
  elapsedSec: number;
  volRatio: number;
  hurst: number;
  driftPerSec: number;
  tickVelocity: number;
  approvals: number;
  hardVetoes: number;
  weightedSurvivalProb: number;
  linucbScore: number;
  councilVerdict: 'EXECUTE' | 'HOLD' | 'VETO';
  armWinRate?: number;
  armTrials?: number;
  patternScore?: number;
  digitEdge?: number;
  researchPrior?: number;
}

export interface AgentDecision {
  verdict: 'APPROVE' | 'HOLD' | 'VETO';
  approve: boolean;
  pWin: number;
  pModel: number;
  confidence: number;
  threshold: number;
  samples: number;
  modelVersion: string;
  experts: Record<string, number>;
  rationale: string;
}

interface AgentModelState {
  weights: number[];
  samples: number;
  wins: number;
  losses: number;
  logLoss: number;
  expertBrier: Record<string, { sum: number; n: number }>;
  version: number;
}

const FEATURE_DIM = 16;
const MODEL_KEY = 'learning_agent_model';
const CONFIG_KEY = 'learning_agent_config';
const MAX_SAMPLES_FOR_SHRINK = 400;
const SHRINK_PRIOR_WEIGHT = 30;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function sigmoid(z: number): number {
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const e = Math.exp(z);
  return e / (1 + e);
}

function defaultWeights(): number[] {
  const w = Array.from({ length: FEATURE_DIM }, () => 0);
  // Intercept and prior feature (council weighted survival) start mildly informative,
  // so the agent behaves sensibly from the very first decision before any training.
  w[0] = 0;
  w[2] = 1.0;
  return w;
}

function defaultModel(): AgentModelState {
  return {
    weights: defaultWeights(),
    samples: 0,
    wins: 0,
    losses: 0,
    logLoss: 0,
    expertBrier: {},
    version: 1,
  };
}

export class UniversalLearningAgent {
  private config: LearningAgentConfig = {
    enabled: false,
    authority: 'FINAL_ARBITER',
    minMargin: 0.02,
    minConfidence: 0.02,
    updatedAt: 0,
  };
  private model: AgentModelState = defaultModel();
  private lastDecision: (AgentDecision & { symbol: string; at: number }) | null = null;
  private loaded = false;

  public init(): void {
    if (this.loaded) return;
    const savedConfig = DATA_COLLECTOR.loadSystemSetting<Partial<LearningAgentConfig>>(CONFIG_KEY);
    if (savedConfig) {
      this.config = {
        enabled: Boolean(savedConfig.enabled),
        authority: savedConfig.authority === 'FINAL_ARBITER' ? 'FINAL_ARBITER' : 'OFF',
        minMargin:
          typeof savedConfig.minMargin === 'number' && savedConfig.minMargin >= 0 && savedConfig.minMargin <= 0.3
            ? savedConfig.minMargin
            : 0.02,
        minConfidence:
          typeof savedConfig.minConfidence === 'number' &&
          savedConfig.minConfidence >= 0 &&
          savedConfig.minConfidence <= 0.9
            ? savedConfig.minConfidence
            : 0.02,
        updatedAt: Number(savedConfig.updatedAt ?? 0),
      };
    }
    const savedModel = DATA_COLLECTOR.loadSystemSetting<Partial<AgentModelState>>(MODEL_KEY);
    if (savedModel && Array.isArray(savedModel.weights) && savedModel.weights.length === FEATURE_DIM) {
      this.model = {
        ...defaultModel(),
        ...savedModel,
        weights: savedModel.weights.map((v) => (Number.isFinite(v) ? Number(v) : 0)),
        expertBrier: savedModel.expertBrier ?? {},
      };
    }
    this.loaded = true;
  }

  public setEnabled(enabled: boolean): LearningAgentConfig {
    this.init();
    this.config = {
      ...this.config,
      enabled: Boolean(enabled),
      authority: 'FINAL_ARBITER',
      updatedAt: Date.now(),
    };
    DATA_COLLECTOR.saveSystemSetting(CONFIG_KEY, this.config);
    return { ...this.config };
  }

  public getConfig(): LearningAgentConfig {
    this.init();
    return { ...this.config };
  }

  public isEnabled(): boolean {
    this.init();
    return this.config.enabled && this.config.authority === 'FINAL_ARBITER';
  }

  public getLastDecision() {
    return this.lastDecision;
  }

  /** The full context vector the model and its explanations are built on. */
  private featurize(c: LearningCandidate): number[] {
    const symbolPrior = TRADE_LEDGER.getSymbolPrior(c.symbol, 'shadow');
    const armRate = Number.isFinite(c.armWinRate ?? NaN) ? Number(c.armWinRate) : 0.5;
    const armConfidence = clamp(Number(c.armTrials ?? 0) / 60, 0, 1);
    return [
      1,
      c.breakEven,
      clamp(c.weightedSurvivalProb, 0, 1),
      clamp(c.fptProb - c.breakEven, -1, 1),
      clamp(c.ev, -1, 1),
      clamp(c.kelly * 20, 0, 1),
      clamp(c.volRatio, 0, 3),
      clamp(c.hurst, 0, 1),
      clamp((c.elapsedSec - 120) / 180, 0, 1),
      clamp(c.linucbScore, -5, 5),
      clamp(c.approvals / 19, 0, 1),
      clamp(c.posteriorProb - c.breakEven, -1, 1),
      (armRate - 0.5) * armConfidence * 2,
      clamp(c.patternScore ?? 0, -1, 1),
      clamp(c.digitEdge ?? 0, -1, 1),
      clamp((symbolPrior.winRate - 0.5) * clamp(symbolPrior.samples / 40, 0, 1) * 2, -1, 1),
    ];
  }

  private expertProbabilities(c: LearningCandidate): Record<string, number> {
    const armRate = clamp(Number.isFinite(c.armWinRate ?? NaN) ? Number(c.armWinRate) : 0.5, 0.01, 0.99);
    const linucbProb = clamp(0.5 + c.linucbScore * 0.05, 0.01, 0.99);
    const patternProb = clamp(c.blendedProb + (c.patternScore ?? 0) * 0.05, 0.01, 0.99);
    return {
      council: clamp(c.weightedSurvivalProb, 0.01, 0.99),
      fpt: clamp(c.fptProb, 0.01, 0.99),
      bandit: armRate,
      linucb: linucbProb,
      pattern: patternProb,
    };
  }

  private hedgeWeights(): Record<string, number> {
    const names = ['council', 'fpt', 'bandit', 'linucb', 'pattern'];
    const raw = names.map((name) => {
      const stat = this.model.expertBrier[name];
      const brier = stat && stat.n > 0 ? stat.sum / stat.n : 0.25;
      return { name, w: Math.exp(-3.2 * brier) };
    });
    const total = raw.reduce((s, r) => s + r.w, 0) || 1;
    const out: Record<string, number> = {};
    for (const r of raw) out[r.name] = Number((r.w / total).toFixed(4));
    return out;
  }

  public decide(candidate: LearningCandidate): AgentDecision {
    this.init();
    const x = this.featurize(candidate);
    const experts = this.expertProbabilities(candidate);
    const hedge = this.hedgeWeights();
    const expertConsensus = Object.entries(experts).reduce((sum, [name, p]) => sum + p * (hedge[name] ?? 0), 0);

    const z = x.reduce((sum, xi, i) => sum + xi * this.model.weights[i], 0);
    const pModel = sigmoid(z);
    const n = this.model.samples;
    const shrink = Math.min(n, MAX_SAMPLES_FOR_SHRINK);
    const prior = expertConsensus;
    const pBlended = (shrink * pModel + SHRINK_PRIOR_WEIGHT * prior) / (shrink + SHRINK_PRIOR_WEIGHT);
    const pWin = clamp(pBlended, 0.001, 0.999);

    const threshold = clamp(candidate.breakEven + this.config.minMargin, 0.01, 0.995);
    const margin = pWin - candidate.breakEven;
    const confidence = clamp(margin / Math.max(0.03, 1 - candidate.breakEven), 0, 1);

    const guardPass =
      candidate.councilVerdict === 'EXECUTE' &&
      candidate.hardVetoes === 0 &&
      candidate.ev > 0 &&
      candidate.breakEven < 1;

    let approve = false;
    let verdict: 'APPROVE' | 'HOLD' | 'VETO' = 'HOLD';
    if (!guardPass) {
      verdict = candidate.hardVetoes > 0 || candidate.ev <= 0 ? 'VETO' : 'HOLD';
    } else if (pWin >= threshold && confidence >= this.config.minConfidence) {
      approve = true;
      verdict = 'APPROVE';
    } else {
      verdict = 'VETO';
    }

    const rationale =
      `P(win)=${(pWin * 100).toFixed(2)}% (model ${(pModel * 100).toFixed(2)}% · prior ${(prior * 100).toFixed(2)}% · n=${n}) ` +
      `vs break-even ${(candidate.breakEven * 100).toFixed(2)}% (threshold ${(threshold * 100).toFixed(2)}%), ` +
      `confidence ${(confidence * 100).toFixed(1)}%, EV ${candidate.ev >= 0 ? '+' : ''}${(candidate.ev * 100).toFixed(2)}%. ` +
      `Hedge: ${Object.entries(hedge)
        .map(([k, v]) => `${k} ${(v * 100).toFixed(0)}%`)
        .join(' · ')}.`;

    const decision: AgentDecision = {
      verdict,
      approve,
      pWin: Number(pWin.toFixed(6)),
      pModel: Number(pModel.toFixed(6)),
      confidence: Number(confidence.toFixed(4)),
      threshold: Number(threshold.toFixed(4)),
      samples: n,
      modelVersion: `logit-ens-v${this.model.version}-n${n}`,
      experts: {
        ...experts,
        hedge_council: hedge.council,
        hedge_fpt: hedge.fpt,
        hedge_bandit: hedge.bandit,
        hedge_linucb: hedge.linucb,
        hedge_pattern: hedge.pattern,
      },
      rationale,
    };
    this.lastDecision = { ...decision, symbol: candidate.symbol, at: Date.now() };
    return decision;
  }

  /**
   * Learn strictly after a closed trade: online logistic SGD + Hedge/Brier update
   * for every expert that contributed to the decision.
   */
  public learnFromClosedTrade(trade: TradeRow): { updated: boolean; samples: number; brier: number } {
    this.init();
    const label = trade.outcome === 'win' ? 1 : trade.outcome === 'loss' ? 0 : null;
    if (label === null) return { updated: false, samples: this.model.samples, brier: 0 };

    let ctx: Record<string, unknown> = {};
    try {
      ctx = trade.context_json ? (JSON.parse(String(trade.context_json)) as Record<string, unknown>) : {};
    } catch {
      ctx = {};
    }
    const agent = (ctx.agent ?? {}) as Record<string, unknown>;
    const storedExperts = (agent.experts ?? {}) as Record<string, number>;

    // 1) Hedge experts: Brier loss on their recorded probabilities
    for (const name of ['council', 'fpt', 'bandit', 'linucb', 'pattern']) {
      const p = Number(storedExperts[name]);
      if (!Number.isFinite(p)) continue;
      const stat = this.model.expertBrier[name] ?? { sum: 0, n: 0 };
      stat.sum += (p - label) ** 2;
      stat.n += 1;
      this.model.expertBrier[name] = stat;
    }

    // 2) Logistic model: rebuild the same feature vector from the stored context
    const features = this.reconstructFeatures(trade, ctx);
    const pModel = sigmoid(features.reduce((s, xi, i) => s + xi * this.model.weights[i], 0));
    const lr = 0.08 / (1 + this.model.samples / 250);
    const l2 = 4e-4;
    const grad = label - pModel;
    for (let i = 0; i < FEATURE_DIM; i++) {
      this.model.weights[i] += lr * (grad * features[i] - l2 * this.model.weights[i]);
    }
    this.model.samples += 1;
    if (label === 1) this.model.wins += 1;
    else this.model.losses += 1;
    this.model.logLoss += -(label * Math.log(Math.max(1e-9, pModel)) + (1 - label) * Math.log(Math.max(1e-9, 1 - pModel)));

    DATA_COLLECTOR.saveSystemSetting(MODEL_KEY, this.model);
    return {
      updated: true,
      samples: this.model.samples,
      brier: Number((this.model.logLoss / Math.max(1, this.model.samples)).toFixed(4)),
    };
  }

  private reconstructFeatures(trade: TradeRow, ctx: Record<string, unknown>): number[] {
    const num = (v: unknown, fallback = 0): number => {
      const n = Number(v);
      return Number.isFinite(n) ? n : fallback;
    };
    const breakEven = num(trade.break_even, 0.7);
    const fpt = num(trade.fpt_prob, breakEven);
    const blended = num(trade.blended_prob, fpt);
    const ev = num(trade.ev, 0);
    const kelly = num(trade.kelly, 0);
    const volRatio = num(ctx.volRatio, 1);
    const hurst = num(ctx.hurst, 0.5);
    const elapsed = num(ctx.entryElapsedSec ?? trade.entry_elapsed, 180);
    const linucb = num(ctx.linucbScore, 0);
    const approvals = num(ctx.approvals, 12);
    const posterior = num(trade.posterior_prob, blended);
    const armWinRate = num(ctx.armWinRate, 0.5);
    const armTrials = num(ctx.armTrials, 0);
    const patternScore = num(ctx.patternScore, 0);
    const digitEdge = num(ctx.digitEdge, 0);
    const symbolPrior = TRADE_LEDGER.getSymbolPrior(
      trade.symbol,
      trade.mode === 'live' ? 'live' : 'shadow',
      trade.id
    );
    return [
      1,
      breakEven,
      clamp(clamp(blended, 0, 1), 0, 1),
      clamp(fpt - breakEven, -1, 1),
      clamp(ev, -1, 1),
      clamp(kelly * 20, 0, 1),
      clamp(volRatio, 0, 3),
      clamp(hurst, 0, 1),
      clamp((elapsed - 120) / 180, 0, 1),
      clamp(linucb, -5, 5),
      clamp(approvals / 19, 0, 1),
      clamp(posterior - breakEven, -1, 1),
      clamp((armWinRate - 0.5) * clamp(armTrials / 60, 0, 1) * 2, -1, 1),
      clamp(patternScore, -1, 1),
      clamp(digitEdge, -1, 1),
      clamp((symbolPrior.winRate - 0.5) * clamp(symbolPrior.samples / 40, 0, 1) * 2, -1, 1),
    ];
  }

  public getDiagnostics(): {
    config: LearningAgentConfig;
    samples: number;
    wins: number;
    losses: number;
    logLoss: number;
    accuracy: number;
    hedge: Record<string, number>;
    expertBrier: Record<string, number>;
    weights: number[];
    version: number;
    lastDecision: (AgentDecision & { symbol: string; at: number }) | null;
  } {
    this.init();
    const hedge = this.hedgeWeights();
    const expertBrier: Record<string, number> = {};
    for (const [name, stat] of Object.entries(this.model.expertBrier)) {
      expertBrier[name] = stat.n > 0 ? Number((stat.sum / stat.n).toFixed(4)) : 0.25;
    }
    const settled = this.model.wins + this.model.losses;
    return {
      config: { ...this.config },
      samples: this.model.samples,
      wins: this.model.wins,
      losses: this.model.losses,
      logLoss: Number((this.model.logLoss / Math.max(1, this.model.samples)).toFixed(4)),
      accuracy: settled > 0 ? Number((this.model.wins / settled).toFixed(4)) : 0,
      hedge,
      expertBrier,
      weights: this.model.weights.map((w) => Number(w.toFixed(4))),
      version: this.model.version,
      lastDecision: this.lastDecision,
    };
  }
}

export const LEARNING_AGENT = new UniversalLearningAgent();
