import { canLearnMarket } from './marketPolicy.ts';
import { DATA_COLLECTOR } from './dataCollector.ts';
import { SYSTEM_SCOPE, currentAccount, writeAccount } from './accountScope.ts';
import {
  accumulatorMetrics,
  anyContractEnabled,
  type ContractToggleConfig,
  isContractTypeEnabled,
  isDualBarrierContract,
  loadScopedContractToggles,
  normalizeContractToggles,
  normalizeContractType,
} from './contractTypes.ts';

/**
 * Hierarchical Bayes + LinUCB + Hedge credibility brain, scoped per account.
 *
 * All three learners are keyed by scope (`account:bucket`): an account reads
 * its own parameter first and falls back to the shared system parameter it
 * inherited, and every update is written to the account's own scope and
 * mirrored to the durable store. LinUCB arms (dense 8×8 matrices) used to live
 * only in memory — they are now persisted too, flushed on a short debounce so
 * the replay loop stays fast.
 */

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

const DEFAULT_POSTERIOR = { alpha: 9.0, beta: 1.5, samples: 0 };

export class SelfLearningEngine {
  private betaPriors = new Map<string, { alpha: number; beta: number; samples: number }>();
  private agentWeights = new Map<string, number>();
  private linucbArms = new Map<string, { A: number[][]; b: number[] }>();
  private linucbLoaded = new Set<string>();
  private dirtyArms = new Map<string, { account: string; armId: string }>();
  private linucbSchemaReady = false;
  private flushTimer: NodeJS.Timeout | null = null;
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
  private recentLessonsByAccount = new Map<string, string[]>();
  private readonly decay = 0.995;
  private readonly dim = 8;

  constructor() {
    for (let i = 1; i <= 20; i++) {
      this.agentWeights.set(`${SYSTEM_SCOPE}:${i}`, 1 / 20);
    }
    this.loadHydratedState();
  }

  public async init(): Promise<void> {
    await DATA_COLLECTOR.init();
    this.loadHydratedState();
  }

  /** (Re)load every parameter readable by the current scope from the local cache. */
  public reload(): void {
    // Forget every cached parameter, then re-read the (possibly restored) store —
    // the same state a fresh process would come up with.
    this.flushLinucb();
    this.linucbArms.clear();
    this.linucbLoaded.clear();
    this.betaPriors.clear();
    this.agentWeights.clear();
    for (let i = 1; i <= 20; i++) {
      this.agentWeights.set(`${SYSTEM_SCOPE}:${i}`, 1 / 20);
    }
    this.recentLessonsByAccount.clear();
    this.loadHydratedState();
  }

  /**
   * (Re)load the parameters of EVERY account into the cache — entries are keyed
   * by account, so one in-memory engine serves all signed-in accounts at once
   * and switching accounts never needs another hydrate.
   */
  private loadHydratedState(): void {
    try {
      for (const row of DATA_COLLECTOR.loadEveryBetaPrior()) {
        this.betaPriors.set(`${row.account}:${row.bucket_key}`, {
          alpha: Number(row.alpha),
          beta: Number(row.beta),
          samples: Number(row.samples),
        });
      }
      for (const w of DATA_COLLECTOR.loadEveryAgentWeight()) {
        this.agentWeights.set(`${w.account}:${w.agent_id}`, Number(w.weight));
      }
      for (const pm of DATA_COLLECTOR.getRecentPostMortemsForEveryAccount(10)) {
        const account = typeof pm.account === 'string' && pm.account ? pm.account : SYSTEM_SCOPE;
        if (typeof pm.lesson_summary !== 'string') continue;
        const list = this.recentLessonsByAccount.get(account) ?? [];
        list.push(pm.lesson_summary);
        this.recentLessonsByAccount.set(account, list.slice(0, 20));
      }
    } catch {
      // Fresh database
    }
  }

  /** Rolling lessons of the current scope: the account's own, then the shared ones. */
  private lessonsFor(account: string): string[] {
    const own = this.recentLessonsByAccount.get(account) ?? [];
    const inherited = account === SYSTEM_SCOPE ? [] : this.recentLessonsByAccount.get(SYSTEM_SCOPE) ?? [];
    return [...own, ...inherited].slice(0, 20);
  }

