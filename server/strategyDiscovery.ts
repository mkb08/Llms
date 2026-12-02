import { canLearnMarket, getMarketPolicy } from './marketPolicy.ts';
import crypto from 'node:crypto';
import { DATA_COLLECTOR } from './dataCollector.ts';
import { loadMergedArmRows } from './matrixLab.ts';
import { sqliteScope, writeAccount } from './accountScope.ts';
import {
  ALL_CONTRACT_TYPES,
  anyContractEnabled,
  type ContractTypeId,
  isContractTypeEnabled,
  loadScopedContractToggles,
  normalizeContractType,
} from './contractTypes.ts';

/**
 * Way 8 — Evolutionary strategy discovery over a declarative strategy DSL.
 *
 * A genome is a filter over the arm space (entry window, barrier band, duration,
 * direction, volatility/Hurst regime). Fitness comes from the matrix lab's
 * counterfactual + paper statistics with a Wilson lower bound, so small samples
 * cannot look profitable. Champions are promoted for visibility; children are
 * mutated/crossed over every generation.
 */

export interface StrategyGenome {
  entryMin: number;
  entryMax: number;
  barrierPctMin: number;
  barrierPctMax: number;
  durationSec: number;
  direction: 'UPPER' | 'LOWER' | 'BOTH';
  maxVolRatio: number;
  hurstMin: number;
  hurstMax: number;
}

export interface StrategyRow {
  id: string;
  genome: StrategyGenome;
  generation: number;
  fitness: number;
  trials: number;
  wins: number;
  winRate: number;
  status: 'candidate' | 'champion' | 'retired';
  parents: string[];
  createdAt: number;
  updatedAt: number;
}

type ArmRow = {
  arm_key?: string;
  symbol: string;
  config_json: string;
  cf_trials: number;
  cf_wins: number;
  pt_trials: number;
  pt_wins: number;
  pnl: number;
  beta_alpha: number;
  beta_beta: number;
};

function wilsonLowerBound(wins: number, trials: number, z = 1.645): number {
  if (trials <= 0) return 0;
  const p = wins / trials;
  const denom = 1 + (z * z) / trials;
  const centre = p + (z * z) / (2 * trials);
  const margin = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * trials)) / trials);
  return Math.max(0, (centre - margin) / denom);
}

function randomGenome(): StrategyGenome {
  const entries = [120, 150, 180, 210, 240, 270];
  const a = entries[Math.floor(Math.random() * entries.length)];
  const b = entries[Math.floor(Math.random() * entries.length)];
  return {
    entryMin: Math.min(a, b),
    entryMax: Math.max(a, b) + 9,
    barrierPctMin: [0.0008, 0.0015, 0.0025][Math.floor(Math.random() * 3)],
    barrierPctMax: [0.004, 0.006, 0.009][Math.floor(Math.random() * 3)],
    durationSec: [60, 120, 180, 240][Math.floor(Math.random() * 4)],
    direction: (['UPPER', 'LOWER', 'BOTH'] as const)[Math.floor(Math.random() * 3)],
    maxVolRatio: [1.1, 1.25, 1.4, 2.0][Math.floor(Math.random() * 4)],
    hurstMin: 0.05,
    hurstMax: 0.95,
  };
}

function mutate(g: StrategyGenome): StrategyGenome {
  const next: StrategyGenome = { ...g };
  const roll = Math.random();
  if (roll < 0.25) next.entryMin = Math.max(120, Math.min(280, next.entryMin + (Math.random() < 0.5 ? -10 : 10)));
  else if (roll < 0.45) next.entryMax = Math.max(next.entryMin + 9, Math.min(300, next.entryMax + (Math.random() < 0.5 ? -10 : 10)));
  else if (roll < 0.6) next.barrierPctMin = Math.max(0.0005, next.barrierPctMin * (Math.random() < 0.5 ? 0.8 : 1.25));
  else if (roll < 0.75) next.barrierPctMax = Math.min(0.02, Math.max(next.barrierPctMin, next.barrierPctMax * (Math.random() < 0.5 ? 0.8 : 1.25)));
  else if (roll < 0.88) next.durationSec = [60, 120, 180, 240][Math.floor(Math.random() * 4)];
  else next.maxVolRatio = Math.max(1.02, Math.min(2.5, next.maxVolRatio + (Math.random() < 0.5 ? -0.1 : 0.1)));
  return next;
}

