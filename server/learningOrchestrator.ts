import { canLearnMarket } from './marketPolicy.ts';
import { LEARNING_ENGINE } from './selfLearningEngine.ts';
import { LEARNING_AGENT } from './learningAgent.ts';
import { MATRIX_LAB } from './matrixLab.ts';
import { PATTERN_LAB } from './patternLab.ts';
import { PAPER_BROKER, PAYOUT_MODEL } from './shadowBroker.ts';
import { RL_POLICY } from './rlPolicy.ts';
import { STRATEGY_DISCOVERY } from './strategyDiscovery.ts';
import { LESSON_STORE } from './lessonStore.ts';
import { TRADE_LEDGER, type TradeRow } from './tradeLedger.ts';
import { SYSTEM_SCOPE, isValidLoginid, runWithAccount, runWithStickyAccount, writeAccount } from './accountScope.ts';
import { ACCOUNT_MEMORY } from './accountMemory.ts';
import {
  anyContractEnabled,
  inferContractTypeFromTrade,
  isContractTypeEnabled,
  loadScopedContractToggles,
} from './contractTypes.ts';

/**
 * Way 9 — Continuous, bounded learning worker.
 *
 * Everything that learns runs here on timers and bounded slices, never inside
 * the signal→execution critical path. The orchestrator owns the single
 * per-closed-trade pipeline (learn strictly after every close) and the
 * window-close replay fan-out (matrix lab, patterns, RL, strategies, payout fit).
 */

export interface LearningWorkerStats {
  startedAt: number;
  cycles: number;
  tradesLearned: number;
  windowsReplayed: number;
  lastTradeAt: number | null;
  lastWindowAt: number | null;
  lastError: string | null;
}

class LearningOrchestrator {
  private started = false;
  private timers: NodeJS.Timeout[] = [];
  private stats: LearningWorkerStats = {
    startedAt: 0,
    cycles: 0,
    tradesLearned: 0,
    windowsReplayed: 0,
    lastTradeAt: null,
    lastWindowAt: null,
    lastError: null,
  };

  public async init(): Promise<void> {
    TRADE_LEDGER.init();
    MATRIX_LAB.init();
    PATTERN_LAB.init();
    RL_POLICY.init();
    STRATEGY_DISCOVERY.init();
    LESSON_STORE.init();
    LEARNING_AGENT.init();

    try {
      await TRADE_LEDGER.initPostgres();
      await MATRIX_LAB.initPostgres();
      await PATTERN_LAB.initPostgres();
      await RL_POLICY.initPostgres();
      await STRATEGY_DISCOVERY.initPostgres();
      await LESSON_STORE.initPostgres();
      await LEARNING_ENGINE.initPostgres();
    } catch (err) {
      console.error('[LearningOrchestrator] Postgres schema mirror failed:', err instanceof Error ? err.message : err);
    }

    MATRIX_LAB.setCloseHandler((trade) => this.onTradeClosed(trade));

    // Paper contracts ARE persisted per account: recover them after a restart,
    // settle the expired ones against the archived tick stream, and void only
    // the ones whose evidence is gone (never guess an outcome).
    try {
      const recovered = await MATRIX_LAB.recoverAfterRestart();
      const activeOpenIds = new Set(PAPER_BROKER.getOpenContracts().map((c) => c.id));
      const abandoned = TRADE_LEDGER.abandonStaleShadowTrades(activeOpenIds);
      if (recovered.recovered > 0 || abandoned > 0) {
        console.log(
          `[LearningOrchestrator] Restart recovery: ${recovered.recovered} paper contract(s) restored · ` +
            `${recovered.settled} settled from the archive · ${recovered.voided} unverifiable · ${abandoned} orphaned row(s) voided.`
        );
      }
    } catch (err) {
      this.stats.lastError = err instanceof Error ? err.message : String(err);
    }

    // Seed a first strategy population so evolution has material to work with.
    try {
      if (STRATEGY_DISCOVERY.getSummary().population === 0) {
        STRATEGY_DISCOVERY.evolve(1);
      }
    } catch (err) {
      this.stats.lastError = err instanceof Error ? err.message : String(err);
    }

    // Calibrate the paper payout surface from real archived quotes.
    try {
      PAYOUT_MODEL.fitFromArchive();
    } catch {
      // Non-fatal: fall back to default calibration
    }

    this.startTimers();
    this.stats.startedAt = Date.now();
  }