  public buildBucketKey(
    symbol: string,
    elapsedSec: number,
    direction: string,
    volRatio: number,
    durationSec = 120
  ): string {
    const subWin =
      elapsedSec < 60
        ? 'OPEN_5M'
        : elapsedSec < 120
          ? 'BUILD_5M'
          : elapsedSec < 180
            ? 'EARLY'
            : elapsedSec < 240
              ? 'MID'
              : 'ULTRA';
    const regime = volRatio < 0.85 ? 'COMPRESSED' : volRatio <= 1.25 ? 'NORMAL' : 'EXPANDING';
    const horizonSuffix =
      durationSec <= 300
        ? ''
        : durationSec <= 900
          ? ':W15M'
          : durationSec <= 1800
            ? ':W30M'
            : durationSec <= 3600
              ? ':W1H'
              : ':W4H';
    return `${symbol}:${subWin}:${direction}:${regime}${horizonSuffix}`;
  }

  /** Own posterior first, then the inherited system posterior, then the analytic prior. */
  private priorFor(bucketKey: string): { alpha: number; beta: number; samples: number } {
    const own = currentAccount();
    return (
      this.betaPriors.get(`${own}:${bucketKey}`) ??
      this.betaPriors.get(`${SYSTEM_SCOPE}:${bucketKey}`) ?? { ...DEFAULT_POSTERIOR }
    );
  }

  public getPosterior(bucketKey: string): BetaPosterior {
    const cur = this.priorFor(bucketKey);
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
    this.betaPriors.set(`${writeAccount()}:${bucketKey}`, { alpha, beta, samples });
    DATA_COLLECTOR.saveBetaPrior(bucketKey, alpha, beta, samples);
    return this.getPosterior(bucketKey);
  }

  private featurize(ctx: Record<string, number>): number[] {
    return [
      1.0,
      Math.max(0, Math.min(1, (ctx.elapsedSec ?? 180) / 300)),
      Math.max(0, Math.min(3, ctx.volRatio ?? 1.0)),
      Math.max(0, Math.min(1, ctx.hurst ?? 0.5)),
      Math.max(-2, Math.min(2, ctx.velocityNorm ?? 0.0)),
      Math.max(0, Math.min(3, ctx.distRatio ?? 1.0)),
      Math.max(0, Math.min(1, ctx.fptProb ?? 0.85)),
      Math.max(0, Math.min(1, ctx.yieldNorm ?? 0.2)),
    ];
  }

  private ensureLinucbSchema(): void {
    if (this.linucbSchemaReady) return;
    DATA_COLLECTOR.getDb().exec(`
      CREATE TABLE IF NOT EXISTS linucb_arms (
        account TEXT NOT NULL DEFAULT '__system__',
        arm_key TEXT NOT NULL,
        a_json TEXT NOT NULL,
        b_json TEXT NOT NULL,
        updated_at REAL NOT NULL,
        PRIMARY KEY (account, arm_key)
      );
    `);
    this.linucbSchemaReady = true;
    if (!this.flushTimer) {
      this.flushTimer = setInterval(() => this.flushLinucb(), 5000);
      this.flushTimer.unref();
    }
  }

