import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Pool } from 'pg';

export interface DbCounts {
  windows: number;
  ticks: number;
  matrixSnapshots: number;
  postMortems: number;
}

export interface PendingTickRow {
  windowId: number;
  symbol: string;
  epoch: number;
  quote: number;
  elapsedSec: number;
}

export interface PendingWindowSummary {
  windowId: number;
  symbol: string;
  reconHigh: number;
  reconLow: number;
  reconRange: number;
  reconSigmaPerSqrtS: number;
  last3mSigmaPerSqrtS: number;
  volRatio: number;
  hurstExponent: number;
}

export class SyndicateDataCollector {
  private db: DatabaseSync;
  private pgPool: Pool | null = null;
  private pgReady = false;
  private initPromise: Promise<void> | null = null;
  private remoteCounts: DbCounts | null = null;
  private pendingTicks: PendingTickRow[] = [];
  private pendingWindows = new Map<string, PendingWindowSummary>();
  private flushTimer: NodeJS.Timeout | null = null;
  private retentionTimer: NodeJS.Timeout | null = null;

  constructor(dbPath = process.env.DATABASE_PATH || './data/notouch_syndicate.db') {
    const resolved = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    this.db = new DatabaseSync(resolved);
    this.initializeSqlite();

    const pgUrl = (process.env.DATABASE_URL || '').trim();
    if (pgUrl && /^postgres(ql)?:\/\//i.test(pgUrl)) {
      const isLocal = /localhost|127\.0\.0\.1/i.test(pgUrl);
      this.pgPool = new Pool({
        connectionString: pgUrl,
        max: 5,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 10_000,
        ssl: isLocal ? false : { rejectUnauthorized: false },
      });
      this.pgPool.on('error', (err) => {
        console.error('[Neon/PG Pool] Background client error:', err.message);
      });
    }

    this.flushTimer = setInterval(() => {
      this.flushBuffers();
    }, 1000);
    this.flushTimer.unref();

    this.retentionTimer = setInterval(() => {
      this.pruneOldData(24 * 3600);
    }, 30 * 60 * 1000);
    this.retentionTimer.unref();
  }