function crossover(a: StrategyGenome, b: StrategyGenome): StrategyGenome {
  const pick = <K extends keyof StrategyGenome>(k: K): StrategyGenome[K] => (Math.random() < 0.5 ? a[k] : b[k]);
  const genome: StrategyGenome = {
    entryMin: pick('entryMin'),
    entryMax: pick('entryMax'),
    barrierPctMin: pick('barrierPctMin'),
    barrierPctMax: pick('barrierPctMax'),
    durationSec: pick('durationSec'),
    direction: pick('direction'),
    maxVolRatio: pick('maxVolRatio'),
    hurstMin: pick('hurstMin'),
    hurstMax: pick('hurstMax'),
  };
  if (genome.entryMax <= genome.entryMin) genome.entryMax = Math.min(300, genome.entryMin + 30);
  if (genome.barrierPctMax < genome.barrierPctMin) {
    const t = genome.barrierPctMin;
    genome.barrierPctMin = genome.barrierPctMax;
    genome.barrierPctMax = t;
  }
  return genome;
}

export class StrategyDiscovery {
  private initialized = false;
  private armsCache: { rows: ArmRow[]; at: number } | null = null;

  public init(): void {
    if (this.initialized) return;
    DATA_COLLECTOR.getDb().exec(`
      CREATE TABLE IF NOT EXISTS strategy_genomes (
        id TEXT PRIMARY KEY,
        account TEXT NOT NULL DEFAULT '__system__',
        genome_json TEXT NOT NULL,
        generation INTEGER NOT NULL,
        fitness REAL NOT NULL,
        trials INTEGER NOT NULL,
        wins INTEGER NOT NULL,
        status TEXT NOT NULL,
        parents_json TEXT,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL
      );
    `);
    this.initialized = true;
  }