  private startTimers(): void {
    if (this.started) return;
    this.started = true;

    // 1) Learn strictly after every closed trade (live + shadow)
    this.every(5_000, () => this.processClosedTrades());

    // 2) Shadow swarm: continuously paper-test every implied config matrix while War Room is active (always settles open)
    this.every(3_500, () => MATRIX_LAB.runShadowCycle());

    // 3) Window-close replay fan-out (bounded slice per tick)
    this.every(10_000, () => MATRIX_LAB.processReplayQueue(2));

    // 4) Aggregate lessons + strategy evolution + payout recalibration
    this.every(120_000, () => {
      LESSON_STORE.buildRollingLessons();
      PAYOUT_MODEL.fitFromArchive();
    });
    this.every(300_000, () => STRATEGY_DISCOVERY.evolve(1));
  }

  private every(ms: number, fn: () => void): void {
    const timer = setInterval(() => {
      this.stats.cycles += 1;
      try {
        // Background learning runs in the sticky scope (the account that was
        // last signed in), or the shared system scope when unattended.
        runWithStickyAccount(fn);
      } catch (err) {
        this.stats.lastError = err instanceof Error ? err.message : String(err);
        console.error('[LearningWorker] cycle error:', this.stats.lastError);
      }
    }, ms);
    timer.unref();
    this.timers.push(timer);
  }

