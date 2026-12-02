import { canLearnMarket, getMarketPolicy } from './marketPolicy.ts';
import { DATA_COLLECTOR } from './dataCollector.ts';
import { LEARNING_ENGINE } from './selfLearningEngine.ts';
import { PAPER_BROKER, PAYOUT_MODEL, type ShadowContract } from './shadowBroker.ts';
import {
  anyWindowEnabled,
  firstPassageSurvivalProb,
  getChronometerState,
  normalizeWindowToggles,
  RECON_TRACKER,
  type WindowToggleConfig,
} from './windowMatrix.ts';
import { STRICT_SETTINGS_KEY } from './positionLimits.ts';
import { TRADE_LEDGER, type TradeRow } from './tradeLedger.ts';
import { PATTERN_LAB } from './patternLab.ts';
import { runWithAccount, sqliteScope, writeAccount } from './accountScope.ts';
import { getDerivSubmarketProfile } from './derivStrategies.ts';
import {
  ACCU_GROWTH_RATES,
  accumulatorMetrics,
  ALL_CONTRACT_TYPES,
  anyContractEnabled,
  type ContractToggleConfig,
  type ContractTypeId,
  evaluateContractProbability,
  extractContractTogglesFromSettings,
  getEnabledContractTypes,
  isContractTypeEnabled,
  isDualBarrierContract,
  loadScopedContractToggles,
  normalizeContractToggles,
  normalizeContractType,
  predictContractShadowYield,
} from './contractTypes.ts';

/**
 * Way 2 — Global matrix bandit lab, scoped per Deriv account.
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
 *
 * Arm counters are additive, so an account's view is the sum of its own
 * counters and the shared system counters it inherited — the lab never has to
 * be re-trained after a login, a refresh or a redeploy.
 */

export interface ArmStats {
  armKey: string;
  symbol: string;
  contractType?: ContractTypeId;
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
  contractType?: ContractTypeId;
  entryBucket: number;
  barrierPct: number;
  durationSec: number;
  direction: 'UPPER' | 'LOWER';
  growthRate?: number;
}

/** Raw arm row as stored (one per account scope). */
export interface ScopedArmRow {
  account: string;
  arm_key: string;
  symbol: string;
  config_json: string;
  cf_trials: number;
  cf_wins: number;
  pt_trials: number;
  pt_wins: number;
  pnl: number;
  beta_alpha: number;
  beta_beta: number;
  updated_at: number;
}

const DEEP_SYMBOLS = ['R_100', '1HZ100V', 'R_75', '1HZ75V', 'R_50', '1HZ50V'];
const ENTRY_BUCKETS_DEEP = [
  0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160, 170, 180, 190, 200, 210, 220, 230, 240, 250,
  260, 270, 280, 290,
];
const ENTRY_BUCKETS_LIGHT = [0, 30, 60, 90, 120, 150, 180, 210, 240, 270];
const BARRIER_PCTS_DEEP = [0.0005, 0.0008, 0.0012, 0.0015, 0.0022, 0.003, 0.004, 0.006, 0.009];
const BARRIER_PCTS_FALLBACK = [0.012, 0.018, 0.025];
const BARRIER_PCTS_LIGHT = [0.0015, 0.0025, 0.004];
const DURATIONS_DEEP = [30, 60, 90, 120, 180, 240, 300];
const DURATIONS_LIGHT = [120, 180, 240, 300];
const CF_WEIGHT = 0.35;
const PT_WEIGHT = 1.0;
const MAX_SHADOW_OPEN = 96;
const MAX_SHADOW_PER_SYMBOL = 16;
const MAX_SHADOW_OPEN_PER_SYMBOL_CYCLE = 3;
const SHADOW_CYCLE_COOLDOWN_MS = 3500;

export interface ActiveShadowTarget {
  account: string | null;
  stake: number;
  savedAt?: number | null;
  maxOpenPositions: number;
  selectedMarkets: string[];
  running: boolean;
  allowFull5mWindow?: boolean;
  windowToggles?: WindowToggleConfig;
  contractToggles?: ContractToggleConfig;
}

export interface RunShadowCycleOptions {
  force?: boolean;
  account?: string | null;
  stake?: number;
  maxOpenPositions?: number;
  selectedMarkets?: string[];
  allowFull5mWindow?: boolean;
  windowToggles?: Partial<WindowToggleConfig>;
  contractToggles?: Partial<ContractToggleConfig>;
}