  public async initPostgres(): Promise<void> {
    const pool = DATA_COLLECTOR.getPgPoolIfReady();
    if (!pool) return;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS strategy_genomes (
        id TEXT PRIMARY KEY,
        account TEXT NOT NULL DEFAULT '__system__',
        genome_json TEXT NOT NULL,
        generation INTEGER NOT NULL,
        fitness DOUBLE PRECISION NOT NULL,
        trials INTEGER NOT NULL,
        wins INTEGER NOT NULL,
        status TEXT NOT NULL,
        parents_json TEXT,
        created_at DOUBLE PRECISION NOT NULL,
        updated_at DOUBLE PRECISION NOT NULL
      );
    `);
  }

  /** Arm statistics visible to the current scope (own + inherited, merged per arm). */
  private loadArms(): ArmRow[] {
    if (this.armsCache && Date.now() - this.armsCache.at < 60_000) return this.armsCache.rows;
    const rows = loadMergedArmRows() as unknown as ArmRow[];
    this.armsCache = { rows, at: Date.now() };
    return rows;
  }

  /** Drop the arm cache (after a restore or account switch). */
  public reload(): void {
    this.armsCache = null;
  }

  /** Fitness = Wilson lower bound win rate minus a break-even proxy, plus PnL tie-break. */
  public evaluateGenome(genome: StrategyGenome): { fitness: number; trials: number; wins: number; winRate: number } {
    const arms = this.loadArms();
    let trials = 0;
    let wins = 0;
    let pnl = 0;
    const scope = getMarketPolicy();
    const cToggles = loadScopedContractToggles();
    for (const arm of arms) {
      if (!canLearnMarket(arm.symbol, scope)) continue;
      let cfg: { contractType?: string; entryBucket: number; barrierPct: number; durationSec: number; direction: string };
      try {
        cfg = JSON.parse(arm.config_json);
      } catch {
        continue;
      }
      const keyFirst = String(arm.arm_key ?? '').split('|')[0];
      const ct = cfg.contractType
        ? normalizeContractType(cfg.contractType)
        : ALL_CONTRACT_TYPES.includes(keyFirst as ContractTypeId)
          ? (keyFirst as ContractTypeId)
          : 'NOTOUCH';
      if (!isContractTypeEnabled(ct, cToggles)) continue;
      if (cfg.entryBucket < genome.entryMin || cfg.entryBucket > genome.entryMax) continue;
      if (cfg.barrierPct < genome.barrierPctMin || cfg.barrierPct > genome.barrierPctMax) continue;
      if (cfg.durationSec !== genome.durationSec) continue;
      if (genome.direction !== 'BOTH' && cfg.direction !== genome.direction) continue;
      trials += Number(arm.cf_trials) + Number(arm.pt_trials);
      wins += Number(arm.cf_wins) + Number(arm.pt_wins);
      pnl += Number(arm.pnl);
    }
    const lcb = wilsonLowerBound(wins, trials);
    // Reward realised return per trade (payout-aware), confidence-shrunk for small samples,
    // with the Wilson survival bound as a secondary quality signal.
    const meanReturn = trials > 0 ? pnl / trials : 0;
    const confidence = Math.sqrt(trials / (trials + 60));
    const fitness =
      trials >= 30 ? meanReturn * confidence + 0.15 * (lcb - 0.7) : -0.5;
    return {
      fitness: Number(fitness.toFixed(5)),
      trials,
      wins,
      winRate: trials > 0 ? Number((wins / trials).toFixed(4)) : 0,
    };
  }

  public evolve(generations = 1, populationSize = 24): StrategyRow[] {
    this.init();
    if (!anyContractEnabled(loadScopedContractToggles())) {
      return this.getTop();
    }
    const db = DATA_COLLECTOR.getDb();
    const scope = sqliteScope();
    const populationSql = `SELECT * FROM strategy_genomes WHERE status != ?${scope.sql} ORDER BY fitness DESC LIMIT 60`;
    let existing = db.prepare(populationSql).all('retired', ...scope.params) as Record<string, unknown>[];

    if (existing.length === 0) {
      for (let i = 0; i < populationSize; i++) {
        this.insertGenome(randomGenome(), 0, []);
      }
      existing = db.prepare(populationSql).all('retired', ...scope.params) as Record<string, unknown>[];
    }

    for (let gen = 0; gen < generations; gen++) {
      // Re-score the live population
      const scored: { row: Record<string, unknown>; genome: StrategyGenome; fitness: number; trials: number; wins: number }[] = [];
      for (const row of existing) {
        let genome: StrategyGenome;
        try {
          genome = JSON.parse(String(row.genome_json)) as StrategyGenome;
        } catch {
          continue;
        }
        const result = this.evaluateGenome(genome);
        scored.push({ row, genome, ...result });
        db.prepare(
          'UPDATE strategy_genomes SET fitness = ?, trials = ?, wins = ?, updated_at = ? WHERE id = ?'
        ).run(result.fitness, result.trials, result.wins, Date.now() / 1000, String(row.id));
        DATA_COLLECTOR.mirrorWrite(
          'UPDATE strategy_genomes SET fitness = $1, trials = $2, wins = $3, updated_at = $4 WHERE id = $5',
          [result.fitness, result.trials, result.wins, Date.now() / 1000, String(row.id)]
        );
      }
      scored.sort((a, b) => b.fitness - a.fitness);

      // Promotion / retirement
      for (const s of scored) {
        const currentStatus = String(s.row.status);
        let status = currentStatus;
        if (s.trials >= 200 && s.fitness > 0 && currentStatus !== 'retired') status = 'champion';
        else if (s.trials >= 200 && s.fitness <= -0.05 && currentStatus === 'champion') status = 'retired';
        if (status !== currentStatus) {
          db.prepare('UPDATE strategy_genomes SET status = ? WHERE id = ?').run(status, String(s.row.id));
          DATA_COLLECTOR.mirrorWrite('UPDATE strategy_genomes SET status = $1 WHERE id = $2', [status, String(s.row.id)]);
        }
      }

      const elites = scored.slice(0, Math.max(4, Math.floor(populationSize / 4)));
      const nextGen = (Number(existing[0]?.generation ?? 0) || 0) + 1;
      while (elites.length < populationSize) {
        const parentA = elites[Math.floor(Math.random() * elites.length)];
        const parentB = elites[Math.floor(Math.random() * Math.max(1, elites.length))];
        const child = Math.random() < 0.5 ? mutate(parentA.genome) : crossover(parentA.genome, parentB.genome);
        const result = this.evaluateGenome(child);
        const inserted = this.insertGenome(child, nextGen, [String(parentA.row.id)]);
        db.prepare('UPDATE strategy_genomes SET fitness = ?, trials = ?, wins = ? WHERE id = ?').run(
          result.fitness,
          result.trials,
          result.wins,
          inserted.id
        );
        elites.push({ row: { id: inserted.id }, genome: child, fitness: result.fitness, trials: result.trials, wins: result.wins });
      }
      existing = db.prepare(populationSql).all('retired', ...scope.params) as Record<string, unknown>[];
    }

    return this.getTop();
  }

  private insertGenome(genome: StrategyGenome, generation: number, parents: string[]): StrategyRow {
    const id = `st_${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now() / 1000;
    const account = writeAccount();
    const fitness = this.evaluateGenome(genome);
    DATA_COLLECTOR.getDb()
      .prepare(
        `INSERT INTO strategy_genomes (
           id, account, genome_json, generation, fitness, trials, wins, status, parents_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'candidate', ?, ?, ?)`
      )
      .run(
        id,
        account,
        JSON.stringify(genome),
        generation,
        fitness.fitness,
        fitness.trials,
        fitness.wins,
        JSON.stringify(parents),
        now,
        now
      );
    DATA_COLLECTOR.mirrorWrite(
      `INSERT INTO strategy_genomes (
         id, account, genome_json, generation, fitness, trials, wins, status, parents_json, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'candidate', $8, $9, $10)`,
      [id, account, JSON.stringify(genome), generation, fitness.fitness, fitness.trials, fitness.wins, JSON.stringify(parents), now, now]
    );
    return {
      id,
      genome,
      generation,
      fitness: fitness.fitness,
      trials: fitness.trials,
      wins: fitness.wins,
      winRate: fitness.winRate,
      status: 'candidate',
      parents,
      createdAt: now,
      updatedAt: now,
    };
  }

  public getTop(limit = 10): StrategyRow[] {
    this.init();
    const scope = sqliteScope();
    const rows = DATA_COLLECTOR.getDb()
      .prepare(`SELECT * FROM strategy_genomes WHERE 1 = 1${scope.sql} ORDER BY fitness DESC LIMIT ?`)
      .all(...scope.params, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      genome: JSON.parse(String(r.genome_json)) as StrategyGenome,
      generation: Number(r.generation),
      fitness: Number(r.fitness),
      trials: Number(r.trials),
      wins: Number(r.wins),
      winRate: Number(r.trials) > 0 ? Number((Number(r.wins) / Number(r.trials)).toFixed(4)) : 0,
      status: String(r.status) as StrategyRow['status'],
      parents: r.parents_json ? (JSON.parse(String(r.parents_json)) as string[]) : [],
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));
  }