  public stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.started = false;
  }

  /**
   * Called by the war room (live) and the paper broker (shadow) for every closed
   * contract. Idempotent: a trade is learned once, then marked.
   */
  public onTradeClosed(trade: TradeRow): void {
    try {
      // Learn into the scope the trade belongs to, whatever scope the caller is in.
      this.learnStrictlyFor(trade);
    } catch (err) {
      this.stats.lastError = err instanceof Error ? err.message : String(err);
      console.error('[LearningOrchestrator] trade-close learning failed:', this.stats.lastError);
    }
  }

  /**
   * Drain unlearned closed trades for every scope that is live right now: the
   * sticky account and the shared system scope. Each scope learns from its own
   * trades into its own memory, so nothing is double counted and nothing is left
   * unlearned just because the account was signed out when the trade settled.
   */
  private processClosedTrades(): void {
    const scopes = new Set<string>([writeAccount(), SYSTEM_SCOPE]);
    for (const scope of scopes) {
      runWithAccount(scope, () => {
        for (const trade of TRADE_LEDGER.getUnlearnedClosed(400)) {
          this.learnStrictly(trade);
        }
      });
    }
  }

  private learnStrictlyFor(trade: TradeRow): void {
    const scope = isValidLoginid(trade.account) ? trade.account : SYSTEM_SCOPE;
    runWithAccount(scope, () => this.learnStrictly(trade));
  }

  private learnStrictly(trade: TradeRow): void {
    if (!trade || !canLearnMarket(trade.symbol) || trade.status !== 'closed') return;
    if (trade.outcome !== 'win' && trade.outcome !== 'loss') return;
    // Idempotent: a trade is learned exactly once, whichever path reports it.
    if (trade.learned_at !== null && trade.learned_at !== undefined) return;

    const ct = inferContractTypeFromTrade(trade);
    if (!isContractTypeEnabled(ct, loadScopedContractToggles())) return;

    const won = trade.outcome === 'win';
    let ctx: Record<string, unknown> = {};
    try {
      ctx = trade.context_json ? (JSON.parse(String(trade.context_json)) as Record<string, unknown>) : {};
    } catch {
      ctx = {};
    }

    const num = (v: unknown, fallback: number): number => {
      const n = Number(v);
      return Number.isFinite(n) ? n : fallback;
    };
    const direction = String(trade.direction ?? 'UPPER') === 'LOWER' ? 'LOWER' : 'UPPER';
    const stake = Math.max(0.01, num(trade.stake, 1));
    const profit = num(trade.profit, 0);
    const realizedReturn = profit / stake;
    const elapsed = num(ctx.entryElapsedSec ?? trade.entry_elapsed, 180);
    const volRatio = num(ctx.volRatio, 1);

    // 1) Hierarchical Beta prior on the exact market + contract-type bucket
    const baseBucket = LEARNING_ENGINE.buildBucketKey(trade.symbol, elapsed, direction, volRatio);
    const bucket = ct === 'NOTOUCH' ? baseBucket : `${ct}:${baseBucket}`;
    LEARNING_ENGINE.updateBeta(bucket, won, 1.0);

    // 2) LinUCB contextual arm for the exact contract + config family
    const durationSec = num(trade.duration_sec, 120);
    const linucbKey =
      ct === 'NOTOUCH'
        ? `${trade.symbol}:${durationSec}s:${direction}`
        : `${ct}:${trade.symbol}:${durationSec}s:${direction}`;
    LEARNING_ENGINE.updateLinUCB(
      linucbKey,
      {
        elapsedSec: elapsed,
        volRatio,
        hurst: num(ctx.hurst, 0.5),
        velocityNorm: num(ctx.tickVelocity, 0),
        fptProb: num(trade.fpt_prob, Number(trade.blended_prob ?? 0.85) || 0.85),
        yieldNorm: num(trade.yield_pct, 20) / 100,
      },
      realizedReturn
    );

    // 3) Hedge agent credibility — only when the real vote vector was recorded
    const votes = ctx.agentVotes as Record<string, number> | undefined;
    if (votes && typeof votes === 'object') {
      const probs: Record<number, number> = {};
      for (const [id, p] of Object.entries(votes)) {
        const n = Number(p);
        if (Number.isFinite(n)) probs[Number(id)] = Math.max(0.01, Math.min(0.99, n));
      }
      if (Object.keys(probs).length >= 10) {
        LEARNING_ENGINE.updateHedgeWeights(probs, won);
      }
    }

    // 4) Universal learning agent (online logistic + Hedge/Brier)
    LEARNING_AGENT.learnFromClosedTrade(trade);

    // 5) Structured lesson artifact (per-trade "why")
    LESSON_STORE.generateFromTrade(trade);

    TRADE_LEDGER.markLearned(trade.id);
    this.stats.tradesLearned += 1;
    this.stats.lastTradeAt = Date.now();
  }

  /** Fan-out at window close for the background labs. */
  public onWindowClosed(windowId: number, symbol: string): void {
    if (!canLearnMarket(symbol) || !anyContractEnabled(loadScopedContractToggles())) return;
    MATRIX_LAB.enqueueWindowClose(windowId, symbol);
    const deep = MATRIX_LAB.getDeepSymbols().includes(symbol);
    if (!deep) return;
    try {
      PATTERN_LAB.analyzeWindow(windowId, symbol);
      RL_POLICY.learnFromWindow(windowId, symbol);
      this.stats.windowsReplayed += 1;
      this.stats.lastWindowAt = Date.now();
    } catch (err) {
      this.stats.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  public getStats(): LearningWorkerStats {
    return { ...this.stats };
  }

  public getDiagnostics() {
    return {
      worker: this.getStats(),
      agent: LEARNING_AGENT.getDiagnostics(),
      ledger: TRADE_LEDGER.getStats(),
      lab: MATRIX_LAB.getSummary(),
      patterns: PATTERN_LAB.getSummary(),
      rl: RL_POLICY.getSummary(),
      strategies: STRATEGY_DISCOVERY.getSummary(),
      lessons: LESSON_STORE.getCounts(),
      researchAllowlist: LESSON_STORE.getAllowlist(),
      engine: LEARNING_ENGINE.getStateSummary(),
      memory: ACCOUNT_MEMORY.getDiagnostics(),
    };
  }
}

export const LEARNING_ORCHESTRATOR = new LearningOrchestrator();
