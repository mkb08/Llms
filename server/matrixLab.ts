import { canLearnMarket, getMarketPolicy } from './marketPolicy.ts';
import { DATA_COLLECTOR } from './dataCollector.ts';
import { LEARNING_ENGINE } from './selfLearningEngine.ts';
import { PAPER_BROKER, PAYOUT_MODEL, ShadowContract } from './shadowBroker.ts';
import { RECON_TRACKER, getChronometerState } from './windowMatrix.ts';
import { STRICT_SETTINGS_KEY, parseMaxOpenPositions } from './positionLimits.ts';
import { TRADE_LEDGER, TradeRow } from './tradeLedger.ts';

/**
 * Way 2 — Global matrix bandit lab.
 *
 * Every strategy configuration is an explicit arm:
 *   symbol × entry-second bucket × barrier band × duration × direction
 *
 * At every window close the lab replays the archived tick stream through ALL
 * arms (deep markets: dense grid, light markets: reduced grid), producing
 * thousands of counterfactual labels per hour without touching real money.
 *
 * In parallel, a live paper-trading swarm executes the best arms through the
 * paper broker (Way 3) so "learning" and "trading behind the scenes" are the
 * same loop. Brains flag survives via counterfactual beta (0.35 weight) and
 * paper outcomes (1.0 weight).
 */

export interface ArmStats {
  armKey: string;
  symbol: string;
  entryBucket: number;
  barrierPct: number;
  durationSec: number;
  direction: 'UPPER' | 'LOWER';
  cfTrials: number;
  cfWins: number;
  ptTrials: number;
  ptWins: number;
  pnl: number;
  meanWinRate: number;
  lcb: number;
  ucb: number;
}

interface ArmConfig {
  symbol: string;
  entryBucket: number;
  barrierPct: number;
  durationSec: number;
  direction: 'UPPER' | 'LOWER';
}

const DEEP_SYMBOLS = ['R_100', '1HZ100V', 'R_75', '1HZ75V', 'R_50', '1HZ50V'];
const ENTRY_BUCKETS_DEEP = [120, 130, 140, 150, 160, 170, 180, 190, 200, 210, 220, 230, 240, 250, 260, 270, 280, 290];
const ENTRY_BUCKETS_LIGHT = [120, 150, 180, 210, 240, 270];
const BARRIER_PCTS_DEEP = [0.0008, 0.0015, 0.0025, 0.004, 0.006, 0.009];
const BARRIER_PCTS_LIGHT = [0.0015, 0.0025, 0.004];
const DURATIONS_DEEP = [60, 120, 180, 240];
const DURATIONS_LIGHT = [120, 240];
const CF_WEIGHT = 0.35;
const PT_WEIGHT = 1.0;
const MAX_SHADOW_OPEN = 40;
const MAX_SHADOW_PER_SYMBOL = 6;

export function armKeyOf(cfg: ArmConfig): string {
  return `${cfg.symbol}|${cfg.entryBucket}|${cfg.barrierPct}|${cfg.durationSec}|${cfg.direction}`;
}

export class MatrixLab {
  private initialized = false;
  private closeHandler: ((trade: TradeRow) => void) | null = null;
  private lastCycleAt = 0;
  private lastReplay: { windowId: number; symbol: string; arms: number; survived: number; at: number } | null = null;
  private replayQueue: { windowId: number; symbol: string }[] = [];

  public init(): void {
    if (this.initialized) return;
    const db = DATA_COLLECTOR.getDb();
    db.exec(`
      CREATE TABLE IF NOT EXISTS shadow_arms (
        arm_key TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        config_json TEXT NOT NULL,
        cf_trials INTEGER NOT NULL DEFAULT 0,
        cf_wins INTEGER NOT NULL DEFAULT 0,
        pt_trials INTEGER NOT NULL DEFAULT 0,
        pt_wins INTEGER NOT NULL DEFAULT 0,
        pnl REAL NOT NULL DEFAULT 0,
        beta_alpha REAL NOT NULL DEFAULT 1,
        beta_beta REAL NOT NULL DEFAULT 1,
        updated_at REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_shadow_arms_symbol ON shadow_arms (symbol, updated_at);
    `);
    this.initialized = true;
  }