export function armKeyOf(cfg: ArmConfig): string {
  const ct = cfg.contractType ? normalizeContractType(cfg.contractType) : 'NOTOUCH';
  if (ct === 'NOTOUCH') {
    return `${cfg.symbol}|${cfg.entryBucket}|${cfg.barrierPct}|${cfg.durationSec}|${cfg.direction}`;
  }
  return `${ct}|${cfg.symbol}|${cfg.entryBucket}|${cfg.barrierPct}|${cfg.durationSec}|${cfg.direction}`;
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Arm rows visible to the current scope (own + inherited system), merged per
 * arm key. Counters are summed because every trial is a real observation; the
 * Beta pseudo-counts are summed the same way.
 */
export function loadMergedArmRows(symbol?: string): ScopedArmRow[] {
  const scope = sqliteScope();
  const db = DATA_COLLECTOR.getDb();
  const rows = (
    symbol
      ? db.prepare(`SELECT * FROM shadow_arms WHERE symbol = ?${scope.sql}`).all(symbol, ...scope.params)
      : db.prepare(`SELECT * FROM shadow_arms WHERE 1 = 1${scope.sql}`).all(...scope.params)
  ) as unknown as ScopedArmRow[];
  const merged = new Map<string, ScopedArmRow>();
  for (const r of rows) {
    const key = String(r.arm_key);
    const acc = merged.get(key);
    if (!acc) {
      merged.set(key, { ...r, arm_key: key });
      continue;
    }
    // Keep the most descriptive config (a paper-only row may carry an empty one).
    if (String(r.config_json ?? '').length > String(acc.config_json ?? '').length) acc.config_json = r.config_json;
    acc.cf_trials += num(r.cf_trials);
    acc.cf_wins += num(r.cf_wins);
    acc.pt_trials += num(r.pt_trials);
    acc.pt_wins += num(r.pt_wins);
    acc.pnl += num(r.pnl);
    acc.beta_alpha += num(r.beta_alpha) - 1;
    acc.beta_beta += num(r.beta_beta) - 1;
    acc.updated_at = Math.max(num(acc.updated_at), num(r.updated_at));
  }
  return Array.from(merged.values());
}

export class MatrixLab {
  private initialized = false;
  private closeHandler: ((trade: TradeRow) => void) | null = null;
  private activeTargetsProvider: (() => ActiveShadowTarget[]) | null = null;
  private lastCycleAt = 0;
  private lastAccountCycleAt = new Map<string, number>();
  private lastReplay: { windowId: number; symbol: string; arms: number; survived: number; at: number } | null = null;
  private replayQueue: { windowId: number; symbol: string }[] = [];
  private openTradeIds = new Map<string, string>();
  private matrixCursor = new Map<string, number>();
  private symbolCursor = new Map<string, number>();

  public init(): void {
    if (this.initialized) return;
    const db = DATA_COLLECTOR.getDb();
    db.exec(`
      CREATE TABLE IF NOT EXISTS shadow_arms (
        account TEXT NOT NULL DEFAULT '__system__',
        arm_key TEXT NOT NULL,
        symbol TEXT NOT NULL,
        config_json TEXT NOT NULL,
        cf_trials INTEGER NOT NULL DEFAULT 0,
        cf_wins INTEGER NOT NULL DEFAULT 0,
        pt_trials INTEGER NOT NULL DEFAULT 0,
        pt_wins INTEGER NOT NULL DEFAULT 0,
        pnl REAL NOT NULL DEFAULT 0,
        beta_alpha REAL NOT NULL DEFAULT 1,
        beta_beta REAL NOT NULL DEFAULT 1,
        updated_at REAL NOT NULL,
        PRIMARY KEY (account, arm_key)
      );
      -- idx_shadow_arms_symbol is created by the learning-schema migration
      -- (server/memoryStore.ts) once the account column is guaranteed to exist.
    `);
    this.initialized = true;
  }

  public async initPostgres(): Promise<void> {
    const pool = DATA_COLLECTOR.getPgPoolIfReady();
    if (!pool) return;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS shadow_arms (
        account TEXT NOT NULL DEFAULT '__system__',
        arm_key TEXT NOT NULL,
        symbol TEXT NOT NULL,
        config_json TEXT NOT NULL,
        cf_trials INTEGER NOT NULL DEFAULT 0,
        cf_wins INTEGER NOT NULL DEFAULT 0,
        pt_trials INTEGER NOT NULL DEFAULT 0,
        pt_wins INTEGER NOT NULL DEFAULT 0,
        pnl DOUBLE PRECISION NOT NULL DEFAULT 0,
        beta_alpha DOUBLE PRECISION NOT NULL DEFAULT 1,
        beta_beta DOUBLE PRECISION NOT NULL DEFAULT 1,
        updated_at DOUBLE PRECISION NOT NULL,
        PRIMARY KEY (account, arm_key)
      );
      -- idx_shadow_arms_symbol is created by the learning-schema migration.
    `);
    await PAPER_BROKER.initPostgres();
  }

  public setCloseHandler(fn: (trade: TradeRow) => void): void {
    this.closeHandler = fn;
  }

  public setActiveTargetsProvider(fn: () => ActiveShadowTarget[]): void {
    this.activeTargetsProvider = fn;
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
    const selected = getMarketPolicy().autoTradeMarkets;
    while (processed < budget && this.replayQueue.length > 0) {
      const next = this.replayQueue.shift();
      if (!next) break;
      const deep = DEEP_SYMBOLS.includes(next.symbol) || selected.includes(next.symbol);
      this.evaluateWindow(next.windowId, next.symbol, deep);
      processed += 1;
    }
    return processed;
  }

  /** Dense counterfactual replay of every enabled arm over one closed window. */
  public evaluateWindow(
    windowId: number,
    symbol: string,
    deep: boolean,
    options?: { contractToggles?: Partial<ContractToggleConfig> }
  ): number {
    if (!canLearnMarket(symbol)) return 0;
    const cToggles = normalizeContractToggles(options?.contractToggles ?? loadScopedContractToggles());
    if (!anyContractEnabled(cToggles)) return 0;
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
    const hurst = Number(summary?.hurst ?? 0.5);
    const profile = getDerivSubmarketProfile(symbol);

    const entryBuckets = deep ? ENTRY_BUCKETS_DEEP : ENTRY_BUCKETS_LIGHT;
    const barrierPcts = deep ? BARRIER_PCTS_DEEP : BARRIER_PCTS_LIGHT;
    const durations = deep ? DURATIONS_DEEP : DURATIONS_LIGHT;

    const updates = new Map<string, { cfg: ArmConfig; trials: number; wins: number; pnl: number }>();
    let totalArms = 0;
    let survivedCount = 0;

    if (cToggles.allowNotouch) {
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
                contractType: 'NOTOUCH',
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
      const ntWinRate = totalArms > 0 ? survivedCount / totalArms : 0.5;
      const bucket = LEARNING_ENGINE.buildBucketKey(symbol, 180, 'UPPER', volRatio);
      LEARNING_ENGINE.updateBeta(bucket, ntWinRate >= 0.5, 0.15);
    }

    const otherTypes = getEnabledContractTypes(cToggles).filter((t) => t !== 'NOTOUCH');
    const evalEntries = deep ? ENTRY_BUCKETS_LIGHT : [0, 60, 120, 180, 240];
    const evalPcts = deep ? [0.0008, 0.0015, 0.0025, 0.004] : [0.0015, 0.0025];
    const evalDurs = deep ? [60, 120, 180, 240] : [120, 180];

    for (const ct of otherTypes) {
      let ctTrials = 0;
      let ctWins = 0;

      if (ct === 'ACCU') {
        if (profile.submarket === 'CRASH_BOOM') continue;
        const targetTicks = 8;
        for (const entry of evalEntries) {
          const spot = bySecond[entry];
          if (!Number.isFinite(spot) || spot <= 0 || 300 - entry < 15) continue;
          for (const g of [ACCU_GROWTH_RATES[0], ACCU_GROWTH_RATES[1], ACCU_GROWTH_RATES[2]]) {
            const acc = accumulatorMetrics({
              symbol,
              spot,
              growthRate: g,
              targetTicks,
              sigmaPerSqrtSec: sigma,
              hurstExponent: hurst,
            });
            const koBand = acc.knockOutBandPrice;
            const endSec = Math.min(300, entry + targetTicks * Math.max(1, profile.tickIntervalSec));
            let survived = endSec > entry;
            let prevQ = spot;
            for (let s = entry + 1; s <= endSec; s++) {
              const q = bySecond[s];
              if (Number.isNaN(q)) continue;
              if (Math.abs(q - prevQ) > koBand) {
                survived = false;
                break;
              }
              prevQ = q;
            }
            const barrierPct = Number((koBand / Math.max(1e-6, spot)).toFixed(6));
            const cfg: ArmConfig = {
              symbol,
              contractType: 'ACCU',
              entryBucket: entry,
              barrierPct,
              durationSec: acc.durationSecEquiv,
              direction: 'UPPER',
              growthRate: g,
            };
            const key = armKeyOf(cfg);
            const yieldPct = predictContractShadowYield({
              contractType: 'ACCU',
              winProb: acc.winProb,
              distance: koBand,
              sigmaPerSqrtSec: sigma,
              durationSec: acc.durationSecEquiv,
              growthRate: g,
              targetTicks,
            });
            const existing = updates.get(key) ?? { cfg, trials: 0, wins: 0, pnl: 0 };
            existing.trials += 1;
            existing.wins += survived ? 1 : 0;
            existing.pnl += survived ? yieldPct : -1;
            updates.set(key, existing);
            ctTrials += 1;
            if (survived) ctWins += 1;
            totalArms += 1;
            if (survived) survivedCount += 1;
          }
        }
      } else {
        const dirs: ('UPPER' | 'LOWER')[] =
          ct === 'ONETOUCH' ? ['UPPER', 'LOWER'] : ct === 'PUTE' ? ['LOWER'] : ['UPPER'];
        for (const entry of evalEntries) {
          const spot = bySecond[entry];
          if (!Number.isFinite(spot) || spot <= 0) continue;
          for (const rawPct of evalPcts) {
            const pct = ct === 'CALLE' || ct === 'PUTE' ? Number((rawPct * 0.45).toFixed(5)) : rawPct;
            for (const direction of dirs) {
              const dist = spot * pct;
              const hi = spot + dist;
              const lo = spot - dist;
              const singleLevel = direction === 'UPPER' ? hi : lo;
              for (const duration of evalDurs) {
                const horizon = Math.min(duration, 300 - entry);
                if (horizon < 20) continue;
                let finalQ = bySecond[entry + horizon];
                if (Number.isNaN(finalQ)) {
                  for (let s = entry + horizon; s >= entry; s--) {
                    if (!Number.isNaN(bySecond[s])) {
                      finalQ = bySecond[s];
                      break;
                    }
                  }
                }
                if (Number.isNaN(finalQ)) continue;

                let won = false;
                if (ct === 'ONETOUCH') {
                  for (let s = entry; s <= entry + horizon; s++) {
                    const q = bySecond[s];
                    if (Number.isNaN(q)) continue;
                    if (direction === 'UPPER' ? q >= singleLevel : q <= singleLevel) {
                      won = true;
                      break;
                    }
                  }
                } else if (ct === 'RANGE' || ct === 'UPORDOWN') {
                  let touchedAny = false;
                  for (let s = entry; s <= entry + horizon; s++) {
                    const q = bySecond[s];
                    if (Number.isNaN(q)) continue;
                    if (q >= hi || q <= lo) {
                      touchedAny = true;
                      break;
                    }
                  }
                  won = ct === 'RANGE' ? !touchedAny : touchedAny;
                } else if (ct === 'EXPIRYRANGE') {
                  won = finalQ > lo && finalQ < hi;
                } else if (ct === 'EXPIRYMISS') {
                  won = finalQ >= hi || finalQ <= lo;
                } else if (ct === 'CALLE') {
                  won = finalQ > singleLevel;
                } else if (ct === 'PUTE') {
                  won = finalQ < singleLevel;
                }

                const probEst = evaluateContractProbability({
                  contractType: ct,
                  symbol,
                  spot,
                  barrier: `${direction === 'UPPER' ? '+' : '-'}${dist.toFixed(4)}`,
                  barrier2: isDualBarrierContract(ct) ? `-${dist.toFixed(4)}` : undefined,
                  durationSec: horizon,
                  driftPerSec: 0,
                  sigmaPerSqrtSec: sigma,
                  hurstExponent: hurst,
                });
                const yieldPct = predictContractShadowYield({
                  contractType: ct,
                  winProb: probEst.winProb,
                  distance: dist,
                  sigmaPerSqrtSec: sigma,
                  durationSec: duration,
                });

                const cfg: ArmConfig = {
                  symbol,
                  contractType: ct,
                  entryBucket: entry,
                  barrierPct: pct,
                  durationSec: duration,
                  direction,
                };
                const key = armKeyOf(cfg);
                const existing = updates.get(key) ?? { cfg, trials: 0, wins: 0, pnl: 0 };
                existing.trials += 1;
                existing.wins += won ? 1 : 0;
                existing.pnl += won ? yieldPct : -1;
                updates.set(key, existing);
                ctTrials += 1;
                if (won) ctWins += 1;
                totalArms += 1;
                if (won) survivedCount += 1;
              }
            }
          }
        }
      }

      if (ctTrials > 0) {
        const ctDir = ct === 'PUTE' ? 'LOWER' : 'UPPER';
        const ctBucket = `${ct}:${LEARNING_ENGINE.buildBucketKey(symbol, 180, ctDir, volRatio)}`;
        LEARNING_ENGINE.updateBeta(ctBucket, ctWins >= ctTrials * 0.5, 0.15);
      }
    }

    this.persistUpdates(updates);
    this.lastReplay = { windowId, symbol, arms: totalArms, survived: survivedCount, at: Date.now() };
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
    this.init();
    const db = DATA_COLLECTOR.getDb();
    const account = writeAccount();
    const stmt = db.prepare(`
      INSERT INTO shadow_arms (
        account, arm_key, symbol, config_json, cf_trials, cf_wins, pt_trials, pt_wins, pnl,
        beta_alpha, beta_beta, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)
      ON CONFLICT(account, arm_key) DO UPDATE SET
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
          account,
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
          account,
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
            const base = rowIdx * 10;
            placeholders.push(
              `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10})`
            );
            values.push(...row);
          });
          await pool
            .query(
              `INSERT INTO shadow_arms (
                 account, arm_key, symbol, config_json, cf_trials, cf_wins, pnl, beta_alpha, beta_beta, updated_at
               ) VALUES ${placeholders.join(', ')}
               ON CONFLICT (account, arm_key) DO UPDATE SET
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

  private toStats(row: ScopedArmRow): ArmStats {
    const cfg = JSON.parse(String(row.config_json)) as ArmConfig;
    const keyFirst = String(row.arm_key).split('|')[0];
    const inferredCt = cfg.contractType
      ? normalizeContractType(cfg.contractType)
      : ALL_CONTRACT_TYPES.includes(keyFirst as ContractTypeId)
        ? (keyFirst as ContractTypeId)
        : 'NOTOUCH';
    const wins = num(row.cf_wins) + num(row.pt_wins);
    const trials = num(row.cf_trials) + num(row.pt_trials);
    const mean = num(row.beta_alpha) / Math.max(1e-9, num(row.beta_alpha) + num(row.beta_beta));
    const n = num(row.beta_alpha) + num(row.beta_beta);
    const se = Math.sqrt(Math.max(1e-9, (mean * (1 - mean)) / Math.max(1, n + 1)));
    return {
      armKey: String(row.arm_key),
      symbol: String(row.symbol),
      contractType: inferredCt,
      entryBucket: cfg.entryBucket,
      barrierPct: cfg.barrierPct,
      durationSec: cfg.durationSec,
      direction: cfg.direction,
      cfTrials: num(row.cf_trials),
      cfWins: num(row.cf_wins),
      ptTrials: num(row.pt_trials),
      ptWins: num(row.pt_wins),
      pnl: num(row.pnl),
      meanWinRate: Number(mean.toFixed(4)),
      lcb: Number(Math.max(0.01, mean - 1.645 * se).toFixed(4)),
      ucb: Number(Math.min(0.999, mean + 1.645 * se).toFixed(4)),
    };
  }

  public getArmStats(symbol: string, limit = 20): ArmStats[] {
    this.init();
    return loadMergedArmRows(symbol)
      .map((r) => this.toStats(r))
      .sort((a, b) => b.cfTrials + b.ptTrials - (a.cfTrials + a.ptTrials))
      .slice(0, limit);
  }

  /** Bandit selection: highest UCB among arms whose entry bucket is current. */
  public selectArms(symbol: string, entryBucket: number, limit: number): ArmStats[] {
    this.init();
    return loadMergedArmRows(symbol)
      .map((r) => this.toStats(r))
      .filter((a) => a.entryBucket === entryBucket && a.ptTrials + a.cfTrials > 0)
      .map((a) => ({ ...a, score: a.ucb + Math.min(0.1, a.pnl / Math.max(1, a.ptTrials + a.cfTrials)) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  /**
   * Live paper swarm: continuously tests every implied configuration matrix
   * (every entry point × barrier × duration × direction) strictly at the user's
   * saved stake, ONLY on the markets chosen to trade from the War Room, and ONLY
   * while Start is pressed (stops new opens when War Room stops, while always
   * settling existing open contracts).
   */
  public runShadowCycle(options: RunShadowCycleOptions = {}): { opened: number; settled: number } {
    this.init();
    const settled = this.settleShadowContracts();
    PAPER_BROKER.prune();

    let targets: ActiveShadowTarget[] = [];
    if (options.force) {
      const settings = DATA_COLLECTOR.loadSystemSetting<Record<string, unknown>>(STRICT_SETTINGS_KEY);
      const savedStake = Math.max(0.35, Number(options.stake ?? settings?.stake ?? 10));
      const toggles = normalizeWindowToggles(
        {
          allowLast3mWindow:
            typeof options.windowToggles?.allowLast3mWindow === 'boolean'
              ? options.windowToggles.allowLast3mWindow
              : typeof settings?.allowLast3mWindow === 'boolean'
                ? settings.allowLast3mWindow
                : true,
          allowFull5mWindow:
            options.allowFull5mWindow ??
            options.windowToggles?.allowFull5mWindow ??
            (typeof settings?.allowFull5mWindow === 'boolean' ? settings.allowFull5mWindow : false),
          allow15mWindow:
            options.windowToggles?.allow15mWindow ?? Boolean(settings?.allow15mWindow),
          allow30mWindow:
            options.windowToggles?.allow30mWindow ?? Boolean(settings?.allow30mWindow),
          allow1hWindow:
            options.windowToggles?.allow1hWindow ?? Boolean(settings?.allow1hWindow),
          allow4hWindow:
            options.windowToggles?.allow4hWindow ?? Boolean(settings?.allow4hWindow),
        },
        Boolean(options.allowFull5mWindow ?? settings?.allowFull5mWindow)
      );
      const cToggles = normalizeContractToggles({
        ...extractContractTogglesFromSettings(settings),
        ...(options.contractToggles ?? {}),
      });
      targets = [
        {
          account: options.account ?? writeAccount(),
          stake: Number.isFinite(savedStake) ? Number(savedStake.toFixed(2)) : 10,
          savedAt: options.stake !== undefined ? Date.now() : Number(settings?.savedAt ?? 0),
          maxOpenPositions: Math.max(1, Number(options.maxOpenPositions ?? settings?.maxOpenPositions ?? 1)),
          selectedMarkets: Array.from(
            new Set((options.selectedMarkets ?? getMarketPolicy().autoTradeMarkets).map((s) => s.trim()).filter(Boolean))
          ),
          running: true,
          allowFull5mWindow: toggles.allowFull5mWindow,
          windowToggles: toggles,
          contractToggles: cToggles,
        },
      ];
    } else if (this.activeTargetsProvider) {
      targets = this.activeTargetsProvider().filter((t) => t.running);
    }

    if (targets.length === 0) {
      this.lastCycleAt = Date.now();
      return { opened: 0, settled };
    }

    let totalOpened = 0;
    for (const target of targets) {
      totalOpened += runWithAccount(target.account, () => this.runShadowTargetCycle(target, Boolean(options.force)));
    }
    this.lastCycleAt = Date.now();
    return { opened: totalOpened, settled };
  }

  private runShadowTargetCycle(target: ActiveShadowTarget, bypassCooldown: boolean): number {
    const account = writeAccount();
    const nowMs = Date.now();
    if (!bypassCooldown) {
      const prevAt = this.lastAccountCycleAt.get(account) ?? 0;
      if (nowMs - prevAt < SHADOW_CYCLE_COOLDOWN_MS) return 0;
    }
    this.lastAccountCycleAt.set(account, nowMs);

    const toggles = normalizeWindowToggles(target.windowToggles, Boolean(target.allowFull5mWindow));
    if (!anyWindowEnabled(toggles)) return 0;
    const strictSaved = DATA_COLLECTOR.loadSystemSetting<Record<string, unknown>>(STRICT_SETTINGS_KEY);
    const cToggles = normalizeContractToggles(target.contractToggles ?? extractContractTogglesFromSettings(strictSaved));
    if (!anyContractEnabled(cToggles)) return 0;
    const enabledContracts = getEnabledContractTypes(cToggles);
    const chrono = getChronometerState(undefined, toggles);
    const selectedMarkets = Array.from(
      new Set(target.selectedMarkets.map((s) => s.trim()).filter(Boolean))
    );
    if (selectedMarkets.length === 0) return 0;

    // Strictly enforce the user's saved War Room stake: newer persisted strict settings
    // always override any stale in-memory target value.
    const strictSavedStake = Number(strictSaved?.stake);
    const strictSavedAt = Number(strictSaved?.savedAt ?? 0);
    const targetSavedAt = Number(target.savedAt ?? 0);
    const hasValidSaved =
      Number.isFinite(strictSavedStake) && strictSavedStake >= 0.35 && strictSavedStake <= 50000;
    const hasValidTarget = Number.isFinite(target.stake) && target.stake >= 0.35 && target.stake <= 50000;
    const useSaved = hasValidSaved && (strictSavedAt >= targetSavedAt || !hasValidTarget);
    const rawStake = useSaved ? strictSavedStake : hasValidTarget ? target.stake : 10;
    const stake = Number(rawStake.toFixed(2));

    const entryBucket = Math.min(290, Math.max(0, Math.floor(chrono.elapsedSec / 10) * 10));
    const openContractsNow = PAPER_BROKER.getOpenContracts().filter((c) => c.account === account);
    let openForAccount = openContractsNow.length;
    const maxShadowOpen = Math.max(MAX_SHADOW_OPEN, selectedMarkets.length * MAX_SHADOW_PER_SYMBOL);
    if (openForAccount >= maxShadowOpen) return 0;

    const alignedWindowDur = Math.max(30, Math.min(300, Math.round(Math.max(30, chrono.remainingSec) / 10) * 10));
    const durSet = new Set<number>();
    if (toggles.allowLast3mWindow || toggles.allowFull5mWindow) {
      for (const d of DURATIONS_DEEP) durSet.add(d);
      durSet.add(alignedWindowDur);
    }
    if (toggles.allow15mWindow) {
      durSet.add(600);
      durSet.add(900);
    }
    if (toggles.allow30mWindow) {
      durSet.add(1200);
      durSet.add(1800);
    }
    if (toggles.allow1hWindow) {
      durSet.add(2700);
      durSet.add(3600);
    }
    if (toggles.allow4hWindow) {
      durSet.add(7200);
      durSet.add(14400);
    }
    const durations = Array.from(durSet);
    let opened = 0;

    const symOffset = (this.symbolCursor.get(account) ?? 0) % selectedMarkets.length;
    this.symbolCursor.set(account, (symOffset + 1) % selectedMarkets.length);
    const orderedMarkets = [
      ...selectedMarkets.slice(symOffset),
      ...selectedMarkets.slice(0, symOffset),
    ];

    for (const symbol of orderedMarkets) {
      if (openForAccount >= maxShadowOpen) break;

      let recon = RECON_TRACKER.summarizeWithCarryover(symbol, chrono.windowId, toggles.allowFull5mWindow);
      let spot = recon.currentPrice;
      let sigma = Math.max(recon.last3mSigmaPerSqrtS, recon.reconSigmaPerSqrtS * 0.75, 0);

      // Carry continuity smoothly across 5-minute window boundaries or brief tick gaps
      if (recon.tickCount < 4 || spot <= 0 || sigma <= 0) {
        const prevRecon = RECON_TRACKER.summarize(symbol, chrono.windowId - 300);
        if (spot <= 0 && prevRecon.currentPrice > 0) {
          spot = prevRecon.currentPrice;
          recon = { ...prevRecon, windowId: chrono.windowId, currentPrice: spot };
        }
        if (sigma <= 0) {
          sigma = Math.max(prevRecon.last3mSigmaPerSqrtS, prevRecon.reconSigmaPerSqrtS * 0.75, 0);
        }
      }
      if (spot <= 0) {
        const recentDbTicks = DATA_COLLECTOR.getTicksInRange(symbol, chrono.nowTs - 120, chrono.nowTs);
        if (recentDbTicks.length > 0) {
          spot = recentDbTicks[recentDbTicks.length - 1].quote;
        }
      }
      if (spot <= 0) continue;
      if (sigma <= 0) {
        sigma = Math.max(0.01, spot * 0.00018);
      }

      const openForSymbolList = openContractsNow.filter((c) => c.symbol === symbol);
      let openForSymbol = openForSymbolList.length;
      if (openForSymbol >= MAX_SHADOW_PER_SYMBOL) continue;

      const existingStatsByKey = new Map<string, ArmStats>();
      for (const row of loadMergedArmRows(symbol)) {
        const st = this.toStats(row);
        existingStatsByKey.set(st.armKey, st);
      }

      type MatrixShadowCandidate = {
        armKey: string;
        contractType: ContractTypeId;
        barrierPct: number;
        durationSec: number;
        direction: 'UPPER' | 'LOWER';
        distance: number;
        level: number;
        barrier2Level: number | null;
        barrierLabel: string;
        barrier2Label: string | null;
        growthRate: number | null;
        targetTicks: number | null;
        yieldPct: number;
        fptProb: number;
        posteriorProb: number;
        blendedProb: number;
        ev: number;
        ptTrials: number;
        totalTrials: number;
        meanWinRate: number;
        ucb: number;
        lcb: number;
        score: number;
      };

      const profile = getDerivSubmarketProfile(symbol);
      const micro =
        recon.jumpRatio !== undefined
          ? {
              efficiencyRatio: recon.efficiencyRatio ?? 0,
              jumpRatio: recon.jumpRatio ?? 0,
              jumpIntensityPerSec: recon.jumpIntensityPerSec ?? 0,
              meanReversionTheta: recon.meanReversionTheta ?? 0,
              equilibriumPrice: recon.equilibriumPrice ?? 0,
            }
          : undefined;
      const candidates: MatrixShadowCandidate[] = [];
      const evaluateBarriers = (pcts: number[]) => {
        for (const ct of enabledContracts) {
          if (ct === 'ACCU') {
            if (profile.submarket === 'CRASH_BOOM') continue;
            for (const g of [ACCU_GROWTH_RATES[0], ACCU_GROWTH_RATES[1], ACCU_GROWTH_RATES[2]]) {
              for (const targetTicks of [6, 10]) {
                const acc = accumulatorMetrics({
                  symbol,
                  spot,
                  growthRate: g,
                  targetTicks,
                  sigmaPerSqrtSec: sigma,
                  hurstExponent: recon.hurstExponent,
                  micro,
                });
                const barrierPct = Number((acc.knockOutBandPrice / Math.max(1e-6, spot)).toFixed(6));
                const yieldPct = Number((acc.yieldPct / 100).toFixed(4));
                if (yieldPct < 0.03) continue;
                const cfg: ArmConfig = {
                  symbol,
                  contractType: 'ACCU',
                  entryBucket,
                  barrierPct,
                  durationSec: acc.durationSecEquiv,
                  direction: 'UPPER',
                  growthRate: g,
                };
                const key = armKeyOf(cfg);
                const alreadyOpenExact = openForSymbolList.some(
                  (c) =>
                    (c.armKey === key && c.windowId === chrono.windowId) ||
                    (normalizeContractType(c.contractType ?? 'NOTOUCH') === 'ACCU' &&
                      c.growthRate === g &&
                      c.durationSec === acc.durationSecEquiv)
                );
                if (alreadyOpenExact) continue;

                const bucket = `ACCU:${LEARNING_ENGINE.buildBucketKey(
                  symbol,
                  chrono.elapsedSec,
                  'UPPER',
                  recon.volRatio,
                  acc.durationSecEquiv
                )}`;
                const posteriorProb = LEARNING_ENGINE.getPosterior(bucket).mean;
                const stats = existingStatsByKey.get(key);
                const ptTrials = stats?.ptTrials ?? 0;
                const totalTrials = (stats?.cfTrials ?? 0) + ptTrials;
                const meanWinRate = stats ? stats.meanWinRate : 0.5 * acc.winProb + 0.5 * posteriorProb;
                const ucb = stats ? stats.ucb : Math.min(0.99, acc.winProb + 0.08);
                const lcb = stats ? stats.lcb : Math.max(0.05, acc.winProb - 0.12);
                const blendedProb = Number((0.55 * acc.winProb + 0.45 * (stats ? meanWinRate : posteriorProb)).toFixed(6));
                if (acc.winProb < 0.18 && totalTrials > 2) continue;

                const ev = blendedProb * (1 + yieldPct) - 1;
                const ucbEv = ucb * (1 + yieldPct) - 1;
                const exploreBonus = ptTrials === 0 ? 0.52 : 0.28 / Math.sqrt(1 + ptTrials);
                const score = 0.55 * ev + 0.45 * ucbEv + exploreBonus;

                candidates.push({
                  armKey: key,
                  contractType: 'ACCU',
                  barrierPct,
                  durationSec: acc.durationSecEquiv,
                  direction: 'UPPER',
                  distance: acc.knockOutBandPrice,
                  level: acc.knockOutBandPrice,
                  barrier2Level: null,
                  barrierLabel: `ACCU ${(g * 100).toFixed(0)}%/${targetTicks}t`,
                  barrier2Label: null,
                  growthRate: g,
                  targetTicks,
                  yieldPct,
                  fptProb: acc.winProb,
                  posteriorProb,
                  blendedProb,
                  ev,
                  ptTrials,
                  totalTrials,
                  meanWinRate,
                  ucb,
                  lcb,
                  score,
                });
              }
            }
            continue;
          }

          const dirs: ('UPPER' | 'LOWER')[] =
            isDualBarrierContract(ct) || ct === 'CALLE' ? ['UPPER'] : ct === 'PUTE' ? ['LOWER'] : ['UPPER', 'LOWER'];

          for (const baseBarrierPct of pcts) {
            for (const durationSec of durations) {
              const horizonScale = durationSec > 300 ? Math.sqrt(durationSec / 150) : 1;
              const adjPct = ct === 'CALLE' || ct === 'PUTE' ? baseBarrierPct * 0.45 : baseBarrierPct;
              const barrierPct = Number((adjPct * horizonScale).toFixed(5));
              const distance = spot * barrierPct;

              for (const direction of dirs) {
                const cfg: ArmConfig = {
                  symbol,
                  contractType: ct,
                  entryBucket,
                  barrierPct,
                  durationSec,
                  direction,
                };
                const key = armKeyOf(cfg);
                const alreadyOpenExact = openForSymbolList.some(
                  (c) =>
                    (c.armKey === key && c.windowId === chrono.windowId) ||
                    (normalizeContractType(c.contractType ?? 'NOTOUCH') === ct &&
                      c.direction === direction &&
                      Math.abs(c.barrierPct - barrierPct) < 1e-6 &&
                      c.durationSec === durationSec)
                );
                if (alreadyOpenExact) continue;

                let fptProb: number;
                let yieldPct: number;
                const level = direction === 'UPPER' ? spot + distance : spot - distance;
                const barrier2Level = isDualBarrierContract(ct) ? spot - distance : null;
                const barrierLabel = `${direction === 'UPPER' ? '+' : '-'}${(barrierPct * 100).toFixed(2)}%`;
                const barrier2Label = isDualBarrierContract(ct) ? `-${(barrierPct * 100).toFixed(2)}%` : null;

                if (ct === 'NOTOUCH') {
                  const driftAway = direction === 'UPPER' ? -recon.driftPerSec : recon.driftPerSec;
                  fptProb = firstPassageSurvivalProb(distance, driftAway, sigma, durationSec);
                  yieldPct = PAYOUT_MODEL.predictYield({
                    distance,
                    sigmaPerSqrtSec: sigma,
                    durationSec,
                  });
                } else {
                  const probRes = evaluateContractProbability({
                    contractType: ct,
                    symbol,
                    spot,
                    barrier: `${direction === 'UPPER' ? '+' : '-'}${distance.toFixed(4)}`,
                    barrier2: isDualBarrierContract(ct) ? `-${distance.toFixed(4)}` : undefined,
                    durationSec,
                    driftPerSec: recon.driftPerSec,
                    sigmaPerSqrtSec: sigma,
                    hurstExponent: recon.hurstExponent,
                    micro,
                  });
                  fptProb = probRes.winProb;
                  yieldPct = predictContractShadowYield({
                    contractType: ct,
                    winProb: fptProb,
                    distance,
                    sigmaPerSqrtSec: sigma,
                    durationSec,
                  });
                }
                if (yieldPct < 0.03) continue;

                const baseBucket = LEARNING_ENGINE.buildBucketKey(
                  symbol,
                  chrono.elapsedSec,
                  direction,
                  recon.volRatio,
                  durationSec
                );
                const bucket = ct === 'NOTOUCH' ? baseBucket : `${ct}:${baseBucket}`;
                const posteriorProb = LEARNING_ENGINE.getPosterior(bucket).mean;
                const stats = existingStatsByKey.get(key);
                const ptTrials = stats?.ptTrials ?? 0;
                const totalTrials = (stats?.cfTrials ?? 0) + ptTrials;
                const meanWinRate = stats ? stats.meanWinRate : 0.5 * fptProb + 0.5 * posteriorProb;
                const ucb = stats ? stats.ucb : Math.min(0.99, fptProb + 0.08);
                const lcb = stats ? stats.lcb : Math.max(0.05, fptProb - 0.12);
                const blendedProb = Number((0.55 * fptProb + 0.45 * (stats ? meanWinRate : posteriorProb)).toFixed(6));

                const ev = blendedProb * (1 + yieldPct) - 1;
                const ucbEv = ucb * (1 + yieldPct) - 1;
                if (fptProb < (ct === 'NOTOUCH' ? 0.25 : 0.15) && totalTrials > 2) continue;

                const exploreBonus = ptTrials === 0 ? 0.52 : 0.28 / Math.sqrt(1 + ptTrials);
                const score = 0.55 * ev + 0.45 * ucbEv + exploreBonus;

                candidates.push({
                  armKey: key,
                  contractType: ct,
                  barrierPct,
                  durationSec,
                  direction,
                  distance,
                  level,
                  barrier2Level,
                  barrierLabel,
                  barrier2Label,
                  growthRate: null,
                  targetTicks: null,
                  yieldPct,
                  fptProb,
                  posteriorProb,
                  blendedProb,
                  ev,
                  ptTrials,
                  totalTrials,
                  meanWinRate,
                  ucb,
                  lcb,
                  score,
                });
              }
            }
          }
        }
      };

      evaluateBarriers(BARRIER_PCTS_DEEP);
      if (candidates.length === 0) {
        evaluateBarriers(BARRIER_PCTS_FALLBACK);
      }

      if (candidates.length === 0) continue;
      candidates.sort((a, b) => b.score - a.score);

      const picks: MatrixShadowCandidate[] = [];
      const symSlotBudget = Math.min(MAX_SHADOW_OPEN_PER_SYMBOL_CYCLE, MAX_SHADOW_PER_SYMBOL - openForSymbol);

      // Slot 1: Best overall (EV + UCB + exploration frontier)
      picks.push(candidates[0]);

      // Slot 2+: Rotate systematically through orthogonal contract types / directions / untested matrix cells
      const cursor = this.matrixCursor.get(symbol) ?? 0;
      const untestedOrDiffDir = candidates.filter(
        (c) =>
          c.armKey !== candidates[0].armKey &&
          (c.contractType !== candidates[0].contractType ||
            c.direction !== candidates[0].direction ||
            c.ptTrials === 0 ||
            c.durationSec !== candidates[0].durationSec)
      );
      if (untestedOrDiffDir.length > 0 && picks.length < symSlotBudget) {
        const idx = cursor % Math.min(untestedOrDiffDir.length, 6);
        const pick2 = untestedOrDiffDir[idx];
        picks.push(pick2);
      }
      if (picks.length < symSlotBudget) {
        const pick3 = candidates.find(
          (c) =>
            !picks.some((p) => p.armKey === c.armKey) &&
            !picks.some(
              (p) =>
                p.contractType === c.contractType &&
                p.durationSec === c.durationSec &&
                p.barrierPct === c.barrierPct
            )
        );
        if (pick3) picks.push(pick3);
      }
      this.matrixCursor.set(symbol, cursor + 1);

      for (const cand of picks) {
        if (openForAccount >= maxShadowOpen || openForSymbol >= MAX_SHADOW_PER_SYMBOL) break;
        const contract = PAPER_BROKER.open({
          symbol,
          direction: cand.direction,
          barrierLevel: cand.level,
          barrier2Level: cand.barrier2Level,
          barrierLabel: cand.barrierLabel,
          barrierPct: cand.barrierPct,
          stake,
          yieldPct: cand.yieldPct,
          durationSec: cand.durationSec,
          windowId: chrono.windowId,
          entryElapsedSec: chrono.elapsedSec,
          armKey: cand.armKey,
          contractType: cand.contractType,
          growthRate: cand.growthRate,
          targetTicks: cand.targetTicks,
          nowSec: chrono.nowTs,
          account,
        });
        const patternScore = PATTERN_LAB.getPatternScore(symbol, cand.direction);
        const linucbKey =
          cand.contractType === 'NOTOUCH'
            ? `${symbol}:${cand.durationSec}s:${cand.direction}`
            : `${cand.contractType}:${symbol}:${cand.durationSec}s:${cand.direction}`;
        const linucbScore = LEARNING_ENGINE.scoreLinUCB(linucbKey, {
          elapsedSec: chrono.elapsedSec,
          volRatio: recon.volRatio,
          hurst: recon.hurstExponent,
          fptProb: cand.fptProb,
          yieldNorm: cand.yieldPct,
        });
        const breakEven = Number((1 / (1 + cand.yieldPct)).toFixed(4));
        const bOdds = cand.yieldPct;
        const rawKelly = bOdds > 0 ? Math.max(0, Math.min(0.025, ((cand.blendedProb * (1 + bOdds) - 1) / bOdds) * 0.25)) : 0;
        const tradeId = TRADE_LEDGER.recordDecision({
          mode: 'shadow',
          account,
          contractId: contract.id,
          symbol,
          direction: cand.direction,
          barrier: contract.barrierLabel,
          barrierLevel: cand.level,
          durationSec: contract.durationSec,
          stake,
          ask: stake,
          payout: contract.payout,
          yieldPct: Number((cand.yieldPct * 100).toFixed(2)),
          breakEven,
          fptProb: cand.fptProb,
          posteriorProb: cand.posteriorProb,
          blendedProb: cand.blendedProb,
          ev: Number(cand.ev.toFixed(4)),
          kelly: Number(rawKelly.toFixed(5)),
          armKey: cand.armKey,
          councilVerdict: 'SHADOW_LAB',
          windowId: chrono.windowId,
          entryElapsedSec: chrono.elapsedSec,
          context: {
            windowId: chrono.windowId,
            entryElapsedSec: chrono.elapsedSec,
            volRatio: recon.volRatio,
            hurst: recon.hurstExponent,
            tickVelocity: recon.tickVelocity,
            driftPerSec: recon.driftPerSec,
            reconHigh: recon.reconHigh,
            reconLow: recon.reconLow,
            linucbScore,
            patternScore,
            armWinRate: cand.meanWinRate,
            armTrials: cand.totalTrials,
            contractType: cand.contractType,
            barrier2: cand.barrier2Label,
            growthRate: cand.growthRate,
            agent: {
              verdict: cand.ev >= 0 ? 'APPROVE' : 'HOLD',
              pWin: cand.blendedProb,
              confidence: Number(Math.max(0.05, Math.min(0.95, Math.abs(cand.blendedProb - breakEven) * 3)).toFixed(4)),
              modelVersion: 'matrix-swarm-v2',
              rationale: `Matrix swarm cell ${cand.armKey}`,
              experts: {
                council: cand.blendedProb,
                fpt: cand.fptProb,
                bandit: cand.meanWinRate,
                linucb: Math.max(0.01, Math.min(0.99, 0.5 + linucbScore * 0.05)),
                pattern: Math.max(0.01, Math.min(0.99, cand.blendedProb + patternScore * 0.05)),
              },
            },
            extra: {
              source: 'matrix-lab-swarm',
              contractType: cand.contractType,
              barrier2: cand.barrier2Label,
              growthRate: cand.growthRate,
              ucb: cand.ucb,
              lcb: cand.lcb,
            },
          },
        });
        this.openTradeIds.set(contract.id, tradeId);
        openForSymbolList.push(contract);
        openForSymbol += 1;
        openForAccount += 1;
        opened += 1;
      }
    }

    return opened;
  }

  /**
   * Settle every open paper contract against the live tick stream, falling back
   * to the archived tick range when the in-memory window buffers no longer have
   * it (e.g. contracts recovered after a restart).
   */
  private settleShadowContracts(): number {
    let settled = 0;
    const chrono = getChronometerState();
    const now = chrono.nowTs;
    for (const contract of PAPER_BROKER.getOpenContracts()) {
      const winIds = new Set<number>([
        contract.windowId - 300,
        contract.windowId,
        contract.windowId + 300,
        chrono.windowId,
      ]);
      if (contract.expiresAt > contract.windowId + 600) {
        winIds.add(contract.windowId + 600);
      }
      let ticks: { epoch: number; quote: number }[] = [];
      for (const wid of winIds) {
        const wTicks = RECON_TRACKER.getTicks(wid, contract.symbol);
        if (wTicks.length > 0) ticks.push(...wTicks);
      }
      let requireTicks = false;
      if (ticks.length === 0 || (now >= contract.expiresAt && ticks[ticks.length - 1].epoch < contract.expiresAt - 15)) {
        const dbTicks = DATA_COLLECTOR.getTicksInRange(
          contract.symbol,
          contract.openedAt,
          Math.min(now, contract.expiresAt)
        );
        if (dbTicks.length > ticks.length) ticks = dbTicks;
        if (ticks.length === 0) requireTicks = true;
      }
      const result = PAPER_BROKER.settle(contract, ticks, now, { requireTicks });
      if (!result.changed) continue;
      settled += 1;
      this.recordShadowClose(result.contract);
    }
    return settled;
  }

  private recordShadowClose(contract: ShadowContract): void {
    const profit = Number(contract.profit ?? 0);
    // The contract belongs to the account it was opened for, even if the active
    // account changed in the meantime.
    const closed = runWithAccount(contract.account, () =>
      TRADE_LEDGER.close({
        mode: 'shadow',
        contractId: contract.id,
        account: contract.account,
        buyPrice: contract.stake,
        sellPrice: Number((contract.stake + profit).toFixed(2)),
        profit,
        source: `shadow-${contract.status}`,
        closedAt: contract.closedAt ?? Date.now() / 1000,
      })
    );
    if (closed) {
      this.openTradeIds.delete(contract.id);
      runWithAccount(contract.account, () => this.updateArmOutcome(contract));
      this.closeHandler?.(closed);
    }
  }

  private updateArmOutcome(contract: ShadowContract): void {
    const ct = normalizeContractType(contract.contractType ?? 'NOTOUCH');
    if (
      !contract.armKey ||
      !canLearnMarket(contract.symbol) ||
      !isContractTypeEnabled(ct, loadScopedContractToggles())
    ) {
      return;
    }
    this.init();
    const won = contract.status === 'won';
    const profit = Number(contract.profit ?? 0);
    const account = writeAccount();
    const cfgJson = JSON.stringify({
      symbol: contract.symbol,
      contractType: ct,
      entryBucket: Math.floor(contract.entryElapsedSec / 10) * 10,
      barrierPct: contract.barrierPct,
      durationSec: contract.durationSec,
      direction: contract.direction,
    });
    DATA_COLLECTOR.getDb()
      .prepare(
        `INSERT INTO shadow_arms (
           account, arm_key, symbol, config_json, cf_trials, cf_wins, pt_trials, pt_wins, pnl,
           beta_alpha, beta_beta, updated_at
         ) VALUES (?, ?, ?, ?, 0, 0, 1, ?, ?, ?, ?, ?)
         ON CONFLICT(account, arm_key) DO UPDATE SET
           pt_trials = shadow_arms.pt_trials + 1,
           pt_wins = shadow_arms.pt_wins + excluded.pt_wins,
           pnl = shadow_arms.pnl + excluded.pnl,
           beta_alpha = shadow_arms.beta_alpha * 0.995 + ?,
           beta_beta = shadow_arms.beta_beta * 0.995 + ?,
           updated_at = excluded.updated_at`
      )
      .run(
        account,
        contract.armKey,
        contract.symbol,
        cfgJson,
        won ? 1 : 0,
        profit,
        1 + (won ? PT_WEIGHT : 0),
        1 + (won ? 0 : PT_WEIGHT),
        Date.now() / 1000,
        won ? PT_WEIGHT : 0,
        won ? 0 : PT_WEIGHT
      );
    DATA_COLLECTOR.mirrorWrite(
      `INSERT INTO shadow_arms (
         account, arm_key, symbol, config_json, cf_trials, cf_wins, pt_trials, pt_wins, pnl,
         beta_alpha, beta_beta, updated_at
       ) VALUES ($1, $2, $3, $4, 0, 0, 1, $5, $6, $7, $8, $9)
       ON CONFLICT (account, arm_key) DO UPDATE SET
         pt_trials = shadow_arms.pt_trials + 1,
         pt_wins = shadow_arms.pt_wins + EXCLUDED.pt_wins,
         pnl = shadow_arms.pnl + EXCLUDED.pnl,
         beta_alpha = shadow_arms.beta_alpha * 0.995 + (EXCLUDED.beta_alpha - 1),
         beta_beta = shadow_arms.beta_beta * 0.995 + (EXCLUDED.beta_beta - 1),
         updated_at = EXCLUDED.updated_at`,
      [
        account,
        contract.armKey,
        contract.symbol,
        cfgJson,
        won ? 1 : 0,
        profit,
        1 + (won ? PT_WEIGHT : 0),
        1 + (won ? 0 : PT_WEIGHT),
        Date.now() / 1000,
      ]
    );
  }

  /**
   * After a restart: reload the persisted open paper contracts, pull their tick
   * ranges back from the cloud archive, settle the expired ones truthfully and
   * void only what can no longer be verified. Returns how many were recovered.
   */
  public async recoverAfterRestart(): Promise<{ recovered: number; settled: number; voided: number }> {
    this.init();
    const restored = PAPER_BROKER.restorePersisted();
    let settled = 0;
    let voided = 0;
    const now = Date.now() / 1000;

    // Group contracts missing local ticks by symbol so cloud hydration issues at most 1 query per symbol.
    const missingRangesBySymbol = new Map<string, { from: number; to: number }>();
    const cachedTicksById = new Map<string, { epoch: number; quote: number }[]>();

    for (const contract of restored) {
      const toEpoch = Math.min(now, contract.expiresAt);
      const liveTicks: { epoch: number; quote: number }[] = [
        ...RECON_TRACKER.getTicks(contract.windowId - 300, contract.symbol),
        ...RECON_TRACKER.getTicks(contract.windowId, contract.symbol),
      ];
      if (liveTicks.length > 0) {
        cachedTicksById.set(contract.id, liveTicks);
        continue;
      }
      const localTicks = DATA_COLLECTOR.getTicksInRange(contract.symbol, contract.openedAt, toEpoch);
      if (localTicks.length > 0) {
        cachedTicksById.set(contract.id, localTicks);
        continue;
      }
      const prev = missingRangesBySymbol.get(contract.symbol);
      if (prev) {
        prev.from = Math.min(prev.from, contract.openedAt);
        prev.to = Math.max(prev.to, toEpoch);
      } else {
        missingRangesBySymbol.set(contract.symbol, { from: contract.openedAt, to: toEpoch });
      }
    }

    if (missingRangesBySymbol.size > 0) {
      await Promise.all(
        Array.from(missingRangesBySymbol.entries()).map(([symbol, range]) =>
          DATA_COLLECTOR.hydrateTicksInRangeFromPostgres(symbol, range.from, range.to).catch(() => 0)
        )
      );
    }

    for (const contract of restored) {
      const expired = now >= contract.expiresAt;
      const ticks =
        cachedTicksById.get(contract.id) ??
        DATA_COLLECTOR.getTicksInRange(contract.symbol, contract.openedAt, Math.min(now, contract.expiresAt));
      if (expired && ticks.length === 0) {
        // No evidence left (local archive gone, cloud archive pruned): never guess.
        runWithAccount(contract.account, () =>
          TRADE_LEDGER.voidOpen('shadow', contract.id, contract.account, 'server-restart-unverifiable')
        );
        PAPER_BROKER.discard(contract);
        voided += 1;
        continue;
      }
      const result = PAPER_BROKER.settle(contract, ticks, now, { requireTicks: true });
      if (result.changed) {
        this.recordShadowClose(result.contract);
        settled += 1;
      }
    }
    return { recovered: restored.length, settled, voided };
  }

  public getSummary(): {
    account: string;
    arms: number;
    deepSymbols: string[];
    selectedMarkets: string[];
    lastReplay: { windowId: number; symbol: string; arms: number; survived: number; at: number } | null;
    queueDepth: number;
    shadowOpen: number;
    virtualBalance: number;
    payoutModel: ReturnType<typeof PAYOUT_MODEL.getCalibration>;
    topArms: ArmStats[];
  } {
    this.init();
    const merged = loadMergedArmRows();
    const account = writeAccount();
    const topRows = merged
      .filter((r) => num(r.cf_trials) + num(r.pt_trials) > 0)
      .sort(
        (a, b) =>
          num(b.beta_alpha) / Math.max(1e-9, num(b.beta_alpha) + num(b.beta_beta)) -
            num(a.beta_alpha) / Math.max(1e-9, num(a.beta_alpha) + num(a.beta_beta)) ||
          num(b.cf_trials) + num(b.pt_trials) - (num(a.cf_trials) + num(a.pt_trials))
      )
      .slice(0, 12);
    const selectedMarkets = [...getMarketPolicy().autoTradeMarkets];
    return {
      account,
      arms: merged.length,
      deepSymbols: selectedMarkets,
      selectedMarkets,
      lastReplay: this.lastReplay,
      queueDepth: this.replayQueue.length,
      shadowOpen: PAPER_BROKER.getOpenContracts().filter((c) => c.account === account).length,
      virtualBalance: PAPER_BROKER.getVirtualBalance(),
      payoutModel: PAYOUT_MODEL.getCalibration(),
      topArms: topRows.map((r) => this.toStats(r)),
    };
  }
}

export const MATRIX_LAB = new MatrixLab();
