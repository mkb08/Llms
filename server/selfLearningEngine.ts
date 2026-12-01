import { canLearnMarket } from './marketPolicy.ts';
import { DATA_COLLECTOR } from './dataCollector.ts';

export interface BetaPosterior {
  bucketKey: string;
  alpha: number;
  beta: number;
  samples: number;
  mean: number;
  lowerCredibleBound: number;
}

export interface SymbolicVetoRule {
  ruleId: string;
  description: string;
  minVolRatio?: number;
  maxElapsedSec?: number;
  touchRate: number;
  supportCount: number;
}

export class SelfLearningEngine {
  private betaPriors = new Map<string, { alpha: number; beta: number; samples: number }>();
  private agentWeights = new Map<number, number>();
  private linucbArms = new Map<string, { A: number[][]; b: number[] }>();
  private vetoRules: SymbolicVetoRule[] = [
    {
      ruleId: 'VETO_EXPANSION_SHOCK_EARLY',
      description: 'Block Early Last-3m entry when volatility expands > 1.85x Recon baseline',
      minVolRatio: 1.85,
      maxElapsedSec: 180,
      touchRate: 0.42,
      supportCount: 12,
    },
  ];
  private recentLessons: string[] = [];
  private readonly decay = 0.995;
  private readonly dim = 8;

  constructor() {
    for (let i = 1; i <= 20; i++) {
      this.agentWeights.set(i, 1 / 20);
    }
    this.loadHydratedState();
  }

  public async init(): Promise<void> {
    await DATA_COLLECTOR.init();
    this.loadHydratedState();
  }

  private loadHydratedState(): void {
    try {
      for (const row of DATA_COLLECTOR.loadAllBetaPriors()) {
        this.betaPriors.set(row.bucket_key, {
          alpha: row.alpha,
          beta: row.beta,
          samples: row.samples,
        });
      }
      for (const w of DATA_COLLECTOR.loadAllAgentWeights()) {
        this.agentWeights.set(w.agent_id, w.weight);
      }
      const loadedLessons: string[] = [];
      for (const pm of DATA_COLLECTOR.getRecentPostMortems(10)) {
        if (typeof pm.lesson_summary === 'string') {
          loadedLessons.push(pm.lesson_summary);
        }
      }
      if (loadedLessons.length > 0) {
        this.recentLessons = loadedLessons;
      }
    } catch {
      // Fresh database
    }
  }

  public buildBucketKey(symbol: string, elapsedSec: number, direction: string, volRatio: number): string {
    const subWin = elapsedSec < 180 ? 'EARLY' : elapsedSec < 240 ? 'MID' : 'ULTRA';
    const regime = volRatio < 0.85 ? 'COMPRESSED' : volRatio <= 1.25 ? 'NORMAL' : 'EXPANDING';
    return `${symbol}:${subWin}:${direction}:${regime}`;
  }

  public getPosterior(bucketKey: string): BetaPosterior {
    const cur = this.betaPriors.get(bucketKey) || { alpha: 9.0, beta: 1.5, samples: 0 };
    const mean = cur.alpha / Math.max(1e-9, cur.alpha + cur.beta);
    const n = cur.alpha + cur.beta;
    const se = Math.sqrt((mean * (1 - mean)) / Math.max(1, n + 1));
    const lcb = Math.max(0.01, Number((mean - 1.645 * se).toFixed(6)));
    return {
      bucketKey,
      alpha: Number(cur.alpha.toFixed(3)),
      beta: Number(cur.beta.toFixed(3)),
      samples: cur.samples,
      mean: Number(mean.toFixed(6)),
      lowerCredibleBound: lcb,
    };
  }

  public updateBeta(bucketKey: string, survived: boolean, weight = 1.0): BetaPosterior {
    const cur = this.getPosterior(bucketKey);
    const alpha = cur.alpha * this.decay + (survived ? weight : 0);
    const beta = cur.beta * this.decay + (survived ? 0 : weight);
    const samples = cur.samples + 1;
    this.betaPriors.set(bucketKey, { alpha, beta, samples });
    DATA_COLLECTOR.saveBetaPrior(bucketKey, alpha, beta, samples);
    return this.getPosterior(bucketKey);
  }

  private featurize(ctx: Record<string, number>): number[] {
    return [
      1.0,
      Math.max(0, Math.min(1, ((ctx.elapsedSec ?? 180) - 120) / 180)),
      Math.max(0, Math.min(3, ctx.volRatio ?? 1.0)),
      Math.max(0, Math.min(1, ctx.hurst ?? 0.5)),
      Math.max(-2, Math.min(2, ctx.velocityNorm ?? 0.0)),
      Math.max(0, Math.min(3, ctx.distRatio ?? 1.0)),
      Math.max(0, Math.min(1, ctx.fptProb ?? 0.85)),
      Math.max(0, Math.min(1, ctx.yieldNorm ?? 0.2)),
    ];
  }

