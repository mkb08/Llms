import { DATA_COLLECTOR } from './dataCollector.ts';
import { PAYOUT_MODEL } from './shadowBroker.ts';
import { RECON_TRACKER, getChronometerState } from './windowMatrix.ts';
import { SYSTEM_SCOPE, currentAccount, sqliteScope, writeAccount } from './accountScope.ts';
import {
  accumulatorMetrics,
  ALL_CONTRACT_TYPES,
  anyContractEnabled,
  type ContractToggleConfig,
  type ContractTypeId,
  evaluateContractProbability,
  getEnabledContractTypes,
  isContractTypeEnabled,
  isDualBarrierContract,
  loadScopedContractToggles,
  normalizeContractToggles,
  normalizeContractType,
  predictContractShadowYield,
} from './contractTypes.ts';

/**
 * Way 5 — Offline/online RL timing policy.
 *
 * The decision the lab actually faces is "enter now (which barrier band /
 * duration) or wait". This tabular one-step Q learner estimates, per market
 * state, the realised return of entering versus skipping (Q(WAIT)=0), and
 * exposes the advantage to the learning agent and the shadow swarm.
 */

export interface RlAdvantage {
  stateKey: string;
  bestAction: string;
  q: number;
  advantage: number;
  samples: number;
}

const BARRIER_BANDS = [
  { id: 'B0', pct: 0.0008 },
  { id: 'B1', pct: 0.0015 },
  { id: 'B2', pct: 0.0025 },
  { id: 'B3', pct: 0.004 },
];
const DURATION_SEC = 120;

function volBucket(volRatio: number): string {
  if (volRatio < 0.85) return 'COMP';
  if (volRatio <= 1.25) return 'NORM';
  return 'EXP';
}

function phaseBucket(elapsed: number): string {
  if (elapsed < 60) return 'OPEN_5M';
  if (elapsed < 120) return 'BUILD_5M';
  if (elapsed < 180) return 'EARLY';
  if (elapsed < 240) return 'MID';
  return 'ULTRA';
}

function hurstBucket(hurst: number): string {
  if (hurst < 0.45) return 'MEANREV';
  if (hurst <= 0.55) return 'RANDOM';
  return 'TREND';
}

export function rlStateKey(volRatio: number, elapsed: number, hurst: number): string {
  return `${volBucket(volRatio)}|${phaseBucket(elapsed)}|${hurstBucket(hurst)}`;
}

export class RlPolicy {
  private initialized = false;
  /** `${account}:${stateKey}` → action → { q, visits } (own rows + inherited system rows). */
  private cache = new Map<string, Map<string, { q: number; visits: number }>>();

  public init(): void {
    if (this.initialized) return;
    DATA_COLLECTOR.getDb().exec(`
      CREATE TABLE IF NOT EXISTS rl_q (
        account TEXT NOT NULL DEFAULT '__system__',
        state_key TEXT NOT NULL,
        action_key TEXT NOT NULL,
        q REAL NOT NULL,
        visits INTEGER NOT NULL,
        updated_at REAL NOT NULL,
        PRIMARY KEY (account, state_key, action_key)
      );
    `);
    this.initialized = true;
    // A pre-migration database has no account column yet; the migration runs
    // before any learning happens and reload() is called right after it.
    try {
      this.loadCache();
    } catch {
      this.cache.clear();
    }
  }