  /** Best champion genome, used to bias the shadow swarm toward validated configs. */
  public getChampion(): StrategyRow | null {
    this.init();
    const scope = sqliteScope();
    const row = DATA_COLLECTOR.getDb()
      .prepare(`SELECT * FROM strategy_genomes WHERE status = 'champion'${scope.sql} ORDER BY fitness DESC LIMIT 1`)
      .get(...scope.params) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      genome: JSON.parse(String(row.genome_json)) as StrategyGenome,
      generation: Number(row.generation),
      fitness: Number(row.fitness),
      trials: Number(row.trials),
      wins: Number(row.wins),
      winRate: Number(row.trials) > 0 ? Number((Number(row.wins) / Number(row.trials)).toFixed(4)) : 0,
      status: 'champion',
      parents: row.parents_json ? (JSON.parse(String(row.parents_json)) as string[]) : [],
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  public getSummary(): { account: string; top: StrategyRow[]; champion: StrategyRow | null; population: number } {
    this.init();
    const scope = sqliteScope();
    const population = (
      DATA_COLLECTOR.getDb()
        .prepare(`SELECT COUNT(*) AS c FROM strategy_genomes WHERE 1 = 1${scope.sql}`)
        .get(...scope.params) as { c: number }
    ).c;
    return { account: writeAccount(), top: this.getTop(), champion: this.getChampion(), population: Number(population) };
  }
}

export const STRATEGY_DISCOVERY = new StrategyDiscovery();