  public async initPostgres(): Promise<void> {
    const pool = DATA_COLLECTOR.getPgPoolIfReady();
    if (!pool) return;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS shadow_arms (
        arm_key TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        config_json TEXT NOT NULL,
        cf_trials INTEGER NOT NULL DEFAULT 0,
        cf_wins INTEGER NOT NULL DEFAULT 0,
        pt_trials INTEGER NOT NULL DEFAULT 0,
        pt_wins INTEGER NOT NULL DEFAULT 0,
        pnl DOUBLE PRECISION NOT NULL DEFAULT 0,
        beta_alpha DOUBLE PRECISION NOT NULL DEFAULT 1,
        beta_beta DOUBLE PRECISION NOT NULL DEFAULT 1,
        updated_at DOUBLE PRECISION NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_shadow_arms_symbol ON shadow_arms (symbol, updated_at);
    `);
  }

  public setCloseHandler(fn: (trade: TradeRow) => void): void {
    this.closeHandler = fn;
  }

  public getDeepSymbols(): string[] {
    return [...DEEP_SYMBOLS];
  }

  public enqueueWindowClose(windowId: number, symbol: string): void {
    if (!this.replayQueue.some((q) => q.windowId === windowId && q.symbol === symbol)) {
      this.replayQueue.push({ windowId, symbol });
    }
    if (this.replayQueue.length > 80) {
      this.replayQueue = this.replayQueue.slice(-80);
    }
  }

  public getQueueDepth(): number {
    return this.replayQueue.length;
  }

  public getLastReplay() {
    return this.lastReplay;
  }

  /** Drain a bounded slice of the replay queue (called from the learning worker). */
  public processReplayQueue(budget = 3): number {
    this.init();
    let processed = 0;
    while (processed < budget && this.replayQueue.length > 0) {
      const next = this.replayQueue.shift();
      if (!next) break;
      const deep = DEEP_SYMBOLS.includes(next.symbol);
      this.evaluateWindow(next.windowId, next.symbol, deep);
      processed += 1;
    }
    return processed;
  }

  /** Dense counterfactual replay of every arm over one closed window. */
  public evaluateWindow(windowId: number, symbol: string, deep: boolean): number {
    if (!canLearnMarket(symbol)) return 0;
    this.init();
    const rows = DATA_COLLECTOR.getTicksForWindow(windowId, symbol);
    if (rows.length < 8) return 0;

    const bySecond = new Float64Array(301).fill(Number.NaN);
    for (const row of rows) {
      const sec = Math.max(0, Math.min(300, Math.floor(Number(row.elapsed_sec))));
      const quote = Number(row.quote);
      if (Number.isFinite(quote) && quote > 0) bySecond[sec] = quote;
    }
    let last = Number.NaN;
    for (let s = 0; s <= 300; s++) {
      if (Number.isNaN(bySecond[s]) && !Number.isNaN(last)) bySecond[s] = last;
      else if (!Number.isNaN(bySecond[s])) last = bySecond[s];
    }
    if (Number.isNaN(bySecond[0])) return 0;

    const summary = DATA_COLLECTOR.getWindowSummary(windowId, symbol);
    const sigma = Math.max(0.01, Number(summary?.last3m_sigma ?? 0) || this.estimateSigma(bySecond));
    const volRatio = Math.max(0.2, Math.min(3, Number(summary?.vol_ratio ?? 1) || 1));

    const entryBuckets = deep ? ENTRY_BUCKETS_DEEP : ENTRY_BUCKETS_LIGHT;
    const barrierPcts = deep ? BARRIER_PCTS_DEEP : BARRIER_PCTS_LIGHT;
    const durations = deep ? DURATIONS_DEEP : DURATIONS_LIGHT;

    const updates = new Map<string, { cfg: ArmConfig; trials: number; wins: number; pnl: number }>();
    let totalArms = 0;
    let survivedCount = 0;

    for (const entry of entryBuckets) {
      const spot = bySecond[entry];
      if (!Number.isFinite(spot) || spot <= 0) continue;
      for (const pct of barrierPcts) {
        for (const direction of ['UPPER', 'LOWER'] as const) {
          const level = direction === 'UPPER' ? spot * (1 + pct) : spot * (1 - pct);
          for (const duration of durations) {
            const horizon = Math.min(duration, 300 - entry);
            if (horizon < 20) continue;
            let survived = true;
            for (let s = entry; s <= entry + horizon; s++) {
              const q = bySecond[s];
              if (Number.isNaN(q)) continue;
              if (direction === 'UPPER' ? q >= level : q <= level) {
                survived = false;
                break;
              }
            }
            const cfg: ArmConfig = {
              symbol,
              entryBucket: entry,
              barrierPct: pct,
              durationSec: duration,
              direction,
            };
            const key = armKeyOf(cfg);
            const yieldPct = PAYOUT_MODEL.predictYield({ distance: spot * pct, sigmaPerSqrtSec: sigma, durationSec: duration });
            const realized = survived ? yieldPct : -1;
            const existing = updates.get(key) ?? { cfg, trials: 0, wins: 0, pnl: 0 };
            existing.trials += 1;
            existing.wins += survived ? 1 : 0;
            existing.pnl += realized;
            updates.set(key, existing);
            totalArms += 1;
            if (survived) survivedCount += 1;
          }
        }
      }
    }

    this.persistUpdates(updates);
    this.lastReplay = { windowId, symbol, arms: totalArms, survived: survivedCount, at: Date.now() };

    // Feed the hierarchical bucket learner (per direction/regime) with the window outcome
    const winRate = totalArms > 0 ? survivedCount / totalArms : 0.5;
    const bucket = LEARNING_ENGINE.buildBucketKey(symbol, 180, 'UPPER', volRatio);
    LEARNING_ENGINE.updateBeta(bucket, winRate >= 0.5, 0.15);

    return totalArms;
  }

  private estimateSigma(bySecond: Float64Array): number {
    let sum = 0;
    let n = 0;
    for (let s = 1; s <= 300; s++) {
      const a = bySecond[s - 1];
      const b = bySecond[s];
      if (Number.isNaN(a) || Number.isNaN(b)) continue;
      const dq = b - a;
      sum += dq * dq;
      n += 1;
    }
    return n > 0 ? Math.sqrt(sum / n) : 0.05;
  }

  private persistUpdates(
    updates: Map<string, { cfg: ArmConfig; trials: number; wins: number; pnl: number }>
  ): void {
    if (updates.size === 0) return;
    const db = DATA_COLLECTOR.getDb();
    const stmt = db.prepare(`
      INSERT INTO shadow_arms (
        arm_key, symbol, config_json, cf_trials, cf_wins, pt_trials, pt_wins, pnl,
        beta_alpha, beta_beta, updated_at
      ) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)
      ON CONFLICT(arm_key) DO UPDATE SET
        cf_trials = shadow_arms.cf_trials + excluded.cf_trials,
        cf_wins = shadow_arms.cf_wins + excluded.cf_wins,
        pnl = shadow_arms.pnl + excluded.pnl,
        beta_alpha = shadow_arms.beta_alpha * 0.995 + ?,
        beta_beta = shadow_arms.beta_beta * 0.995 + ?,
        updated_at = excluded.updated_at
    `);
    const now = Date.now() / 1000;
    const pgRows: unknown[][] = [];
    db.exec('BEGIN');
    try {
      for (const [key, u] of updates) {
        const alphaInc = u.wins * CF_WEIGHT;
        const betaInc = (u.trials - u.wins) * CF_WEIGHT;
        stmt.run(
          key,
          u.cfg.symbol,
          JSON.stringify(u.cfg),
          u.trials,
          u.wins,
          u.pnl,
          1 + alphaInc,
          1 + betaInc,
          now,
          alphaInc,
          betaInc
        );
        pgRows.push([
          key,
          u.cfg.symbol,
          JSON.stringify(u.cfg),
          u.trials,
          u.wins,
          u.pnl,
          alphaInc,
          betaInc,
          now,
        ]);
      }
      db.exec('COMMIT');
    } catch {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
    }

    const pool = DATA_COLLECTOR.getPgPoolIfReady();
    if (pool && pgRows.length > 0) {
      // Batched mirror: one statement per 120 arms instead of one per arm
      const batchSize = 120;
      void (async () => {
        for (let start = 0; start < pgRows.length; start += batchSize) {
          const batch = pgRows.slice(start, start + batchSize);
          const values: unknown[] = [];
          const placeholders: string[] = [];
          batch.forEach((row, rowIdx) => {
            const base = rowIdx * 9;
            placeholders.push(
              `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9})`
            );
            values.push(...row);
          });
          await pool
            .query(
              `INSERT INTO shadow_arms (
                 arm_key, symbol, config_json, cf_trials, cf_wins, pnl, beta_alpha, beta_beta, updated_at
               ) VALUES ${placeholders.join(', ')}
               ON CONFLICT (arm_key) DO UPDATE SET
                 cf_trials = shadow_arms.cf_trials + EXCLUDED.cf_trials,
                 cf_wins = shadow_arms.cf_wins + EXCLUDED.cf_wins,
                 pnl = shadow_arms.pnl + EXCLUDED.pnl,
                 beta_alpha = shadow_arms.beta_alpha * 0.995 + (EXCLUDED.beta_alpha - 1),
                 beta_beta = shadow_arms.beta_beta * 0.995 + (EXCLUDED.beta_beta - 1),
                 updated_at = EXCLUDED.updated_at`,
              values
            )
            .catch(() => undefined);
        }
      })();
    }
  }

  public getArmStats(symbol: string, limit = 20): ArmStats[] {
    this.init();
    const rows = DATA_COLLECTOR.getDb()
      .prepare(
        `SELECT * FROM shadow_arms WHERE symbol = ? ORDER BY (cf_trials + pt_trials) DESC LIMIT ?`
      )
      .all(symbol, limit) as Record<string, unknown>[];
    return rows.map((r) => this.toStats(r));
  }

  private toStats(row: Record<string, unknown>): ArmStats {
    const cfg = JSON.parse(String(row.config_json)) as ArmConfig;
    const wins = Number(row.cf_wins) + Number(row.pt_wins);
    const trials = Number(row.cf_trials) + Number(row.pt_trials);
    const mean = (Number(row.beta_alpha) / Math.max(1e-9, Number(row.beta_alpha) + Number(row.beta_beta)));
    const n = Number(row.beta_alpha) + Number(row.beta_beta);
    const se = Math.sqrt(Math.max(1e-9, (mean * (1 - mean)) / Math.max(1, n + 1)));
    return {
      armKey: String(row.arm_key),
      symbol: String(row.symbol),
      entryBucket: cfg.entryBucket,
      barrierPct: cfg.barrierPct,
      durationSec: cfg.durationSec,
      direction: cfg.direction,
      cfTrials: Number(row.cf_trials),
      cfWins: Number(row.cf_wins),
      ptTrials: Number(row.pt_trials),
      ptWins: Number(row.pt_wins),
      pnl: Number(row.pnl),
      meanWinRate: Number(mean.toFixed(4)),
      lcb: Number(Math.max(0.01, mean - 1.645 * se).toFixed(4)),
      ucb: Number(Math.min(0.999, mean + 1.645 * se).toFixed(4)),
    };
  }

  /** Bandit selection: highest UCB among arms whose entry bucket is current. */
  public selectArms(symbol: string, entryBucket: number, limit: number): ArmStats[] {
    this.init();
    const rows = DATA_COLLECTOR.getDb()
      .prepare('SELECT * FROM shadow_arms WHERE symbol = ? AND config_json LIKE ?')
      .all(symbol, `%"entryBucket":${entryBucket}%`) as Record<string, unknown>[];
    const scored = rows
      .map((r) => this.toStats(r))
      .filter((a) => a.ptTrials + a.cfTrials > 0)
      .map((a) => ({ ...a, score: a.ucb + Math.min(0.1, a.pnl / Math.max(1, a.ptTrials + a.cfTrials)) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    return scored;
  }

  /**
   * Live paper swarm: opens best-arm shadow contracts while the execution gate
   * is open, at the user's saved stake only (every other dimension is free).
   */
  public runShadowCycle(): { opened: number; settled: number } {
    this.init();
    const chrono = getChronometerState();
    if (!chrono.executionGateOpen) {
      return { opened: 0, settled: this.settleShadowContracts() };
    }
    const settings = DATA_COLLECTOR.loadSystemSetting<{ stake?: unknown; maxOpenPositions?: unknown }>(
      STRICT_SETTINGS_KEY
    );
    const stake = Math.max(0.35, Number(settings?.stake ?? 10));
    const savedMax = parseMaxOpenPositions(settings?.maxOpenPositions) ?? 1;
    const perSymbolCap = Math.max(1, Math.min(MAX_SHADOW_PER_SYMBOL, savedMax + 2));

    const bucket = Math.floor(chrono.elapsedSec / 10) * 10;
    let opened = 0;
    const policy = getMarketPolicy();
    for (const symbol of policy.learnAllMarkets ? [...new Set([...DEEP_SYMBOLS, ...policy.autoTradeMarkets])] : policy.autoTradeMarkets) {
      if (PAPER_BROKER.getOpenContracts().length >= MAX_SHADOW_OPEN) break;
      const recon = RECON_TRACKER.summarize(symbol, chrono.windowId);
      if (recon.tickCount < 6 || recon.currentPrice <= 0) continue;
      const openForSymbol = PAPER_BROKER.getOpenContracts().filter((c) => c.symbol === symbol).length;
      if (openForSymbol >= perSymbolCap) continue;

      const candidates = this.selectArms(symbol, bucket, perSymbolCap - openForSymbol);
      for (const arm of candidates) {
        if (PAPER_BROKER.getOpenContracts().length >= MAX_SHADOW_OPEN) break;
        const alreadyOpen = PAPER_BROKER.getOpenContracts().some(
          (c) => c.armKey === arm.armKey && c.windowId === chrono.windowId
        );
        if (alreadyOpen) continue;
        const spot = recon.currentPrice;
        const distance = spot * arm.barrierPct;
        const level = arm.direction === 'UPPER' ? spot + distance : spot - distance;
        const yieldPct = PAYOUT_MODEL.predictYield({
          distance,
          sigmaPerSqrtSec: Math.max(recon.last3mSigmaPerSqrtS, recon.reconSigmaPerSqrtS * 0.75, 0.01),
          durationSec: arm.durationSec,
        });
        if (yieldPct <= 0.05) continue;
        const contract = PAPER_BROKER.open({
          symbol,
          direction: arm.direction,
          barrierLevel: level,
          barrierLabel: `${arm.direction === 'UPPER' ? '+' : '-'}${(arm.barrierPct * 100).toFixed(2)}%`,
          barrierPct: arm.barrierPct,
          stake,
          yieldPct,
          durationSec: arm.durationSec,
          windowId: chrono.windowId,
          entryElapsedSec: chrono.elapsedSec,
          armKey: arm.armKey,
          nowSec: chrono.nowTs,
        });
        const tradeId = TRADE_LEDGER.recordDecision({
          mode: 'shadow',
          contractId: contract.id,
          symbol,
          direction: arm.direction,
          barrier: contract.barrierLabel,
          barrierLevel: level,
          durationSec: contract.durationSec,
          stake,
          ask: stake,
          payout: contract.payout,
          yieldPct: yieldPct * 100,
          breakEven: Number((1 / (1 + yieldPct)).toFixed(4)),
          armKey: arm.armKey,
          councilVerdict: 'SHADOW_LAB',
          context: {
            windowId: chrono.windowId,
            entryElapsedSec: chrono.elapsedSec,
            volRatio: recon.volRatio,
            hurst: recon.hurstExponent,
            tickVelocity: recon.tickVelocity,
            driftPerSec: recon.driftPerSec,
            reconHigh: recon.reconHigh,
            reconLow: recon.reconLow,
            armWinRate: arm.meanWinRate,
            armTrials: arm.ptTrials + arm.cfTrials,
            extra: { source: 'matrix-lab-swarm', ucb: arm.ucb, lcb: arm.lcb },
          },
        });
        this.openTradeIds.set(contract.id, tradeId);
        opened += 1;
      }
    }
    const settled = this.settleShadowContracts();
    PAPER_BROKER.prune();
    this.lastCycleAt = Date.now();
    return { opened, settled };
  }

  private openTradeIds = new Map<string, string>();

  private settleShadowContracts(): number {
    let settled = 0;
    const chrono = getChronometerState();
    const now = chrono.nowTs;
    for (const contract of PAPER_BROKER.getOpenContracts()) {
      const ticks = [
        ...RECON_TRACKER.getTicks(contract.windowId - 300, contract.symbol),
        ...RECON_TRACKER.getTicks(contract.windowId, contract.symbol),
        ...RECON_TRACKER.getTicks(contract.windowId + 300, contract.symbol),
      ];
      const result = PAPER_BROKER.settle(contract, ticks, now);
      if (!result.changed) continue;
      settled += 1;
      this.recordShadowClose(result.contract);
    }
    return settled;
  }

  private recordShadowClose(contract: ShadowContract): void {
    const profit = Number(contract.profit ?? 0);
    const closed = TRADE_LEDGER.close({
      mode: 'shadow',
      contractId: contract.id,
      buyPrice: contract.stake,
      sellPrice: Number((contract.stake + profit).toFixed(2)),
      profit,
      source: `shadow-${contract.status}`,
      closedAt: contract.closedAt ?? Date.now() / 1000,
    });
    if (closed) {
      this.openTradeIds.delete(contract.id);
      this.updateArmOutcome(contract);
      this.closeHandler?.(closed);
    }
  }

  private updateArmOutcome(contract: ShadowContract): void {
    if (!contract.armKey || !canLearnMarket(contract.symbol)) return;
    const won = contract.status === 'won';
    const profit = Number(contract.profit ?? 0);
    const db = DATA_COLLECTOR.getDb();
    db.prepare(
      `INSERT INTO shadow_arms (
         arm_key, symbol, config_json, cf_trials, cf_wins, pt_trials, pt_wins, pnl,
         beta_alpha, beta_beta, updated_at
       ) VALUES (?, ?, ?, 0, 0, 1, ?, ?, ?, ?, ?)
       ON CONFLICT(arm_key) DO UPDATE SET
         pt_trials = shadow_arms.pt_trials + 1,
         pt_wins = shadow_arms.pt_wins + excluded.pt_wins,
         pnl = shadow_arms.pnl + excluded.pnl,
         beta_alpha = shadow_arms.beta_alpha * 0.995 + ?,
         beta_beta = shadow_arms.beta_beta * 0.995 + ?,
         updated_at = excluded.updated_at`
    ).run(
      contract.armKey,
      contract.symbol,
      JSON.stringify({
        symbol: contract.symbol,
        entryBucket: Math.floor(contract.entryElapsedSec / 10) * 10,
        barrierPct: contract.barrierPct,
        durationSec: contract.durationSec,
        direction: contract.direction,
      }),
      won ? 1 : 0,
      profit,
      1 + (won ? PT_WEIGHT : 0),
      1 + (won ? 0 : PT_WEIGHT),
      nowForDb(),
      won ? PT_WEIGHT : 0,
      won ? 0 : PT_WEIGHT
    );
  }

  public getSummary(): {
    arms: number;
    deepSymbols: string[];
    lastReplay: { windowId: number; symbol: string; arms: number; survived: number; at: number } | null;
    queueDepth: number;
    shadowOpen: number;
    virtualBalance: number;
    payoutModel: ReturnType<typeof PAYOUT_MODEL.getCalibration>;
    topArms: ArmStats[];
  } {
    this.init();
    const arms = (
      DATA_COLLECTOR.getDb().prepare('SELECT COUNT(*) AS c FROM shadow_arms').get() as { c: number }
    ).c;
    const topRows = DATA_COLLECTOR.getDb()
      .prepare(
        `SELECT * FROM shadow_arms
         WHERE (cf_trials + pt_trials) > 0
         ORDER BY (beta_alpha / (beta_alpha + beta_beta)) DESC, (cf_trials + pt_trials) DESC
         LIMIT 12`
      )
      .all() as Record<string, unknown>[];
    return {
      arms: Number(arms),
      deepSymbols: [...DEEP_SYMBOLS],
      lastReplay: this.lastReplay,
      queueDepth: this.replayQueue.length,
      shadowOpen: PAPER_BROKER.getOpenContracts().length,
      virtualBalance: PAPER_BROKER.getVirtualBalance(),
      payoutModel: PAYOUT_MODEL.getCalibration(),
      topArms: topRows.map((r) => this.toStats(r)),
    };
  }
}

function nowForDb(): number {
  return Date.now() / 1000;
}

export const MATRIX_LAB = new MatrixLab();