  private initializeSqlite(): void {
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

      CREATE TABLE IF NOT EXISTS system_settings (
        setting_key TEXT PRIMARY KEY,
        setting_json TEXT NOT NULL,
        updated_at REAL NOT NULL
      );
    `);
  }

  public async init(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.initPostgresAndHydrate();
    return this.initPromise;
  }

  private async initPostgresAndHydrate(): Promise<void> {
    if (!this.pgPool) return;
    try {
      await this.pgPool.query(`
        CREATE TABLE IF NOT EXISTS windows (
          window_id BIGINT NOT NULL,
          symbol TEXT NOT NULL,
          start_ts BIGINT NOT NULL,
          end_ts BIGINT NOT NULL,
          recon_high DOUBLE PRECISION,
          recon_low DOUBLE PRECISION,
          recon_range DOUBLE PRECISION,
          recon_sigma DOUBLE PRECISION,
          last3m_sigma DOUBLE PRECISION,
          vol_ratio DOUBLE PRECISION,
          hurst DOUBLE PRECISION,
          summary_json TEXT,
          PRIMARY KEY (window_id, symbol)
        );

        CREATE TABLE IF NOT EXISTS ticks (
          id BIGSERIAL PRIMARY KEY,
          window_id BIGINT NOT NULL,
          symbol TEXT NOT NULL,
          epoch DOUBLE PRECISION NOT NULL,
          quote DOUBLE PRECISION NOT NULL,
          elapsed_sec DOUBLE PRECISION NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ticks_win_sym ON ticks (window_id, symbol, epoch);

        CREATE TABLE IF NOT EXISTS matrix_snapshots (
          id BIGSERIAL PRIMARY KEY,
          window_id BIGINT NOT NULL,
          symbol TEXT NOT NULL,
          elapsed_sec DOUBLE PRECISION NOT NULL,
          duration_str TEXT NOT NULL,
          duration_sec DOUBLE PRECISION NOT NULL,
          barrier TEXT NOT NULL,
          direction TEXT NOT NULL,
          spot DOUBLE PRECISION NOT NULL,
          ask_price DOUBLE PRECISION NOT NULL,
          payout DOUBLE PRECISION NOT NULL,
          yield_pct DOUBLE PRECISION NOT NULL,
          fpt_prob DOUBLE PRECISION NOT NULL,
          posterior_prob DOUBLE PRECISION NOT NULL,
          ev_pct DOUBLE PRECISION NOT NULL,
          was_traded INTEGER NOT NULL DEFAULT 0,
          context_json TEXT
        );

        CREATE TABLE IF NOT EXISTS post_mortems (
          id BIGSERIAL PRIMARY KEY,
          window_id BIGINT NOT NULL,
          symbol TEXT NOT NULL,
          traded_contract_id BIGINT,
          best_counterfactual_cell TEXT,
          best_counterfactual_ev DOUBLE PRECISION,
          counterfactual_evaluated INTEGER NOT NULL DEFAULT 0,
          counterfactual_wins INTEGER NOT NULL DEFAULT 0,
          lesson_summary TEXT NOT NULL,
          created_at DOUBLE PRECISION NOT NULL
        );

        CREATE TABLE IF NOT EXISTS beta_priors (
          bucket_key TEXT PRIMARY KEY,
          alpha DOUBLE PRECISION NOT NULL,
          beta DOUBLE PRECISION NOT NULL,
          samples INTEGER NOT NULL,
          updated_at DOUBLE PRECISION NOT NULL
        );

        CREATE TABLE IF NOT EXISTS agent_weights (
          agent_id INTEGER PRIMARY KEY,
          agent_name TEXT NOT NULL,
          weight DOUBLE PRECISION NOT NULL,
          evaluations INTEGER NOT NULL DEFAULT 0,
          updated_at DOUBLE PRECISION NOT NULL
        );

        CREATE TABLE IF NOT EXISTS system_settings (
          setting_key TEXT PRIMARY KEY,
          setting_json TEXT NOT NULL,
          updated_at DOUBLE PRECISION NOT NULL
        );
      `);

      // Hydrate beta priors from Neon into local SQLite
      const priors = await this.pgPool.query<{
        bucket_key: string;
        alpha: number;
        beta: number;
        samples: number;
        updated_at: number;
      }>('SELECT bucket_key, alpha, beta, samples, updated_at FROM beta_priors');
      const upsertPrior = this.db.prepare(`
        INSERT INTO beta_priors (bucket_key, alpha, beta, samples, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(bucket_key) DO UPDATE SET
          alpha = excluded.alpha,
          beta = excluded.beta,
          samples = excluded.samples,
          updated_at = excluded.updated_at
      `);
      for (const r of priors.rows) {
        upsertPrior.run(r.bucket_key, Number(r.alpha), Number(r.beta), Number(r.samples), Number(r.updated_at));
      }

      // Hydrate agent weights
      const weights = await this.pgPool.query<{
        agent_id: number;
        agent_name: string;
        weight: number;
        evaluations: number;
        updated_at: number;
      }>('SELECT agent_id, agent_name, weight, evaluations, updated_at FROM agent_weights');
      const upsertWeight = this.db.prepare(`
        INSERT INTO agent_weights (agent_id, agent_name, weight, evaluations, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(agent_id) DO UPDATE SET
          agent_name = excluded.agent_name,
          weight = excluded.weight,
          evaluations = excluded.evaluations,
          updated_at = excluded.updated_at
      `);
      for (const w of weights.rows) {
        upsertWeight.run(Number(w.agent_id), w.agent_name, Number(w.weight), Number(w.evaluations), Number(w.updated_at));
      }

      // Hydrate saved strict settings (stake / max open positions) — newest write wins
      const settings = await this.pgPool.query<{
        setting_key: string;
        setting_json: string;
        updated_at: number;
      }>('SELECT setting_key, setting_json, updated_at FROM system_settings');
      const upsertSetting = this.db.prepare(`
        INSERT INTO system_settings (setting_key, setting_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO UPDATE SET
          setting_json = excluded.setting_json,
          updated_at = excluded.updated_at
        WHERE excluded.updated_at > system_settings.updated_at
      `);
      for (const s of settings.rows) {
        upsertSetting.run(s.setting_key, s.setting_json, Number(s.updated_at));
      }

      // Hydrate recent post-mortems if SQLite is empty
      const localPmCount = (this.db.prepare('SELECT COUNT(*) AS c FROM post_mortems').get() as { c: number }).c;
      if (localPmCount === 0) {
        const pms = await this.pgPool.query<{
          window_id: string | number;
          symbol: string;
          traded_contract_id: string | number | null;
          best_counterfactual_cell: string | null;
          best_counterfactual_ev: number | null;
          counterfactual_evaluated: number;
          counterfactual_wins: number;
          lesson_summary: string;
          created_at: number;
        }>('SELECT window_id, symbol, traded_contract_id, best_counterfactual_cell, best_counterfactual_ev, counterfactual_evaluated, counterfactual_wins, lesson_summary, created_at FROM post_mortems ORDER BY id DESC LIMIT 25');
        const insertPm = this.db.prepare(`
          INSERT INTO post_mortems (
            window_id, symbol, traded_contract_id, best_counterfactual_cell,
            best_counterfactual_ev, counterfactual_evaluated, counterfactual_wins,
            lesson_summary, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const pm of [...pms.rows].reverse()) {
          insertPm.run(
            Number(pm.window_id),
            pm.symbol,
            pm.traded_contract_id !== null ? Number(pm.traded_contract_id) : null,
            pm.best_counterfactual_cell,
            pm.best_counterfactual_ev,
            Number(pm.counterfactual_evaluated),
            Number(pm.counterfactual_wins),
            pm.lesson_summary,
            Number(pm.created_at)
          );
        }
      }

      // Refresh total Neon row counts
      const [wRes, tRes, mRes, pRes] = await Promise.all([
        this.pgPool.query<{ c: string }>('SELECT COUNT(*)::text AS c FROM windows'),
        this.pgPool.query<{ c: string }>('SELECT COUNT(*)::text AS c FROM ticks'),
        this.pgPool.query<{ c: string }>('SELECT COUNT(*)::text AS c FROM matrix_snapshots'),
        this.pgPool.query<{ c: string }>('SELECT COUNT(*)::text AS c FROM post_mortems'),
      ]);
      this.remoteCounts = {
        windows: Number(wRes.rows[0]?.c || 0),
        ticks: Number(tRes.rows[0]?.c || 0),
        matrixSnapshots: Number(mRes.rows[0]?.c || 0),
        postMortems: Number(pRes.rows[0]?.c || 0),
      };

      this.pgReady = true;
      console.log('[SyndicateDataCollector] Connected to Neon PostgreSQL & hydrated brain priors.');
    } catch (err) {
      this.pgReady = false;
      console.error('[SyndicateDataCollector] Neon PostgreSQL initialization failed, falling back to local SQLite:', err instanceof Error ? err.message : err);
    }
  }

  public isPostgresActive(): boolean {
    return this.pgReady && this.pgPool !== null;
  }

  /** Shared SQLite handle for the learning-stack tables (ledger, lab, lessons, patterns). */
  public getDb(): DatabaseSync {
    return this.db;
  }

  /** Postgres pool when the cloud database is configured and healthy. */
  public getPgPoolIfReady(): Pool | null {
    return this.isPostgresActive() ? this.pgPool : null;
  }

  /** Mirror a hand-written statement to Postgres (same contract as internal mirror writes). */
  public mirrorWrite(text: string, values: unknown[]): void {
    this.mirrorQuery(text, values);
  }

  /** Latest stored recon summary for a closed window (used by the matrix lab). */
  public getWindowSummary(windowId: number, symbol: string): Record<string, unknown> | null {
    const row = this.db
      .prepare('SELECT * FROM windows WHERE window_id = ? AND symbol = ?')
      .get(windowId, symbol) as Record<string, unknown> | undefined;
    return row ?? null;
  }

  public getStorageMode(): 'neon-postgres' | 'sqlite-local' {
    return this.isPostgresActive() ? 'neon-postgres' : 'sqlite-local';
  }

  private mirrorQuery(text: string, values: unknown[]): void {
    if (!this.pgPool || !this.pgReady) return;
    void this.pgPool.query(text, values).catch((err) => {
      console.error('[Neon Mirror Write Error]', err instanceof Error ? err.message : err);
    });
  }

  public recordTick(windowId: number, symbol: string, epoch: number, quote: number, elapsedSec: number): void {
    this.pendingTicks.push({ windowId, symbol, epoch, quote, elapsedSec });
    if (this.pendingTicks.length >= 200) {
      this.flushBuffers();
    }
  }

  public upsertWindowSummary(summary: PendingWindowSummary): void {
    this.pendingWindows.set(`${summary.windowId}:${summary.symbol}`, summary);
  }

  public flushBuffers(): void {
    if (this.pendingTicks.length === 0 && this.pendingWindows.size === 0) return;

    const ticksToWrite = this.pendingTicks;
    this.pendingTicks = [];
    const windowsToWrite = Array.from(this.pendingWindows.values());
    this.pendingWindows.clear();

    if (ticksToWrite.length > 0) {
      try {
        const insertTick = this.db.prepare(
          'INSERT INTO ticks (window_id, symbol, epoch, quote, elapsed_sec) VALUES (?, ?, ?, ?, ?)'
        );
        this.db.exec('BEGIN');
        for (const t of ticksToWrite) {
          insertTick.run(t.windowId, t.symbol, t.epoch, t.quote, t.elapsedSec);
        }
        this.db.exec('COMMIT');
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        console.error('[DataCollector] SQLite tick batch flush failed:', err instanceof Error ? err.message : err);
      }

      if (this.pgReady && this.pgPool) {
        if (this.remoteCounts) this.remoteCounts.ticks += ticksToWrite.length;
        const winIds: number[] = [];
        const syms: string[] = [];
        const epochs: number[] = [];
        const quotes: number[] = [];
        const elapseds: number[] = [];
        for (const t of ticksToWrite) {
          winIds.push(t.windowId);
          syms.push(t.symbol);
          epochs.push(t.epoch);
          quotes.push(t.quote);
          elapseds.push(t.elapsedSec);
        }
        this.mirrorQuery(
          `INSERT INTO ticks (window_id, symbol, epoch, quote, elapsed_sec)
           SELECT * FROM UNNEST($1::bigint[], $2::text[], $3::double precision[], $4::double precision[], $5::double precision[])`,
          [winIds, syms, epochs, quotes, elapseds]
        );
      }
    }

    if (windowsToWrite.length > 0) {
      try {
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
        this.db.exec('BEGIN');
        for (const summary of windowsToWrite) {
          const summaryJson = JSON.stringify(summary);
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
            summaryJson
          );
        }
        this.db.exec('COMMIT');
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        console.error('[DataCollector] SQLite window batch flush failed:', err instanceof Error ? err.message : err);
      }

      if (this.pgReady) {
        for (const summary of windowsToWrite) {
          const summaryJson = JSON.stringify(summary);
          this.mirrorQuery(
            `INSERT INTO windows (
              window_id, symbol, start_ts, end_ts, recon_high, recon_low,
              recon_range, recon_sigma, last3m_sigma, vol_ratio, hurst, summary_json
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
            ON CONFLICT (window_id, symbol) DO UPDATE SET
              recon_high = EXCLUDED.recon_high,
              recon_low = EXCLUDED.recon_low,
              recon_range = EXCLUDED.recon_range,
              recon_sigma = EXCLUDED.recon_sigma,
              last3m_sigma = EXCLUDED.last3m_sigma,
              vol_ratio = EXCLUDED.vol_ratio,
              hurst = EXCLUDED.hurst,
              summary_json = EXCLUDED.summary_json`,
            [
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
              summaryJson,
            ]
          );
        }
      }
    }
  }

  public pruneOldData(maxAgeSec = 24 * 3600): void {
    const cutoffWindow = Math.floor(Date.now() / 1000) - maxAgeSec;
    try {
      this.db.prepare('DELETE FROM ticks WHERE window_id < ?').run(cutoffWindow);
      this.db.prepare('DELETE FROM matrix_snapshots WHERE window_id < ?').run(cutoffWindow);
    } catch (err) {
      console.error('[DataCollector] Retention prune failed:', err instanceof Error ? err.message : err);
    }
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
    const contextJson = JSON.stringify(params.context);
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
      contextJson
    );

    if (this.pgReady) {
      if (this.remoteCounts) this.remoteCounts.matrixSnapshots += 1;
      this.mirrorQuery(
        `INSERT INTO matrix_snapshots (
          window_id, symbol, elapsed_sec, duration_str, duration_sec, barrier,
          direction, spot, ask_price, payout, yield_pct, fpt_prob,
          posterior_prob, ev_pct, was_traded, context_json
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
        [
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
          contextJson,
        ]
      );
    }
  }

  public async syncWindowFromPostgres(windowId: number, symbol: string): Promise<void> {
    if (!this.pgPool || !this.pgReady) return;
    const localTickCount = (
      this.db
        .prepare('SELECT COUNT(*) AS c FROM ticks WHERE window_id = ? AND symbol = ?')
        .get(windowId, symbol) as { c: number }
    ).c;

    if (localTickCount === 0) {
      const pgTicks = await this.pgPool.query<{ epoch: number; quote: number; elapsed_sec: number }>(
        'SELECT epoch, quote, elapsed_sec FROM ticks WHERE window_id = $1 AND symbol = $2 ORDER BY epoch ASC',
        [windowId, symbol]
      );
      const insertTick = this.db.prepare(
        'INSERT INTO ticks (window_id, symbol, epoch, quote, elapsed_sec) VALUES (?, ?, ?, ?, ?)'
      );
      for (const t of pgTicks.rows) {
        insertTick.run(windowId, symbol, Number(t.epoch), Number(t.quote), Number(t.elapsed_sec));
      }
    }

    const localSnapCount = (
      this.db
        .prepare('SELECT COUNT(*) AS c FROM matrix_snapshots WHERE window_id = ? AND symbol = ?')
        .get(windowId, symbol) as { c: number }
    ).c;

    if (localSnapCount === 0) {
      const pgSnaps = await this.pgPool.query<Record<string, unknown>>(
        'SELECT elapsed_sec, duration_str, duration_sec, barrier, direction, spot, ask_price, payout, yield_pct, fpt_prob, posterior_prob, ev_pct, was_traded, context_json FROM matrix_snapshots WHERE window_id = $1 AND symbol = $2 ORDER BY elapsed_sec ASC',
        [windowId, symbol]
      );
      const insertSnap = this.db.prepare(`
        INSERT INTO matrix_snapshots (
          window_id, symbol, elapsed_sec, duration_str, duration_sec, barrier,
          direction, spot, ask_price, payout, yield_pct, fpt_prob,
          posterior_prob, ev_pct, was_traded, context_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const s of pgSnaps.rows) {
        insertSnap.run(
          windowId,
          symbol,
          Number(s.elapsed_sec),
          String(s.duration_str),
          Number(s.duration_sec),
          String(s.barrier),
          String(s.direction),
          Number(s.spot),
          Number(s.ask_price),
          Number(s.payout),
          Number(s.yield_pct),
          Number(s.fpt_prob),
          Number(s.posterior_prob),
          Number(s.ev_pct),
          Number(s.was_traded ?? 0),
          s.context_json ? String(s.context_json) : null
        );
      }
    }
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
    const now = Date.now() / 1000;
    const stmt = this.db.prepare(`
      INSERT INTO beta_priors (bucket_key, alpha, beta, samples, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(bucket_key) DO UPDATE SET
        alpha = excluded.alpha,
        beta = excluded.beta,
        samples = excluded.samples,
        updated_at = excluded.updated_at
    `);
    stmt.run(bucketKey, alpha, beta, samples, now);

    this.mirrorQuery(
      `INSERT INTO beta_priors (bucket_key, alpha, beta, samples, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (bucket_key) DO UPDATE SET
         alpha = EXCLUDED.alpha,
         beta = EXCLUDED.beta,
         samples = EXCLUDED.samples,
         updated_at = EXCLUDED.updated_at`,
      [bucketKey, alpha, beta, samples, now]
    );
  }

  public loadAllBetaPriors(): { bucket_key: string; alpha: number; beta: number; samples: number }[] {
    return this.db.prepare('SELECT bucket_key, alpha, beta, samples FROM beta_priors').all() as {
      bucket_key: string;
      alpha: number;
      beta: number;
      samples: number;
    }[];
  }

  public saveAgentWeight(agentId: number, agentName: string, weight: number, evaluations = 1): void {
    const now = Date.now() / 1000;
    this.db
      .prepare(
        `INSERT INTO agent_weights (agent_id, agent_name, weight, evaluations, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           agent_name = excluded.agent_name,
           weight = excluded.weight,
           evaluations = agent_weights.evaluations + excluded.evaluations,
           updated_at = excluded.updated_at`
      )
      .run(agentId, agentName, weight, evaluations, now);

    this.mirrorQuery(
      `INSERT INTO agent_weights (agent_id, agent_name, weight, evaluations, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (agent_id) DO UPDATE SET
         agent_name = EXCLUDED.agent_name,
         weight = EXCLUDED.weight,
         evaluations = agent_weights.evaluations + EXCLUDED.evaluations,
         updated_at = EXCLUDED.updated_at`,
      [agentId, agentName, weight, evaluations, now]
    );
  }

  public loadAllAgentWeights(): { agent_id: number; agent_name: string; weight: number }[] {
    return this.db
      .prepare('SELECT agent_id, agent_name, weight FROM agent_weights ORDER BY agent_id ASC')
      .all() as { agent_id: number; agent_name: string; weight: number }[];
  }

  public saveSystemSetting(key: string, value: unknown): void {
    const json = JSON.stringify(value);
    const now = Date.now() / 1000;
    this.db
      .prepare(
        `INSERT INTO system_settings (setting_key, setting_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(setting_key) DO UPDATE SET
           setting_json = excluded.setting_json,
           updated_at = excluded.updated_at`
      )
      .run(key, json, now);

    this.mirrorQuery(
      `INSERT INTO system_settings (setting_key, setting_json, updated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (setting_key) DO UPDATE SET
         setting_json = EXCLUDED.setting_json,
         updated_at = EXCLUDED.updated_at`,
      [key, json, now]
    );
  }

  public loadSystemSetting<T>(key: string): T | null {
    const row = this.db.prepare('SELECT setting_json FROM system_settings WHERE setting_key = ?').get(key) as
      | { setting_json: string }
      | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.setting_json) as T;
    } catch {
      return null;
    }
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
    const now = Date.now() / 1000;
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
      now
    );

    if (this.pgReady) {
      if (this.remoteCounts) this.remoteCounts.postMortems += 1;
      this.mirrorQuery(
        `INSERT INTO post_mortems (
          window_id, symbol, traded_contract_id, best_counterfactual_cell,
          best_counterfactual_ev, counterfactual_evaluated, counterfactual_wins,
          lesson_summary, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          pm.windowId,
          pm.symbol,
          pm.tradedContractId ?? null,
          pm.bestCounterfactualCell ?? null,
          pm.bestCounterfactualEv ?? 0,
          pm.counterfactualEvaluated,
          pm.counterfactualWins,
          pm.lessonSummary,
          now,
        ]
      );
    }
  }

  public getRecentPostMortems(limit = 15): Record<string, unknown>[] {
    return this.db
      .prepare('SELECT * FROM post_mortems ORDER BY id DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
  }

  public getCounts(): DbCounts {
    const w = (this.db.prepare('SELECT COUNT(*) AS c FROM windows').get() as { c: number }).c;
    const t = (this.db.prepare('SELECT COUNT(*) AS c FROM ticks').get() as { c: number }).c;
    const m = (this.db.prepare('SELECT COUNT(*) AS c FROM matrix_snapshots').get() as { c: number }).c;
    const p = (this.db.prepare('SELECT COUNT(*) AS c FROM post_mortems').get() as { c: number }).c;
    if (this.remoteCounts && this.pgReady) {
      return {
        windows: Math.max(w, this.remoteCounts.windows),
        ticks: Math.max(t, this.remoteCounts.ticks),
        matrixSnapshots: Math.max(m, this.remoteCounts.matrixSnapshots),
        postMortems: Math.max(p, this.remoteCounts.postMortems),
      };
    }
    return { windows: w, ticks: t, matrixSnapshots: m, postMortems: p };
  }
}

export const DATA_COLLECTOR = new SyndicateDataCollector();
