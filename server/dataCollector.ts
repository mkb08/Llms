import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class SyndicateDataCollector {
  private db: DatabaseSync;

  constructor(dbPath = process.env.DATABASE_PATH || './data/notouch_syndicate.db') {
    const resolved = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    this.db = new DatabaseSync(resolved);
    this.initialize();
  }

  private initialize(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;

      CREATE TABLE IF NOT EXISTS windows (
        window_id INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        start_ts INTEGER NOT NULL,
        end_ts INTEGER NOT NULL,
        recon_high REAL,
        recon_low REAL,
        recon_range REAL,
        recon_sigma REAL,
        last3m_sigma REAL,
        vol_ratio REAL,
        hurst REAL,
        summary_json TEXT,
        PRIMARY KEY (window_id, symbol)
      );

      CREATE TABLE IF NOT EXISTS ticks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        window_id INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        epoch REAL NOT NULL,
        quote REAL NOT NULL,
        elapsed_sec REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ticks_win_sym ON ticks (window_id, symbol, epoch);

      CREATE TABLE IF NOT EXISTS matrix_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        window_id INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        elapsed_sec REAL NOT NULL,
        duration_str TEXT NOT NULL,
        duration_sec REAL NOT NULL,
        barrier TEXT NOT NULL,
        direction TEXT NOT NULL,
        spot REAL NOT NULL,
        ask_price REAL NOT NULL,
        payout REAL NOT NULL,
        yield_pct REAL NOT NULL,
        fpt_prob REAL NOT NULL,
        posterior_prob REAL NOT NULL,
        ev_pct REAL NOT NULL,
        was_traded INTEGER NOT NULL DEFAULT 0,
        context_json TEXT
      );

      CREATE TABLE IF NOT EXISTS post_mortems (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        window_id INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        traded_contract_id INTEGER,
        best_counterfactual_cell TEXT,
        best_counterfactual_ev REAL,
        counterfactual_evaluated INTEGER NOT NULL DEFAULT 0,
        counterfactual_wins INTEGER NOT NULL DEFAULT 0,
        lesson_summary TEXT NOT NULL,
        created_at REAL NOT NULL
      );

      CREATE TABLE IF NOT EXISTS beta_priors (
        bucket_key TEXT PRIMARY KEY,
        alpha REAL NOT NULL,
        beta REAL NOT NULL,
        samples INTEGER NOT NULL,
        updated_at REAL NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_weights (
        agent_id INTEGER PRIMARY KEY,
        agent_name TEXT NOT NULL,
        weight REAL NOT NULL,
        evaluations INTEGER NOT NULL DEFAULT 0,
        updated_at REAL NOT NULL
      );
    `);
  }

  public recordTick(windowId: number, symbol: string, epoch: number, quote: number, elapsedSec: number): void {
    const stmt = this.db.prepare(
      'INSERT INTO ticks (window_id, symbol, epoch, quote, elapsed_sec) VALUES (?, ?, ?, ?, ?)'
    );
    stmt.run(windowId, symbol, epoch, quote, elapsedSec);
  }

  public upsertWindowSummary(summary: {
    windowId: number;
    symbol: string;
    reconHigh: number;
    reconLow: number;
    reconRange: number;
    reconSigmaPerSqrtS: number;
    last3mSigmaPerSqrtS: number;
    volRatio: number;
    hurstExponent: number;
  }): void {
    const stmt = this.db.prepare(`
      INSERT INTO windows (
        window_id, symbol, start_ts, end_ts, recon_high, recon_low,
        recon_range, recon_sigma, last3m_sigma, vol_ratio, hurst, summary_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(window_id, symbol) DO UPDATE SET
        recon_high = excluded.recon_high,
        recon_low = excluded.recon_low,
        recon_range = excluded.recon_range,
        recon_sigma = excluded.recon_sigma,
        last3m_sigma = excluded.last3m_sigma,
        vol_ratio = excluded.vol_ratio,
        hurst = excluded.hurst,
        summary_json = excluded.summary_json
    `);
    stmt.run(
      summary.windowId,
      summary.symbol,
      summary.windowId,
      summary.windowId + 300,
      summary.reconHigh,
      summary.reconLow,
      summary.reconRange,
      summary.reconSigmaPerSqrtS,
      summary.last3mSigmaPerSqrtS,
      summary.volRatio,
      summary.hurstExponent,
      JSON.stringify(summary)
    );
  }

  public recordMatrixSnapshot(params: {
    windowId: number;
    symbol: string;
    elapsedSec: number;
    durationStr: string;
    durationSec: number;
    barrier: string;
    direction: string;
    spot: number;
    askPrice: number;
    payout: number;
    yieldPct: number;
    fptProb: number;
    posteriorProb: number;
    evPct: number;
    wasTraded?: number;
    context: Record<string, number>;
  }): void {
    const stmt = this.db.prepare(`
      INSERT INTO matrix_snapshots (
        window_id, symbol, elapsed_sec, duration_str, duration_sec, barrier,
        direction, spot, ask_price, payout, yield_pct, fpt_prob,
        posterior_prob, ev_pct, was_traded, context_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      params.windowId,
      params.symbol,
      params.elapsedSec,
      params.durationStr,
      params.durationSec,
      params.barrier,
      params.direction,
      params.spot,
      params.askPrice,
      params.payout,
      params.yieldPct,
      params.fptProb,
      params.posteriorProb,
      params.evPct,
      params.wasTraded ?? 0,
      JSON.stringify(params.context)
    );
  }

  public getTicksForWindow(windowId: number, symbol: string): { epoch: number; quote: number; elapsed_sec: number }[] {
    const stmt = this.db.prepare(
      'SELECT epoch, quote, elapsed_sec FROM ticks WHERE window_id = ? AND symbol = ? ORDER BY epoch ASC'
    );
    return stmt.all(windowId, symbol) as { epoch: number; quote: number; elapsed_sec: number }[];
  }

  public getMatrixSnapshots(windowId: number, symbol: string): Record<string, unknown>[] {
    const stmt = this.db.prepare(
      'SELECT * FROM matrix_snapshots WHERE window_id = ? AND symbol = ? ORDER BY elapsed_sec ASC'
    );
    return stmt.all(windowId, symbol) as Record<string, unknown>[];
  }

  public saveBetaPrior(bucketKey: string, alpha: number, beta: number, samples: number): void {
    const stmt = this.db.prepare(`
      INSERT INTO beta_priors (bucket_key, alpha, beta, samples, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(bucket_key) DO UPDATE SET
        alpha = excluded.alpha,
        beta = excluded.beta,
        samples = excluded.samples,
        updated_at = excluded.updated_at
    `);
    stmt.run(bucketKey, alpha, beta, samples, Date.now() / 1000);
  }

  public loadAllBetaPriors(): { bucket_key: string; alpha: number; beta: number; samples: number }[] {
    return this.db.prepare('SELECT bucket_key, alpha, beta, samples FROM beta_priors').all() as {
      bucket_key: string;
      alpha: number;
      beta: number;
      samples: number;
    }[];
  }

  public recordPostMortem(pm: {
    windowId: number;
    symbol: string;
    tradedContractId?: number | null;
    bestCounterfactualCell?: string | null;
    bestCounterfactualEv?: number | null;
    counterfactualEvaluated: number;
    counterfactualWins: number;
    lessonSummary: string;
  }): void {
    const stmt = this.db.prepare(`
      INSERT INTO post_mortems (
        window_id, symbol, traded_contract_id, best_counterfactual_cell,
        best_counterfactual_ev, counterfactual_evaluated, counterfactual_wins,
        lesson_summary, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      pm.windowId,
      pm.symbol,
      pm.tradedContractId ?? null,
      pm.bestCounterfactualCell ?? null,
      pm.bestCounterfactualEv ?? 0,
      pm.counterfactualEvaluated,
      pm.counterfactualWins,
      pm.lessonSummary,
      Date.now() / 1000
    );
  }

  public getRecentPostMortems(limit = 15): Record<string, unknown>[] {
    return this.db
      .prepare('SELECT * FROM post_mortems ORDER BY id DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
  }

  public getCounts(): { windows: number; ticks: number; matrixSnapshots: number; postMortems: number } {
    const w = (this.db.prepare('SELECT COUNT(*) AS c FROM windows').get() as { c: number }).c;
    const t = (this.db.prepare('SELECT COUNT(*) AS c FROM ticks').get() as { c: number }).c;
    const m = (this.db.prepare('SELECT COUNT(*) AS c FROM matrix_snapshots').get() as { c: number }).c;
    const p = (this.db.prepare('SELECT COUNT(*) AS c FROM post_mortems').get() as { c: number }).c;
    return { windows: w, ticks: t, matrixSnapshots: m, postMortems: p };
  }
}

export const DATA_COLLECTOR = new SyndicateDataCollector();
