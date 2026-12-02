import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Pool } from 'pg';
import { currentAccount, sqliteScope, writeAccount } from './accountScope.ts';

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
  private lastRestoreResults: { table: string; rows: number }[] | null = null;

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
    try {
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    } catch {
      try {
        this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = DELETE;');
      } catch {
        // Proceed with default journal mode
      }
    }
    this.db.exec(`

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
        account TEXT NOT NULL DEFAULT '__system__',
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
      -- idx_post_mortems_account is created by the learning-schema migration
      -- (server/memoryStore.ts) once the account column is guaranteed to exist.

      CREATE TABLE IF NOT EXISTS beta_priors (
        account TEXT NOT NULL DEFAULT '__system__',
        bucket_key TEXT NOT NULL,
        alpha REAL NOT NULL,
        beta REAL NOT NULL,
        samples INTEGER NOT NULL,
        updated_at REAL NOT NULL,
        PRIMARY KEY (account, bucket_key)
      );

      CREATE TABLE IF NOT EXISTS agent_weights (
        account TEXT NOT NULL DEFAULT '__system__',
        agent_id INTEGER NOT NULL,
        agent_name TEXT NOT NULL,
        weight REAL NOT NULL,
        evaluations INTEGER NOT NULL DEFAULT 0,
        updated_at REAL NOT NULL,
        PRIMARY KEY (account, agent_id)
      );

      CREATE TABLE IF NOT EXISTS system_settings (
        account TEXT NOT NULL DEFAULT '__system__',
        setting_key TEXT NOT NULL,
        setting_json TEXT NOT NULL,
        updated_at REAL NOT NULL,
        PRIMARY KEY (account, setting_key)
      );
    `);
  }

  public async init(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.initPostgresAndHydrate();
    return this.initPromise;
  }

  private async initPostgresAndHydrate(): Promise<void> {
    // Local schema migration first (also runs when no cloud database is configured).
    try {
      const { migrateSqliteLearningSchema } = await import('./memoryStore.ts');
      migrateSqliteLearningSchema();
    } catch (err) {
      console.error('[SyndicateDataCollector] Local learning-schema migration failed:', err instanceof Error ? err.message : err);
    }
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
          account TEXT NOT NULL DEFAULT '__system__',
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
        -- idx_post_mortems_account is created by the learning-schema migration.

        CREATE TABLE IF NOT EXISTS beta_priors (
          account TEXT NOT NULL DEFAULT '__system__',
          bucket_key TEXT NOT NULL,
          alpha DOUBLE PRECISION NOT NULL,
          beta DOUBLE PRECISION NOT NULL,
          samples INTEGER NOT NULL,
          updated_at DOUBLE PRECISION NOT NULL,
          PRIMARY KEY (account, bucket_key)
        );

        CREATE TABLE IF NOT EXISTS agent_weights (
          account TEXT NOT NULL DEFAULT '__system__',
          agent_id INTEGER NOT NULL,
          agent_name TEXT NOT NULL,
          weight DOUBLE PRECISION NOT NULL,
          evaluations INTEGER NOT NULL DEFAULT 0,
          updated_at DOUBLE PRECISION NOT NULL,
          PRIMARY KEY (account, agent_id)
        );

        CREATE TABLE IF NOT EXISTS system_settings (
          account TEXT NOT NULL DEFAULT '__system__',
          setting_key TEXT NOT NULL,
          setting_json TEXT NOT NULL,
          updated_at DOUBLE PRECISION NOT NULL,
          PRIMARY KEY (account, setting_key)
        );
      `);

      // Per-account migration (legacy rows → shared __system__ scope, composite
      // primary keys) followed by a full restore of the cloud memory into the
      // local cache. Both are idempotent; see server/memoryStore.ts.
      const { migratePostgresLearningSchema, restoreAllFromPostgres } = await import('./memoryStore.ts');
      const migrated = await migratePostgresLearningSchema(this.pgPool);
      const restored = await restoreAllFromPostgres(this.pgPool);
      this.lastRestoreResults = restored;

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
      const restoredRows = restored.reduce((sum, r) => sum + r.rows, 0);
      console.log(
        `[SyndicateDataCollector] Connected to Neon PostgreSQL · migrated ${migrated.length} table(s) · restored ${restoredRows} learned row(s) into the local cache.`
      );
    } catch (err) {
      this.pgReady = false;
      console.error('[SyndicateDataCollector] Neon PostgreSQL initialization failed, falling back to local SQLite:', err instanceof Error ? err.message : err);
    }
  }

  public isPostgresActive(): boolean {
    return this.pgReady && this.pgPool !== null;
  }

  /** What the last boot-time cloud restore pulled into the local cache. */
  public getLastRestoreResults(): { table: string; rows: number }[] | null {
    return this.lastRestoreResults;
  }

  /** Shared SQLite handle for the learning-stack tables (ledger, lab, lessons, patterns). */
  public getDb(): DatabaseSync {
    return this.db;
  }

  /** Postgres pool when the cloud database is configured and healthy. */
  public getPgPoolIfReady(): Pool | null {
    return this.isPostgresActive() ? this.pgPool : null;
  }

  /** Test hook: attach an in-memory Postgres so the cloud mirror/restore paths can be exercised. */
  public attachPostgresPoolForTests(pool: Pool | null): void {
    this.pgPool = pool;
    this.pgReady = pool !== null;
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
    context: Record<string, unknown>;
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
    const account = writeAccount();
    const stmt = this.db.prepare(`
      INSERT INTO beta_priors (account, bucket_key, alpha, beta, samples, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(account, bucket_key) DO UPDATE SET
        alpha = excluded.alpha,
        beta = excluded.beta,
        samples = excluded.samples,
        updated_at = excluded.updated_at
    `);
    stmt.run(account, bucketKey, alpha, beta, samples, now);

    this.mirrorQuery(
      `INSERT INTO beta_priors (account, bucket_key, alpha, beta, samples, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (account, bucket_key) DO UPDATE SET
         alpha = EXCLUDED.alpha,
         beta = EXCLUDED.beta,
         samples = EXCLUDED.samples,
         updated_at = EXCLUDED.updated_at`,
      [account, bucketKey, alpha, beta, samples, now]
    );
  }

  /** Beta priors readable by the current scope (own rows + inherited system rows). */
  public loadAllBetaPriors(): { account: string; bucket_key: string; alpha: number; beta: number; samples: number }[] {
    const scope = sqliteScope();
    return this.db
      .prepare(`SELECT account, bucket_key, alpha, beta, samples FROM beta_priors WHERE 1 = 1${scope.sql}`)
      .all(...scope.params) as {
      account: string;
      bucket_key: string;
      alpha: number;
      beta: number;
      samples: number;
    }[];
  }

  /** Every account's posteriors (the learning engine caches them keyed by account). */
  public loadEveryBetaPrior(): { account: string; bucket_key: string; alpha: number; beta: number; samples: number }[] {
    return this.db
      .prepare(`SELECT account, bucket_key, alpha, beta, samples FROM beta_priors`)
      .all() as { account: string; bucket_key: string; alpha: number; beta: number; samples: number }[];
  }

  /** Every account's agent weights (the learning engine caches them keyed by account). */
  public loadEveryAgentWeight(): { account: string; agent_id: number; agent_name: string; weight: number }[] {
    return this.db
      .prepare(`SELECT account, agent_id, agent_name, weight FROM agent_weights ORDER BY agent_id ASC`)
      .all() as { account: string; agent_id: number; agent_name: string; weight: number }[];
  }

  /** The newest post-mortems of every account (per-account rolling lessons). */
  public getRecentPostMortemsForEveryAccount(limit = 10): Record<string, unknown>[] {
    return this.db
      .prepare(
        `SELECT * FROM (
           SELECT p.*, ROW_NUMBER() OVER (PARTITION BY account ORDER BY id DESC) AS rn FROM post_mortems p
         ) WHERE rn <= ? ORDER BY id DESC`
      )
      .all(limit) as Record<string, unknown>[];
  }

  public saveAgentWeight(agentId: number, agentName: string, weight: number, evaluations = 1): void {
    const now = Date.now() / 1000;
    const account = writeAccount();
    this.db
      .prepare(
        `INSERT INTO agent_weights (account, agent_id, agent_name, weight, evaluations, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(account, agent_id) DO UPDATE SET
           agent_name = excluded.agent_name,
           weight = excluded.weight,
           evaluations = agent_weights.evaluations + excluded.evaluations,
           updated_at = excluded.updated_at`
      )
      .run(account, agentId, agentName, weight, evaluations, now);

    this.mirrorQuery(
      `INSERT INTO agent_weights (account, agent_id, agent_name, weight, evaluations, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (account, agent_id) DO UPDATE SET
         agent_name = EXCLUDED.agent_name,
         weight = EXCLUDED.weight,
         evaluations = agent_weights.evaluations + EXCLUDED.evaluations,
         updated_at = EXCLUDED.updated_at`,
      [account, agentId, agentName, weight, evaluations, now]
    );
  }

  public loadAllAgentWeights(): { account: string; agent_id: number; agent_name: string; weight: number }[] {
    const scope = sqliteScope();
    return this.db
      .prepare(`SELECT account, agent_id, agent_name, weight FROM agent_weights WHERE 1 = 1${scope.sql} ORDER BY (account = ?) ASC, agent_id ASC`)
      .all(...scope.params, currentAccount()) as { account: string; agent_id: number; agent_name: string; weight: number }[];
  }

  public saveSystemSetting(key: string, value: unknown): void {
    const json = JSON.stringify(value);
    const now = Date.now() / 1000;
    const account = writeAccount();
    this.db
      .prepare(
        `INSERT INTO system_settings (account, setting_key, setting_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(account, setting_key) DO UPDATE SET
           setting_json = excluded.setting_json,
           updated_at = excluded.updated_at`
      )
      .run(account, key, json, now);

    this.mirrorQuery(
      `INSERT INTO system_settings (account, setting_key, setting_json, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (account, setting_key) DO UPDATE SET
         setting_json = EXCLUDED.setting_json,
         updated_at = EXCLUDED.updated_at`,
      [account, key, json, now]
    );
  }

  /**
   * Setting for the current scope: the account's own value wins, otherwise the
   * shared system value is inherited (so a fresh login never starts from default).
   */
  public loadSystemSetting<T>(key: string): T | null {
    const scope = sqliteScope();
    const row = this.db
      .prepare(
        `SELECT setting_json FROM system_settings WHERE setting_key = ?${scope.sql}
         ORDER BY (account = ?) DESC LIMIT 1`
      )
      .get(key, ...scope.params, currentAccount()) as { setting_json: string } | undefined;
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
    const account = writeAccount();
    const stmt = this.db.prepare(`
      INSERT INTO post_mortems (
        account, window_id, symbol, traded_contract_id, best_counterfactual_cell,
        best_counterfactual_ev, counterfactual_evaluated, counterfactual_wins,
        lesson_summary, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      account,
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
          account, window_id, symbol, traded_contract_id, best_counterfactual_cell,
          best_counterfactual_ev, counterfactual_evaluated, counterfactual_wins,
          lesson_summary, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          account,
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
    const scope = sqliteScope();
    return this.db
      .prepare(`SELECT * FROM post_mortems WHERE 1 = 1${scope.sql} ORDER BY id DESC LIMIT ?`)
      .all(...scope.params, limit) as Record<string, unknown>[];
  }

  /** Archived ticks for a wall-clock range (used to settle recovered paper contracts). */
  public getTicksInRange(symbol: string, fromEpoch: number, toEpoch: number): { epoch: number; quote: number }[] {
    const firstWindow = Math.floor(fromEpoch / 300) * 300;
    const lastWindow = Math.floor(toEpoch / 300) * 300;
    const windows: number[] = [];
    for (let w = firstWindow; w <= lastWindow; w += 300) windows.push(w);
    if (windows.length === 0) return [];
    return this.db
      .prepare(
        `SELECT epoch, quote FROM ticks
         WHERE symbol = ? AND window_id IN (${windows.map(() => '?').join(', ')}) AND epoch >= ? AND epoch <= ?
         ORDER BY epoch ASC`
      )
      .all(symbol, ...windows, fromEpoch, toEpoch) as { epoch: number; quote: number }[];
  }

  /** Pull a bounded tick range from the cloud archive when the local cache lost it (restart). */
  public async hydrateTicksInRangeFromPostgres(symbol: string, fromEpoch: number, toEpoch: number): Promise<number> {
    if (!this.pgPool || !this.pgReady) return 0;
    const firstWindow = Math.floor(fromEpoch / 300) * 300;
    const lastWindow = Math.floor(toEpoch / 300) * 300;
    const windows: number[] = [];
    for (let w = firstWindow; w <= lastWindow; w += 300) windows.push(w);
    if (windows.length === 0) return 0;
    try {
      const res = await this.pgPool.query<{ window_id: string | number; epoch: number; quote: number; elapsed_sec: number }>(
        `SELECT window_id, epoch, quote, elapsed_sec FROM ticks
         WHERE symbol = $1 AND window_id = ANY($2::bigint[]) AND epoch >= $3 AND epoch <= $4 ORDER BY epoch ASC`,
        [symbol, windows, fromEpoch, toEpoch]
      );
      if (res.rows.length === 0) return 0;
      const exists = this.db.prepare(
        'SELECT 1 AS one FROM ticks WHERE window_id = ? AND symbol = ? AND epoch = ? LIMIT 1'
      );
      const insert = this.db.prepare(
        'INSERT INTO ticks (window_id, symbol, epoch, quote, elapsed_sec) VALUES (?, ?, ?, ?, ?)'
      );
      this.db.exec('BEGIN');
      let inserted = 0;
      for (const t of res.rows) {
        const windowId = Number(t.window_id);
        const epoch = Number(t.epoch);
        if (exists.get(windowId, symbol, epoch)) continue;
        insert.run(windowId, symbol, epoch, Number(t.quote), Number(t.elapsed_sec));
        inserted += 1;
      }
      this.db.exec('COMMIT');
      return inserted;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      console.error('[DataCollector] Tick range hydration failed:', err instanceof Error ? err.message : err);
      return 0;
    }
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