  private ensureArm(armId: string): { A: number[][]; b: number[] } {
    let arm = this.linucbArms.get(armId);
    if (!arm) {
      const A = Array.from({ length: this.dim }, (_, r) =>
        Array.from({ length: this.dim }, (__, c) => (r === c ? 1.0 : 0.0))
      );
      const b = Array.from({ length: this.dim }, () => 0.0);
      arm = { A, b };
      this.linucbArms.set(armId, arm);
    }
    return arm;
  }

  private invertMatrix(mat: number[][]): number[][] {
    const n = mat.length;
    const aug = mat.map((row, i) => [
      ...row,
      ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)),
    ]);

    for (let i = 0; i < n; i++) {
      let maxRow = i;
      for (let k = i + 1; k < n; k++) {
        if (Math.abs(aug[k][i]) > Math.abs(aug[maxRow][i])) maxRow = k;
      }
      [aug[i], aug[maxRow]] = [aug[maxRow], aug[i]];
      const pivot = Math.abs(aug[i][i]) < 1e-12 ? 1e-12 : aug[i][i];
      for (let j = 0; j < 2 * n; j++) aug[i][j] /= pivot;
      for (let k = 0; k < n; k++) {
        if (k !== i) {
          const factor = aug[k][i];
          for (let j = 0; j < 2 * n; j++) aug[k][j] -= factor * aug[i][j];
        }
      }
    }
    return aug.map((row) => row.slice(n));
  }

  public scoreLinUCB(armId: string, ctx: Record<string, number>): number {
    const arm = this.ensureArm(armId);
    const x = this.featurize(ctx);
    const AInv = this.invertMatrix(arm.A);
    const theta = AInv.map((row) => row.reduce((sum, val, j) => sum + val * arm.b[j], 0));
    const mean = theta.reduce((sum, val, i) => sum + val * x[i], 0);
    const AInvX = AInv.map((row) => row.reduce((sum, val, j) => sum + val * x[j], 0));
    const quad = Math.max(0, x.reduce((sum, val, i) => sum + val * AInvX[i], 0));
    return Number((mean + 0.35 * Math.sqrt(quad)).toFixed(4));
  }

  public updateLinUCB(armId: string, ctx: Record<string, number>, reward: number): void {
    const arm = this.ensureArm(armId);
    const x = this.featurize(ctx);
    for (let i = 0; i < this.dim; i++) {
      arm.b[i] += reward * x[i];
      for (let j = 0; j < this.dim; j++) {
        arm.A[i][j] += x[i] * x[j];
      }
    }
  }

  public updateHedgeWeights(agentProbs: Record<number, number>, survived: boolean): void {
    const target = survived ? 1 : 0;
    const eta = 0.18;
    const minW = 0.015;
    const raw: number[] = [];
    for (let i = 1; i <= 20; i++) {
      const p = Math.max(0.01, Math.min(0.99, agentProbs[i] ?? 0.5));
      const brier = (p - target) ** 2;
      const prev = this.agentWeights.get(i) ?? 0.05;
      raw.push(Math.max(minW * 0.1, prev * Math.exp(-eta * brier)));
    }
    const sum = raw.reduce((a, b) => a + b, 0) || 1;
    const floored = raw.map((v) => Math.max(minW, v / sum));
    const normSum = floored.reduce((a, b) => a + b, 0);
    floored.forEach((v, idx) => {
      const agentId = idx + 1;
      const weight = Number((v / normSum).toFixed(5));
      this.agentWeights.set(agentId, weight);
      DATA_COLLECTOR.saveAgentWeight(agentId, `Agent ${agentId}`, weight, 1);
    });
  }

  public getAgentWeights(): Record<number, number> {
    const out: Record<number, number> = {};
    for (const [k, v] of this.agentWeights.entries()) out[k] = v;
    return out;
  }

  public evaluateVetoes(elapsedSec: number, volRatio: number): string[] {
    const triggers: string[] = [];
    for (const rule of this.vetoRules) {
      const volHit = rule.minVolRatio === undefined || volRatio >= rule.minVolRatio;
      const timeHit = rule.maxElapsedSec === undefined || elapsedSec <= rule.maxElapsedSec;
      if (volHit && timeHit) {
        triggers.push(`${rule.ruleId}: ${rule.description}`);
      }
    }
    return triggers;
  }

  public async runCounterfactualReplayAsync(windowId: number, symbol: string) {
    if (canLearnMarket(symbol)) await DATA_COLLECTOR.syncWindowFromPostgres(windowId, symbol);
    return this.runCounterfactualReplay(windowId, symbol);
  }

  public runCounterfactualReplay(windowId: number, symbol: string): {
    windowId: number;
    symbol: string;
    evaluated: number;
    wins: number;
    bestCell: string | null;
    lesson: string;
  } {
    if (!canLearnMarket(symbol)) {
      return { windowId, symbol, evaluated: 0, wins: 0, bestCell: null, lesson: 'Market excluded by learning settings.' };
    }
    const ticks = DATA_COLLECTOR.getTicksForWindow(windowId, symbol);
    const snapshots = DATA_COLLECTOR.getMatrixSnapshots(windowId, symbol);

    let evaluated = 0;
    let wins = 0;
    let bestCell: string | null = null;
    let bestEv = -Infinity;
    let bestSurvived: boolean | null = null;

    for (const snap of snapshots) {
      const entryElapsed = Number(snap.elapsed_sec);
      const durSec = Number(snap.duration_sec);
      const barrierStr = String(snap.barrier);
      const spot = Number(snap.spot);
      const barrierLevel =
        barrierStr.startsWith('+') || barrierStr.startsWith('-')
          ? spot + Number(barrierStr)
          : Number(barrierStr);
      const direction = String(snap.direction);
      const endElapsed = Math.min(300, entryElapsed + durSec);

      const futureTicks = ticks.filter((t) => t.elapsed_sec >= entryElapsed && t.elapsed_sec <= endElapsed);
      if (futureTicks.length === 0) continue;

      evaluated += 1;
      const touched =
        direction === 'UPPER'
          ? futureTicks.some((t) => t.quote >= barrierLevel)
          : futureTicks.some((t) => t.quote <= barrierLevel);
      const minDist =
        direction === 'UPPER'
          ? Math.min(...futureTicks.map((t) => barrierLevel - t.quote))
          : Math.min(...futureTicks.map((t) => t.quote - barrierLevel));

      const survived = !touched;
      if (survived) wins += 1;

      const ask = Number(snap.ask_price);
      const payout = Number(snap.payout);
      const realizedReturn = survived && ask > 0 ? (payout - ask) / ask : -1.0;

      const ctx = snap.context_json ? (JSON.parse(String(snap.context_json)) as Record<string, number>) : {};
      const bucket = this.buildBucketKey(symbol, entryElapsed, direction, ctx.volRatio ?? 1.0);
      this.updateBeta(bucket, survived, Number(snap.was_traded) ? 1.0 : 0.5);
      this.updateLinUCB(`${symbol}:${String(snap.duration_str)}:${direction}`, ctx, realizedReturn);

      if (realizedReturn > bestEv) {
        bestEv = realizedReturn;
        bestCell = `t=${Math.round(entryElapsed)}s ${String(snap.duration_str)} ${barrierStr} (MAE=${minDist.toFixed(3)})`;
        bestSurvived = survived;
      }
    }

    if (bestSurvived !== null) {
      // Reinforce uniform placeholder votes if no live council votes recorded for this window
      const dummy: Record<number, number> = {};
      for (let i = 1; i <= 20; i++) dummy[i] = bestSurvived ? 0.85 : 0.45;
      this.updateHedgeWeights(dummy, bestSurvived);
    }

    const lesson = `Window ${windowId} [${symbol}] Autopsy: Evaluated ${evaluated} Last-3m matrix cells (${wins} survived, ${
      evaluated - wins
    } touched). Top counterfactual cell: ${bestCell || 'None'} (Return=${
      evaluated > 0 ? `${(bestEv * 100).toFixed(2)}%` : '0.00%'
    }).`;

    this.recentLessons.unshift(lesson);
    this.recentLessons = this.recentLessons.slice(0, 20);

    DATA_COLLECTOR.recordPostMortem({
      windowId,
      symbol,
      bestCounterfactualCell: bestCell,
      bestCounterfactualEv: evaluated > 0 ? bestEv : 0,
      counterfactualEvaluated: evaluated,
      counterfactualWins: wins,
      lessonSummary: lesson,
    });

    return { windowId, symbol, evaluated, wins, bestCell, lesson };
  }

  public getStateSummary() {
    const counts = DATA_COLLECTOR.getCounts();
    return {
      storageMode: DATA_COLLECTOR.getStorageMode(),
      counts,
      betaPriors: Array.from(this.betaPriors.keys()).map((k) => this.getPosterior(k)),
      agentWeights: this.getAgentWeights(),
      vetoRules: this.vetoRules,
      recentLessons: this.recentLessons,
    };
  }
}

export const LEARNING_ENGINE = new SelfLearningEngine();