  public async initPostgres(): Promise<void> {
    const pool = DATA_COLLECTOR.getPgPoolIfReady();
    if (!pool) return;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS linucb_arms (
        account TEXT NOT NULL DEFAULT '__system__',
        arm_key TEXT NOT NULL,
        a_json TEXT NOT NULL,
        b_json TEXT NOT NULL,
        updated_at DOUBLE PRECISION NOT NULL,
        PRIMARY KEY (account, arm_key)
      );
    `);
  }

  /** Lazy-load an arm: the account's own matrices, else inherited from the system scope. */
  private ensureArm(armId: string): { A: number[][]; b: number[] } {
    const account = currentAccount();
    const key = `${account}:${armId}`;
    let arm = this.linucbArms.get(key);
    if (arm) return arm;
    arm = this.linucbLoaded.has(key)
      ? undefined
      : this.loadArmFromDb(account, armId) ?? this.loadArmFromDb(SYSTEM_SCOPE, armId) ?? undefined;
    this.linucbLoaded.add(key);
    if (!arm) {
      const A = Array.from({ length: this.dim }, (_, r) =>
        Array.from({ length: this.dim }, (__, c) => (r === c ? 1.0 : 0.0))
      );
      const b = Array.from({ length: this.dim }, () => 0.0);
      arm = { A, b };
    }
    this.linucbArms.set(key, arm);
    return arm;
  }

  private loadArmFromDb(account: string, armId: string): { A: number[][]; b: number[] } | null {
    try {
      this.ensureLinucbSchema();
      const row = DATA_COLLECTOR.getDb()
        .prepare('SELECT a_json, b_json FROM linucb_arms WHERE account = ? AND arm_key = ?')
        .get(account, armId) as { a_json: string; b_json: string } | undefined;
      if (!row) return null;
      const A = JSON.parse(String(row.a_json)) as number[][];
      const b = JSON.parse(String(row.b_json)) as number[];
      if (!Array.isArray(A) || A.length !== this.dim || !Array.isArray(b) || b.length !== this.dim) return null;
      return { A, b };
    } catch {
      return null;
    }
  }

  /** Write every arm touched since the last flush into its own scope (debounced). */
  public flushLinucb(): number {
    if (this.dirtyArms.size === 0) return 0;
    this.ensureLinucbSchema();
    const now = Date.now() / 1000;
    const stmt = DATA_COLLECTOR.getDb().prepare(
      `INSERT INTO linucb_arms (account, arm_key, a_json, b_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(account, arm_key) DO UPDATE SET
         a_json = excluded.a_json, b_json = excluded.b_json, updated_at = excluded.updated_at`
    );
    const pending = Array.from(this.dirtyArms.values());
    this.dirtyArms.clear();
    let written = 0;
    DATA_COLLECTOR.getDb().exec('BEGIN');
    try {
      for (const { account, armId } of pending) {
        const arm = this.linucbArms.get(`${account}:${armId}`);
        if (!arm) continue;
        const aJson = JSON.stringify(arm.A);
        const bJson = JSON.stringify(arm.b);
        stmt.run(account, armId, aJson, bJson, now);
        DATA_COLLECTOR.mirrorWrite(
          `INSERT INTO linucb_arms (account, arm_key, a_json, b_json, updated_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (account, arm_key) DO UPDATE SET
             a_json = EXCLUDED.a_json, b_json = EXCLUDED.b_json, updated_at = EXCLUDED.updated_at`,
          [account, armId, aJson, bJson, now]
        );
        written += 1;
      }
      DATA_COLLECTOR.getDb().exec('COMMIT');
    } catch (err) {
      try {
        DATA_COLLECTOR.getDb().exec('ROLLBACK');
      } catch {
        // ignore
      }
      console.error('[LearningEngine] LinUCB flush failed:', err instanceof Error ? err.message : err);
    }
    return written;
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
    const account = currentAccount();
    const arm = this.ensureArm(armId);
    const x = this.featurize(ctx);
    for (let i = 0; i < this.dim; i++) {
      arm.b[i] += reward * x[i];
      for (let j = 0; j < this.dim; j++) {
        arm.A[i][j] += x[i] * x[j];
      }
    }
    this.dirtyArms.set(`${account}:${armId}`, { account, armId });
  }

  public updateHedgeWeights(agentProbs: Record<number, number>, survived: boolean): void {
    const target = survived ? 1 : 0;
    const eta = 0.18;
    const minW = 0.015;
    const account = writeAccount();
    const raw: number[] = [];
    for (let i = 1; i <= 20; i++) {
      const p = Math.max(0.01, Math.min(0.99, agentProbs[i] ?? 0.5));
      const brier = (p - target) ** 2;
      const prev = this.agentWeights.get(`${account}:${i}`) ?? this.agentWeights.get(`${SYSTEM_SCOPE}:${i}`) ?? 0.05;
      raw.push(Math.max(minW * 0.1, prev * Math.exp(-eta * brier)));
    }
    const sum = raw.reduce((a, b) => a + b, 0) || 1;
    const floored = raw.map((v) => Math.max(minW, v / sum));
    const normSum = floored.reduce((a, b) => a + b, 0);
    floored.forEach((v, idx) => {
      const agentId = idx + 1;
      const weight = Number((v / normSum).toFixed(5));
      this.agentWeights.set(`${account}:${agentId}`, weight);
      DATA_COLLECTOR.saveAgentWeight(agentId, `Agent ${agentId}`, weight, 1);
    });
  }

  /** Credibility weights for the current scope: own value, else inherited system value. */
  public getAgentWeights(): Record<number, number> {
    const own = currentAccount();
    const out: Record<number, number> = {};
    for (let i = 1; i <= 20; i++) {
      out[i] = this.agentWeights.get(`${own}:${i}`) ?? this.agentWeights.get(`${SYSTEM_SCOPE}:${i}`) ?? 1 / 20;
    }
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

  public async runCounterfactualReplayAsync(
    windowId: number,
    symbol: string,
    contractTogglesOverride?: Partial<ContractToggleConfig>
  ) {
    if (canLearnMarket(symbol)) await DATA_COLLECTOR.syncWindowFromPostgres(windowId, symbol);
    return this.runCounterfactualReplay(windowId, symbol, contractTogglesOverride);
  }

  public runCounterfactualReplay(
    windowId: number,
    symbol: string,
    contractTogglesOverride?: Partial<ContractToggleConfig>
  ): {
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
    const cToggles = contractTogglesOverride
      ? normalizeContractToggles(contractTogglesOverride)
      : loadScopedContractToggles();
    if (!anyContractEnabled(cToggles)) {
      return {
        windowId,
        symbol,
        evaluated: 0,
        wins: 0,
        bestCell: null,
        lesson: 'All contract types disabled by War Room contract toggles.',
      };
    }

    const ticks = DATA_COLLECTOR.getTicksForWindow(windowId, symbol);
    const snapshots = DATA_COLLECTOR.getMatrixSnapshots(windowId, symbol);

    let evaluated = 0;
    let wins = 0;
    let bestCell: string | null = null;
    let bestEv = -Infinity;
    let bestSurvived: boolean | null = null;

    for (const snap of snapshots) {
      let rawCtx: Record<string, unknown> = {};
      if (snap.context_json) {
        try {
          rawCtx = JSON.parse(String(snap.context_json)) as Record<string, unknown>;
        } catch {
          rawCtx = {};
        }
      }
      const ct = normalizeContractType(rawCtx.contractType ?? 'NOTOUCH');
      if (!isContractTypeEnabled(ct, cToggles)) {
        continue;
      }

      const numCtx: Record<string, number> = {};
      for (const [k, v] of Object.entries(rawCtx)) {
        const n = Number(v);
        if (Number.isFinite(n)) numCtx[k] = n;
      }

      const entryElapsed = Number(snap.elapsed_sec);
      const durSec = Number(snap.duration_sec);
      const barrierStr = String(snap.barrier);
      const spot = Number(snap.spot);
      const barrierLevel =
        barrierStr.startsWith('+') || barrierStr.startsWith('-')
          ? spot + Number(barrierStr)
          : Number(barrierStr);
      const direction = String(snap.direction || 'UPPER');
      const endElapsed = Math.min(300, entryElapsed + durSec);

      const futureTicks = ticks
        .filter((t) => t.elapsed_sec >= entryElapsed && t.elapsed_sec <= endElapsed)
        .sort((a, b) => a.elapsed_sec - b.elapsed_sec);
      if (futureTicks.length === 0) continue;

      evaluated += 1;

      let survived = false;
      let minDist = 0;

      if (ct === 'ACCU') {
        const g = Math.max(0.01, Math.min(0.05, Number(rawCtx.growthRate ?? barrierStr) || 0.02));
        const koBand =
          Number.isFinite(barrierLevel) && barrierLevel > 0 && barrierLevel < spot * 0.25
            ? barrierLevel
            : accumulatorMetrics({
                symbol,
                spot,
                growthRate: g,
                targetTicks: 8,
                sigmaPerSqrtSec: Math.max(1e-5, spot * 0.0002),
                hurstExponent: Number(numCtx.hurst ?? 0.5),
              }).knockOutBandPrice;
        survived = true;
        minDist = koBand;
        for (let i = 1; i < futureTicks.length; i++) {
          const step = Math.abs(futureTicks[i].quote - futureTicks[i - 1].quote);
          minDist = Math.min(minDist, koBand - step);
          if (step > koBand) {
            survived = false;
            break;
          }
        }
      } else if (isDualBarrierContract(ct)) {
        const b2Raw = typeof rawCtx.barrier2 === 'string' ? rawCtx.barrier2 : undefined;
        const b2Parsed = b2Raw
          ? b2Raw.startsWith('+') || b2Raw.startsWith('-')
            ? spot + Number(b2Raw)
            : Number(b2Raw)
          : spot - Math.abs(barrierLevel - spot);
        const hi = Math.max(barrierLevel, b2Parsed);
        const lo = Math.min(barrierLevel, b2Parsed);
        const finalQ = futureTicks[futureTicks.length - 1].quote;
        const touchedEither = futureTicks.some((t) => t.quote >= hi || t.quote <= lo);
        minDist = Math.min(...futureTicks.map((t) => Math.min(hi - t.quote, t.quote - lo)));
        if (ct === 'RANGE') survived = !touchedEither;
        else if (ct === 'UPORDOWN') survived = touchedEither;
        else if (ct === 'EXPIRYRANGE') survived = finalQ > lo && finalQ < hi;
        else survived = finalQ >= hi || finalQ <= lo;
      } else if (ct === 'CALLE' || ct === 'PUTE') {
        const finalQ = futureTicks[futureTicks.length - 1].quote;
        survived = ct === 'CALLE' ? finalQ > barrierLevel : finalQ < barrierLevel;
        minDist = ct === 'CALLE' ? finalQ - barrierLevel : barrierLevel - finalQ;
      } else {
        const touched =
          direction === 'UPPER'
            ? futureTicks.some((t) => t.quote >= barrierLevel)
            : futureTicks.some((t) => t.quote <= barrierLevel);
        minDist =
          direction === 'UPPER'
            ? Math.min(...futureTicks.map((t) => barrierLevel - t.quote))
            : Math.min(...futureTicks.map((t) => t.quote - barrierLevel));
        survived = ct === 'ONETOUCH' ? touched : !touched;
      }

      if (survived) wins += 1;

      const ask = Number(snap.ask_price);
      const payout = Number(snap.payout);
      const realizedReturn = survived && ask > 0 ? (payout - ask) / ask : -1.0;

      const baseBucket = this.buildBucketKey(symbol, entryElapsed, direction, numCtx.volRatio ?? 1.0);
      const bucket = ct === 'NOTOUCH' ? baseBucket : `${ct}:${baseBucket}`;
      this.updateBeta(bucket, survived, Number(snap.was_traded) ? 1.0 : 0.5);
      const linucbKey =
        ct === 'NOTOUCH'
          ? `${symbol}:${String(snap.duration_str)}:${direction}`
          : `${ct}:${symbol}:${String(snap.duration_str)}:${direction}`;
      this.updateLinUCB(linucbKey, numCtx, realizedReturn);

      if (realizedReturn > bestEv) {
        bestEv = realizedReturn;
        bestCell = `${ct} t=${Math.round(entryElapsed)}s ${String(snap.duration_str)} ${barrierStr} (MAE=${minDist.toFixed(3)})`;
        bestSurvived = survived;
      }
    }

    if (bestSurvived !== null) {
      // Reinforce uniform placeholder votes if no live council votes recorded for this window
      const dummy: Record<number, number> = {};
      for (let i = 1; i <= 20; i++) dummy[i] = bestSurvived ? 0.85 : 0.45;
      this.updateHedgeWeights(dummy, bestSurvived);
    }

    const lesson = `Window ${windowId} [${symbol}] Autopsy: Evaluated ${evaluated} active matrix cells (${wins} won, ${
      evaluated - wins
    } lost). Top counterfactual cell: ${bestCell || 'None'} (Return=${
      evaluated > 0 ? `${(bestEv * 100).toFixed(2)}%` : '0.00%'
    }).`;

    const lessonAccount = currentAccount();
    this.recentLessonsByAccount.set(lessonAccount, [lesson, ...(this.recentLessonsByAccount.get(lessonAccount) ?? [])].slice(0, 20));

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
    const own = currentAccount();
    const buckets = new Set<string>();
    for (const key of this.betaPriors.keys()) {
      const idx = key.indexOf(':');
      const account = key.slice(0, idx);
      if (account === own || account === SYSTEM_SCOPE) buckets.add(key.slice(idx + 1));
    }
    return {
      account: own,
      storageMode: DATA_COLLECTOR.getStorageMode(),
      counts,
      betaPriors: Array.from(buckets).map((k) => this.getPosterior(k)),
      agentWeights: this.getAgentWeights(),
      vetoRules: this.vetoRules,
      recentLessons: this.lessonsFor(own),
    };
  }
}

export const LEARNING_ENGINE = new SelfLearningEngine();
