import { DATA_COLLECTOR } from './dataCollector.ts';
import { PAYOUT_MODEL } from './shadowBroker.ts';
import { RECON_TRACKER, getChronometerState } from './windowMatrix.ts';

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
  private cache = new Map<string, Map<string, { q: number; visits: number }>>();

  public init(): void {
    if (this.initialized) return;
    DATA_COLLECTOR.getDb().exec(`
      CREATE TABLE IF NOT EXISTS rl_q (
        state_key TEXT NOT NULL,
        action_key TEXT NOT NULL,
        q REAL NOT NULL,
        visits INTEGER NOT NULL,
        updated_at REAL NOT NULL,
        PRIMARY KEY (state_key, action_key)
      );
    `);
    this.loadCache();
    this.initialized = true;
  }

  public async initPostgres(): Promise<void> {
    const pool = DATA_COLLECTOR.getPgPoolIfReady();
    if (!pool) return;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS rl_q (
        state_key TEXT NOT NULL,
        action_key TEXT NOT NULL,
        q DOUBLE PRECISION NOT NULL,
        visits INTEGER NOT NULL,
        updated_at DOUBLE PRECISION NOT NULL,
        PRIMARY KEY (state_key, action_key)
      );
    `);
  }

  private loadCache(): void {
    this.cache.clear();
    const rows = DATA_COLLECTOR.getDb().prepare('SELECT state_key, action_key, q, visits FROM rl_q').all() as {
      state_key: string;
      action_key: string;
      q: number;
      visits: number;
    }[];
    for (const r of rows) {
      this.getState(r.state_key).set(r.action_key, { q: Number(r.q), visits: Number(r.visits) });
    }
  }

  private getState(stateKey: string): Map<string, { q: number; visits: number }> {
    let m = this.cache.get(stateKey);
    if (!m) {
      m = new Map();
      this.cache.set(stateKey, m);
    }
    return m;
  }

  private save(stateKey: string, actionKey: string, q: number, visits: number): void {
    const now = Date.now() / 1000;
    DATA_COLLECTOR.getDb()
      .prepare(
        `INSERT INTO rl_q (state_key, action_key, q, visits, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(state_key, action_key) DO UPDATE SET q = excluded.q, visits = excluded.visits, updated_at = excluded.updated_at`
      )
      .run(stateKey, actionKey, q, visits, now);
    DATA_COLLECTOR.mirrorWrite(
      `INSERT INTO rl_q (state_key, action_key, q, visits, updated_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (state_key, action_key) DO UPDATE SET q = EXCLUDED.q, visits = EXCLUDED.visits, updated_at = EXCLUDED.updated_at`,
      [stateKey, actionKey, q, visits, now]
    );
  }

  /** Replay one closed window into the Q table (enter-vs-wait advantage). */
  public learnFromWindow(windowId: number, symbol: string, alpha = 0.12): number {
    this.init();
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

    let updates = 0;
    for (let entry = 120; entry <= 270; entry += 30) {
      const spot = bySecond[entry];
      if (!Number.isFinite(spot) || spot <= 0) continue;
      const stateKey = rlStateKey(volRatio, entry, hurst);
      const horizon = Math.min(DURATION_SEC, 300 - entry);
      for (const band of BARRIER_BANDS) {
        for (const direction of ['UPPER', 'LOWER'] as const) {
          const level = direction === 'UPPER' ? spot * (1 + band.pct) : spot * (1 - band.pct);
          let survived = true;
          for (let s = entry; s <= entry + horizon; s++) {
            const q = bySecond[s];
            if (Number.isNaN(q)) continue;
            if (direction === 'UPPER' ? q >= level : q <= level) {
              survived = false;
              break;
            }
          }
          const yieldPct = PAYOUT_MODEL.predictYield({
            distance: spot * band.pct,
            sigmaPerSqrtSec: sigma,
            durationSec: horizon,
          });
          const reward = survived ? yieldPct : -1;
          const actionKey = `${band.id}|${direction}`;
          const current = this.getState(stateKey).get(actionKey) ?? { q: 0, visits: 0 };
          const q = current.q + alpha * (reward - current.q);
          this.getState(stateKey).set(actionKey, { q, visits: current.visits + 1 });
          this.save(stateKey, actionKey, Number(q.toFixed(6)), current.visits + 1);
          updates += 1;
        }
      }
      // Skip/wait baseline
      const wait = this.getState(stateKey).get('WAIT') ?? { q: 0, visits: 0 };
      this.getState(stateKey).set('WAIT', { q: 0, visits: wait.visits + 1 });
      this.save(stateKey, 'WAIT', 0, wait.visits + 1);
    }
    return updates;
  }

  /** Best learned action for the live state, with its advantage over waiting. */
  public getAdvantage(symbol: string): RlAdvantage {
    this.init();
    const chrono = getChronometerState();
    const recon = RECON_TRACKER.summarize(symbol, chrono.windowId);
    const stateKey = rlStateKey(recon.volRatio || 1, chrono.elapsedSec, recon.hurstExponent);
    const state = this.getState(stateKey);
    let bestAction = 'WAIT';
    let bestQ = 0;
    let samples = 0;
    for (const [action, stat] of state.entries()) {
      if (action === 'WAIT') continue;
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

  public getSummary(): { states: number; actions: number; top: { state: string; action: string; q: number; visits: number }[] } {
    this.init();
    const rows = DATA_COLLECTOR.getDb()
      .prepare('SELECT state_key, action_key, q, visits FROM rl_q ORDER BY q DESC LIMIT 12')
      .all() as { state_key: string; action_key: string; q: number; visits: number }[];
    const counts = DATA_COLLECTOR.getDb()
      .prepare('SELECT COUNT(DISTINCT state_key) AS s, COUNT(*) AS a FROM rl_q')
      .get() as { s: number; a: number };
    return {
      states: Number(counts.s),
      actions: Number(counts.a),
      top: rows.map((r) => ({ state: r.state_key, action: r.action_key, q: Number(r.q), visits: Number(r.visits) })),
    };
  }
}

export const RL_POLICY = new RlPolicy();