  public async initPostgres(): Promise<void> {
    const pool = DATA_COLLECTOR.getPgPoolIfReady();
    if (!pool) return;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS rl_q (
        account TEXT NOT NULL DEFAULT '__system__',
        state_key TEXT NOT NULL,
        action_key TEXT NOT NULL,
        q DOUBLE PRECISION NOT NULL,
        visits INTEGER NOT NULL,
        updated_at DOUBLE PRECISION NOT NULL,
        PRIMARY KEY (account, state_key, action_key)
      );
    `);
  }

  /** Reload the Q-table rows readable by the current scope (after a restore). */
  public reload(): void {
    this.init();
    try {
      this.loadCache();
    } catch {
      this.cache.clear();
    }
  }

  private loadCache(): void {
    const scope = sqliteScope();
    const rows = DATA_COLLECTOR.getDb()
      .prepare(`SELECT account, state_key, action_key, q, visits FROM rl_q WHERE 1 = 1${scope.sql}`)
      .all(...scope.params) as {
      account: string;
      state_key: string;
      action_key: string;
      q: number;
      visits: number;
    }[];
    for (const r of rows) {
      this.exactState(r.account, r.state_key).set(r.action_key, { q: Number(r.q), visits: Number(r.visits) });
    }
  }

  private exactState(account: string, stateKey: string): Map<string, { q: number; visits: number }> {
    const key = `${account}:${stateKey}`;
    let m = this.cache.get(key);
    if (!m) {
      m = new Map();
      this.cache.set(key, m);
    }
    return m;
  }

  /** The account's own state row, falling back to the inherited system row. */
  private getState(stateKey: string): Map<string, { q: number; visits: number }> {
    const own = currentAccount();
    const mine = this.cache.get(`${own}:${stateKey}`);
    if (mine && mine.size > 0) return mine;
    return this.exactState(SYSTEM_SCOPE, stateKey);
  }

  private save(stateKey: string, actionKey: string, q: number, visits: number): void {
    const now = Date.now() / 1000;
    const account = writeAccount();
    this.exactState(account, stateKey).set(actionKey, { q, visits });
    DATA_COLLECTOR.getDb()
      .prepare(
        `INSERT INTO rl_q (account, state_key, action_key, q, visits, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(account, state_key, action_key) DO UPDATE SET q = excluded.q, visits = excluded.visits, updated_at = excluded.updated_at`
      )
      .run(account, stateKey, actionKey, q, visits, now);
    DATA_COLLECTOR.mirrorWrite(
      `INSERT INTO rl_q (account, state_key, action_key, q, visits, updated_at) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (account, state_key, action_key) DO UPDATE SET q = EXCLUDED.q, visits = EXCLUDED.visits, updated_at = EXCLUDED.updated_at`,
      [account, stateKey, actionKey, q, visits, now]
    );
  }

  /** Replay one closed window into the Q table (enter-vs-wait advantage) for enabled contracts only. */
  public learnFromWindow(
    windowId: number,
    symbol: string,
    alpha = 0.12,
    contractTogglesOverride?: Partial<ContractToggleConfig>
  ): number {
    this.init();
    const cToggles = contractTogglesOverride
      ? normalizeContractToggles(contractTogglesOverride)
      : loadScopedContractToggles();
    if (!anyContractEnabled(cToggles)) return 0;

    const rows = DATA_COLLECTOR.getTicksForWindow(windowId, symbol);
    if (rows.length < 20) return 0;
    const summary = DATA_COLLECTOR.getWindowSummary(windowId, symbol);
    const volRatio = Math.max(0.2, Math.min(3, Number(summary?.vol_ratio ?? 1) || 1));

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

    const hurst = Number(summary?.hurst ?? 0.5);
    const sigma = Math.max(0.01, Number(summary?.last3m_sigma ?? 0) || 0.05);
    const enabledContracts = getEnabledContractTypes(cToggles);

    let updates = 0;
    for (let entry = 0; entry <= 270; entry += 30) {
      const spot = bySecond[entry];
      if (!Number.isFinite(spot) || spot <= 0) continue;
      const stateKey = rlStateKey(volRatio, entry, hurst);
      const horizon = Math.min(DURATION_SEC, 300 - entry);

      for (const ct of enabledContracts) {
        if (ct === 'ACCU') {
          for (let bi = 0; bi < 3; bi++) {
            const g = 0.01 + bi * 0.01;
            const acc = accumulatorMetrics({
              symbol,
              spot,
              growthRate: g,
              targetTicks: 8,
              sigmaPerSqrtSec: sigma,
              hurstExponent: hurst,
            });
            let survived = true;
            let prevQ = spot;
            const endSec = Math.min(300, entry + acc.durationSecEquiv);
            for (let s = entry + 1; s <= endSec; s++) {
              const q = bySecond[s];
              if (Number.isNaN(q)) continue;
              if (Math.abs(q - prevQ) > acc.knockOutBandPrice) {
                survived = false;
                break;
              }
              prevQ = q;
            }
            const reward = survived ? acc.yieldPct / 100 : -1;
            const actionKey = `ACCU|${BARRIER_BANDS[bi].id}|UPPER`;
            const current = this.getState(stateKey).get(actionKey) ?? { q: 0, visits: 0 };
            const q = current.q + alpha * (reward - current.q);
            this.exactState(writeAccount(), stateKey).set(actionKey, { q, visits: current.visits + 1 });
            this.save(stateKey, actionKey, Number(q.toFixed(6)), current.visits + 1);
            updates += 1;
          }
          continue;
        }

        const dirs: ('UPPER' | 'LOWER')[] =
          ct === 'NOTOUCH' || ct === 'ONETOUCH'
            ? ['UPPER', 'LOWER']
            : ct === 'PUTE'
              ? ['LOWER']
              : ['UPPER'];

        for (const band of BARRIER_BANDS) {
          for (const direction of dirs) {
            const pct = ct === 'CALLE' || ct === 'PUTE' ? band.pct * 0.45 : band.pct;
            const dist = spot * pct;
            const hi = spot + dist;
            const lo = spot - dist;
            const level = direction === 'UPPER' ? hi : lo;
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
            if (ct === 'NOTOUCH' || ct === 'ONETOUCH') {
              let touched = false;
              for (let s = entry; s <= entry + horizon; s++) {
                const q = bySecond[s];
                if (Number.isNaN(q)) continue;
                if (direction === 'UPPER' ? q >= level : q <= level) {
                  touched = true;
                  break;
                }
              }
              won = ct === 'NOTOUCH' ? !touched : touched;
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
              won = finalQ > level;
            } else if (ct === 'PUTE') {
              won = finalQ < level;
            }

            const yieldPct =
              ct === 'NOTOUCH'
                ? PAYOUT_MODEL.predictYield({
                    distance: dist,
                    sigmaPerSqrtSec: sigma,
                    durationSec: horizon,
                  })
                : predictContractShadowYield({
                    contractType: ct,
                    winProb: evaluateContractProbability({
                      contractType: ct,
                      symbol,
                      spot,
                      barrier: `${direction === 'UPPER' ? '+' : '-'}${dist.toFixed(4)}`,
                      barrier2: isDualBarrierContract(ct) ? `-${dist.toFixed(4)}` : undefined,
                      durationSec: horizon,
                      driftPerSec: 0,
                      sigmaPerSqrtSec: sigma,
                      hurstExponent: hurst,
                    }).winProb,
                    distance: dist,
                    sigmaPerSqrtSec: sigma,
                    durationSec: horizon,
                  });
            const reward = won ? yieldPct : -1;
            const actionKey = ct === 'NOTOUCH' ? `${band.id}|${direction}` : `${ct}|${band.id}|${direction}`;
            const current = this.getState(stateKey).get(actionKey) ?? { q: 0, visits: 0 };
            const q = current.q + alpha * (reward - current.q);
            this.exactState(writeAccount(), stateKey).set(actionKey, { q, visits: current.visits + 1 });
            this.save(stateKey, actionKey, Number(q.toFixed(6)), current.visits + 1);
            updates += 1;
          }
        }
      }

      // Skip/wait baseline
      const wait = this.getState(stateKey).get('WAIT') ?? { q: 0, visits: 0 };
      this.exactState(writeAccount(), stateKey).set('WAIT', { q: 0, visits: wait.visits + 1 });
      this.save(stateKey, 'WAIT', 0, wait.visits + 1);
    }
    return updates;
  }

  /** Best learned action for the live state across enabled contract types, with its advantage over waiting. */
  public getAdvantage(symbol: string, contractTogglesOverride?: Partial<ContractToggleConfig>): RlAdvantage {
    this.init();
    const cToggles = contractTogglesOverride
      ? normalizeContractToggles(contractTogglesOverride)
      : loadScopedContractToggles();
    const chrono = getChronometerState();
    const recon = RECON_TRACKER.summarize(symbol, chrono.windowId);
    const stateKey = rlStateKey(recon.volRatio || 1, chrono.elapsedSec, recon.hurstExponent);
    const state = this.getState(stateKey);
    let bestAction = 'WAIT';
    let bestQ = 0;
    let samples = 0;
    for (const [action, stat] of state.entries()) {
      if (action === 'WAIT') continue;
      const first = action.split('|')[0];
      const actionCt = ALL_CONTRACT_TYPES.includes(first as ContractTypeId)
        ? normalizeContractType(first)
        : 'NOTOUCH';
      if (!isContractTypeEnabled(actionCt, cToggles)) continue;
      samples += stat.visits;
      if (stat.q > bestQ) {
        bestQ = stat.q;
        bestAction = action;
      }
    }
    return {
      stateKey,
      bestAction,
      q: Number(bestQ.toFixed(6)),
      advantage: Number(bestQ.toFixed(6)),
      samples,
    };
  }

  public getSummary(): { account: string; states: number; actions: number; top: { state: string; action: string; q: number; visits: number }[] } {
    this.init();
    const scope = sqliteScope();
    const rows = DATA_COLLECTOR.getDb()
      .prepare(`SELECT state_key, action_key, q, visits FROM rl_q WHERE 1 = 1${scope.sql} ORDER BY q DESC LIMIT 12`)
      .all(...scope.params) as { state_key: string; action_key: string; q: number; visits: number }[];
    const counts = DATA_COLLECTOR.getDb()
      .prepare(`SELECT COUNT(DISTINCT state_key) AS s, COUNT(*) AS a FROM rl_q WHERE 1 = 1${scope.sql}`)
      .get(...scope.params) as { s: number; a: number };
    return {
      account: currentAccount(),
      states: Number(counts.s),
      actions: Number(counts.a),
      top: rows.map((r) => ({ state: r.state_key, action: r.action_key, q: Number(r.q), visits: Number(r.visits) })),
    };
  }
}

export const RL_POLICY = new RlPolicy();
