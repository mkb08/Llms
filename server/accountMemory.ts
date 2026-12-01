import type { DerivSessionBridge, DerivProfitRow } from './derivService.ts';
import { DATA_COLLECTOR } from './dataCollector.ts';
import {
  SCOPED_TABLES,
  migrateSqliteLearningSchema,
  restoreAccountFromPostgres,
  scopedCounts,
} from './memoryStore.ts';
import { LEARNING_ENGINE } from './selfLearningEngine.ts';
import { RL_POLICY } from './rlPolicy.ts';
import { LEARNING_AGENT } from './learningAgent.ts';
import { STRATEGY_DISCOVERY } from './strategyDiscovery.ts';
import { TRADE_LEDGER, type ExternalSettlementInput } from './tradeLedger.ts';
import { PATTERN_LAB } from './patternLab.ts';
import { MATRIX_LAB } from './matrixLab.ts';
import { LESSON_STORE } from './lessonStore.ts';
import {
  SYSTEM_SCOPE,
  currentAccount,
  getStickyAccount,
  isValidLoginid,
  lastActivatedAt,
  readAccounts,
  runWithAccount,
  setStickyAccount,
  touchAccount,
} from './accountScope.ts';

/**
 * Per-account memory coordinator.
 *
 * A Deriv account (demo or real) owns a complete, durable memory: every trade
 * it ever made (live + paper/shadow), every execution, every lesson, every
 * learned parameter. `activate()` is the single entry point used on login and
 * on account switch — it makes the account the sticky scope, restores its
 * slice of the cloud memory into the local cache if the process came up fresh,
 * reloads the in-memory learners, and backfills the account's own Deriv trade
 * history into the ledger so nothing that was ever traded is missing.
 */

export interface AccountProfile {
  loginid: string;
  accountType: 'demo' | 'real' | 'unknown';
  currency: string | null;
  firstSeenAt: number;
  lastSeenAt: number;
  lastRestoredAt: number | null;
  lastRestoreRows: number;
  lastBackfillAt: number | null;
  backfillImported: number;
  backfillScanned: number;
  backfillStatus: string | null;
}

export interface AccountMemoryCounts {
  trades: number;
  liveTrades: number;
  shadowTrades: number;
  openTrades: number;
  lessons: number;
  research: number;
  arms: number;
  patterns: number;
  rlStates: number;
  strategies: number;
  priors: number;
  agentSamples: number;
  openShadowContracts: number;
}

export interface AccountMemorySummary {
  account: string;
  accountType: 'demo' | 'real' | 'system';
  label: string;
  readableScopes: string[];
  storage: 'neon-postgres' | 'sqlite-local';
  durable: boolean;
  inheritsSystemMemory: boolean;
  firstSeenAt: number | null;
  lastSeenAt: number | null;
  lastRestoredAt: number | null;
  lastRestoreRows: number;
  backfill: {
    lastAt: number | null;
    imported: number;
    scanned: number;
    status: string | null;
    inFlight: boolean;
  };
  counts: AccountMemoryCounts;
}

export interface MemoryDiagnostics {
  activeAccount: string;
  stickyAccount: string | null;
  storage: 'neon-postgres' | 'sqlite-local';
  durable: boolean;
  systemScope: string;
  accounts: AccountProfile[];
  lastBootRestore: { at: number; tables: number; rows: number } | null;
}

const BACKFILL_MIN_INTERVAL_MS = 10 * 60 * 1000;
const BACKFILL_PAGE_SIZE = 100;
const BACKFILL_MAX_PAGES = 25;

class AccountMemory {
  private localReady = false;
  private ready = false;
  private initPromise: Promise<void> | null = null;
  private schemaReady = false;
  private backfillInFlight = new Set<string>();
  private lastBackfillFinishedAt = new Map<string, number>();
  private lastBootRestore: MemoryDiagnostics['lastBootRestore'] = null;

  /** Fast synchronous local SQLite schema setup so routes are safe before cloud hydration completes. */
  public initLocal(): void {
    if (this.localReady) return;
    TRADE_LEDGER.init();
    MATRIX_LAB.init();
    PATTERN_LAB.init();
    RL_POLICY.init();
    STRATEGY_DISCOVERY.init();
    LESSON_STORE.init();
    LEARNING_AGENT.init();
    this.ensureProfileSchema();
    migrateSqliteLearningSchema();
    this.restoreStickyFromProfiles();
    this.localReady = true;
  }

  /** Boot sequence: local schema → cloud migration → full restore → reload learners. */
  public async init(): Promise<void> {
    if (this.ready) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      this.initLocal();
      await DATA_COLLECTOR.init();

      if (DATA_COLLECTOR.getPgPoolIfReady()) {
        // The collector already performed migration + restore; record what landed.
        const results = DATA_COLLECTOR.getLastRestoreResults();
        this.lastBootRestore = {
          at: Date.now(),
          tables: results ? results.filter((r) => r.rows > 0).length : 0,
          rows: results ? results.reduce((sum, r) => sum + r.rows, 0) : 0,
        };
      }

      this.reloadLearners();
      this.ready = true;
    })();
    return this.initPromise;
  }

  /** Make sure every lazily-cached learner re-reads the (possibly restored) rows. */
  public reloadLearners(): void {
    LEARNING_ENGINE.reload();
    RL_POLICY.reload();
    LEARNING_AGENT.reload();
    STRATEGY_DISCOVERY.reload();
  }

  private ensureProfileSchema(): void {
    if (this.schemaReady) return;
    DATA_COLLECTOR.getDb().exec(`
      CREATE TABLE IF NOT EXISTS account_profiles (
        loginid TEXT PRIMARY KEY,
        account_type TEXT NOT NULL DEFAULT 'unknown',
        currency TEXT,
        first_seen_at REAL NOT NULL,
        last_seen_at REAL NOT NULL,
        last_restored_at REAL,
        last_restore_rows INTEGER NOT NULL DEFAULT 0,
        last_backfill_at REAL,
        backfill_imported INTEGER NOT NULL DEFAULT 0,
        backfill_scanned INTEGER NOT NULL DEFAULT 0,
        backfill_status TEXT
      );
    `);
    this.schemaReady = true;
  }

  public async initPostgres(): Promise<void> {
    const pool = DATA_COLLECTOR.getPgPoolIfReady();
    if (!pool) return;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS account_profiles (
        loginid TEXT PRIMARY KEY,
        account_type TEXT NOT NULL DEFAULT 'unknown',
        currency TEXT,
        first_seen_at DOUBLE PRECISION NOT NULL,
        last_seen_at DOUBLE PRECISION NOT NULL,
        last_restored_at DOUBLE PRECISION,
        last_restore_rows INTEGER NOT NULL DEFAULT 0,
        last_backfill_at DOUBLE PRECISION,
        backfill_imported INTEGER NOT NULL DEFAULT 0,
        backfill_scanned INTEGER NOT NULL DEFAULT 0,
        backfill_status TEXT
      );
    `);
    await this.restoreProfilesFromPostgres(pool);
    this.restoreStickyFromProfiles();
  }

  private restoreStickyFromProfiles(): void {
    if (getStickyAccount()) return;
    try {
      const row = DATA_COLLECTOR.getDb()
        .prepare('SELECT loginid FROM account_profiles ORDER BY last_seen_at DESC LIMIT 1')
        .get() as { loginid?: string } | undefined;
      if (row && isValidLoginid(row.loginid)) {
        setStickyAccount(row.loginid);
      }
    } catch {
      // Non-fatal on fresh schema
    }
  }

  /** Account profiles live in the cloud too, so they survive a fresh deploy. */
  private async restoreProfilesFromPostgres(pool: NonNullable<ReturnType<typeof DATA_COLLECTOR.getPgPoolIfReady>>): Promise<void> {
    this.ensureProfileSchema();
    try {
      const res = await pool.query('SELECT * FROM account_profiles');
      const db = DATA_COLLECTOR.getDb();
      const cols = ['loginid', 'account_type', 'currency', 'first_seen_at', 'last_seen_at', 'last_restored_at', 'last_restore_rows', 'last_backfill_at', 'backfill_imported', 'backfill_scanned', 'backfill_status'];
      const upsert = db.prepare(
        `INSERT INTO account_profiles (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})
         ON CONFLICT(loginid) DO UPDATE SET ${cols.filter((c) => c !== 'loginid').map((c) => `${c} = excluded.${c}`).join(', ')}`
      );
      db.exec('BEGIN');
      try {
        for (const r of res.rows as Record<string, unknown>[]) {
          upsert.run(...(cols.map((c) => {
            const v = r[c];
            return v === null || v === undefined ? null : typeof v === 'object' ? JSON.stringify(v) : (v as string | number);
          }) as (string | number | null)[]));
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
      if (res.rows.length > 0) console.log(`[AccountMemory] Restored ${res.rows.length} account profile(s) from the cloud memory.`);
    } catch (err) {
      console.error('[AccountMemory] Profile restore failed:', err instanceof Error ? err.message : err);
    }
  }

  private upsertProfile(patch: Partial<AccountProfile> & { loginid: string }): void {
    this.ensureProfileSchema();
    const now = Date.now() / 1000;
    const db = DATA_COLLECTOR.getDb();
    const existing = db.prepare('SELECT * FROM account_profiles WHERE loginid = ?').get(patch.loginid) as
      | Record<string, unknown>
      | undefined;
    const row = {
      loginid: patch.loginid,
      account_type: patch.accountType ?? String(existing?.account_type ?? 'unknown'),
      currency: patch.currency !== undefined ? patch.currency : existing?.currency ?? null,
      first_seen_at: Number(existing?.first_seen_at ?? now),
      last_seen_at: now,
      last_restored_at: patch.lastRestoredAt !== undefined ? patch.lastRestoredAt : existing?.last_restored_at ?? null,
      last_restore_rows:
        patch.lastRestoreRows !== undefined ? patch.lastRestoreRows : Number(existing?.last_restore_rows ?? 0),
      last_backfill_at: patch.lastBackfillAt !== undefined ? patch.lastBackfillAt : existing?.last_backfill_at ?? null,
      backfill_imported:
        patch.backfillImported !== undefined ? patch.backfillImported : Number(existing?.backfill_imported ?? 0),
      backfill_scanned:
        patch.backfillScanned !== undefined ? patch.backfillScanned : Number(existing?.backfill_scanned ?? 0),
      backfill_status: patch.backfillStatus !== undefined ? patch.backfillStatus : existing?.backfill_status ?? null,
    };
    const cols = Object.keys(row);
    db.prepare(
      `INSERT INTO account_profiles (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})
       ON CONFLICT(loginid) DO UPDATE SET ${cols
         .filter((c) => c !== 'loginid' && c !== 'first_seen_at')
         .map((c) => `${c} = excluded.${c}`)
         .join(', ')}`
    ).run(...(Object.values(row) as (string | number | null)[]));
    const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
    DATA_COLLECTOR.mirrorWrite(
      `INSERT INTO account_profiles (${cols.join(', ')}) VALUES (${placeholders})
       ON CONFLICT (loginid) DO UPDATE SET ${cols
         .filter((c) => c !== 'loginid' && c !== 'first_seen_at')
         .map((c) => `${c} = EXCLUDED.${c}`)
         .join(', ')}`,
      cols.map((c) => row[c as keyof typeof row])
    );
  }

  private getProfile(loginid: string): AccountProfile | null {
    this.ensureProfileSchema();
    const row = DATA_COLLECTOR.getDb().prepare('SELECT * FROM account_profiles WHERE loginid = ?').get(loginid) as
      | Record<string, unknown>
      | undefined;
    return row ? this.toProfile(row) : null;
  }

  private toProfile(row: Record<string, unknown>): AccountProfile {
    const type = String(row.account_type ?? 'unknown');
    return {
      loginid: String(row.loginid),
      accountType: type === 'demo' || type === 'real' ? type : 'unknown',
      currency: row.currency === null || row.currency === undefined ? null : String(row.currency),
      firstSeenAt: Number(row.first_seen_at ?? 0),
      lastSeenAt: Number(row.last_seen_at ?? 0),
      lastRestoredAt: row.last_restored_at === null || row.last_restored_at === undefined ? null : Number(row.last_restored_at),
      lastRestoreRows: Number(row.last_restore_rows ?? 0),
      lastBackfillAt: row.last_backfill_at === null || row.last_backfill_at === undefined ? null : Number(row.last_backfill_at),
      backfillImported: Number(row.backfill_imported ?? 0),
      backfillScanned: Number(row.backfill_scanned ?? 0),
      backfillStatus: row.backfill_status === null || row.backfill_status === undefined ? null : String(row.backfill_status),
    };
  }

  public listProfiles(): AccountProfile[] {
    this.ensureProfileSchema();
    const rows = DATA_COLLECTOR.getDb()
      .prepare('SELECT * FROM account_profiles ORDER BY last_seen_at DESC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.toProfile(r));
  }

  /**
   * Sign-in / account-switch hook. Idempotent and cheap when the memory is
   * already local; performs a cloud restore only when the local cache is
   * missing rows for this account.
   */
  public async activate(
    loginid: string | null | undefined,
    bridge?: DerivSessionBridge | null,
    options: { backfill?: boolean } = {}
  ): Promise<AccountMemorySummary> {
    if (!this.ready) await this.init();
    if (!isValidLoginid(loginid)) {
      return this.getSummary(null);
    }
    const account = loginid.trim();
    touchAccount(account);
    setStickyAccount(account);

    const snap = bridge?.getSnapshot();
    const info = snap?.accounts.find((a) => a.loginid === account);
    this.upsertProfile({
      loginid: account,
      accountType: info ? (info.isVirtual ? 'demo' : 'real') : undefined,
      currency: info?.currency,
    });

    let restoredRows = 0;
    const pool = DATA_COLLECTOR.getPgPoolIfReady();
    if (pool) {
      const results = await runWithAccount(account, () => restoreAccountFromPostgres(pool, [account, SYSTEM_SCOPE]));
      restoredRows = results.reduce((sum, r) => sum + r.rows, 0);
      this.upsertProfile({
        loginid: account,
        lastRestoredAt: Date.now() / 1000,
        lastRestoreRows: restoredRows,
      });
      if (restoredRows > 0) {
        console.log(`[AccountMemory] Restored ${restoredRows} learned row(s) for ${account} from the cloud memory.`);
      }
    }

    runWithAccount(account, () => this.reloadLearners());

    if (bridge && options.backfill !== false) {
      void this.backfillDerivHistory(bridge, account);
    }
    return this.getSummary(account);
  }

  /**
   * Import the account's own Deriv trade history (profit table) into the ledger
   * so every contract ever traded on that account — including manual trades made
   * on the Deriv platform — is saved and learned from. Idempotent per contract.
   */
  public async backfillDerivHistory(
    bridge: DerivSessionBridge,
    loginid: string,
    options: { force?: boolean } = {}
  ): Promise<{ imported: number; newlyImported: number; claimed: number; skipped: number; scanned: number; status: string }> {
    if (!isValidLoginid(loginid)) return { imported: 0, newlyImported: 0, claimed: 0, skipped: 0, scanned: 0, status: 'invalid-account' };
    const account = loginid.trim();
    if (this.backfillInFlight.has(account)) {
      return { imported: 0, newlyImported: 0, claimed: 0, skipped: 0, scanned: 0, status: 'already-running' };
    }
    const last = this.lastBackfillFinishedAt.get(account) ?? 0;
    if (!options.force && Date.now() - last < BACKFILL_MIN_INTERVAL_MS) {
      return { imported: 0, newlyImported: 0, claimed: 0, skipped: 0, scanned: 0, status: 'throttled' };
    }
    this.backfillInFlight.add(account);
    try {
      const page = await bridge.fetchProfitTableHistory({
        pageSize: BACKFILL_PAGE_SIZE,
        maxPages: BACKFILL_MAX_PAGES,
      });
      const rows: ExternalSettlementInput[] = [];
      for (const r of page.rows) {
        const contractId = String(r.contract_id ?? '').trim();
        if (!contractId || contractId === '0') continue;
        const sell = Number(r.sell_price ?? 0);
        const profitRaw = Number(r.profit);
        const profit = Number.isFinite(profitRaw) ? profitRaw : 0;
        rows.push({
          mode: 'live',
          contractId,
          account,
          symbol: r.symbol ?? null,
          direction: r.barrier !== undefined && r.barrier !== null ? (Number(r.barrier) >= 0 ? 'UPPER' : 'LOWER') : null,
          barrier: r.barrier !== undefined && r.barrier !== null ? String(r.barrier) : null,
          durationSec: r.durationSec ?? null,
          buyPrice: Number(r.buy_price ?? 0) || null,
          sellPrice: Number.isFinite(sell) ? sell : 0,
          profit,
          payout: r.payout === null || r.payout === undefined ? null : Number(r.payout),
          source: 'deriv-profit-table',
          longcode: r.longcode ?? null,
          shortcode: r.shortcode ?? null,
          purchaseTime: r.purchaseTime ?? null,
          closedAt: r.sellTime ?? undefined,
        });
      }
      const { imported, skipped, claimed } = TRADE_LEDGER.importExternalHistory(rows, account);
      const added = imported + claimed;
      const status = page.truncated
        ? added > 0
          ? `imported-newest-${added}`
          : 'up-to-date-newest-slice'
        : added > 0
          ? `imported-${added}`
          : 'up-to-date';
      this.lastBackfillFinishedAt.set(account, Date.now());
      this.upsertProfile({
        loginid: account,
        lastBackfillAt: Date.now() / 1000,
        backfillImported: imported,
        backfillScanned: rows.length,
        backfillStatus: status,
      });
      if (added > 0) {
        console.log(
          `[AccountMemory] Backfilled ${imported} new + ${claimed} claimed Deriv contract(s) into the ledger for ${account} (${skipped} already saved).`
        );
      }
      return { imported: added, newlyImported: imported, claimed, skipped, scanned: rows.length, status };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.upsertProfile({ loginid: account, backfillStatus: `failed: ${message}`.slice(0, 200) });
      console.error(`[AccountMemory] Deriv history backfill failed for ${account}:`, message);
      return { imported: 0, newlyImported: 0, claimed: 0, skipped: 0, scanned: 0, status: 'failed' };
    } finally {
      this.backfillInFlight.delete(account);
    }
  }

  /** Full memory summary for the given account (default: the scope in context). */
  public getSummary(loginid?: string | null): AccountMemorySummary {
    const account = isValidLoginid(loginid) ? loginid.trim() : currentAccount();
    return runWithAccount(account, () => {
      const scopes = readAccounts();
      const tableCounts = scopedCounts(scopes);
      const stats = TRADE_LEDGER.getStats();
      const profile = account === SYSTEM_SCOPE ? null : this.getProfile(account);
      const agent = LEARNING_AGENT.getDiagnostics();
      const accountType: AccountMemorySummary['accountType'] =
        account === SYSTEM_SCOPE ? 'system' : profile?.accountType === 'real' ? 'real' : 'demo';
      return {
        account,
        accountType,
        label:
          account === SYSTEM_SCOPE
            ? 'Shared system memory (no account signed in)'
            : `${accountType === 'real' ? 'Real' : 'Demo'} ${account}`,
        readableScopes: scopes,
        storage: DATA_COLLECTOR.getStorageMode(),
        durable: DATA_COLLECTOR.isPostgresActive(),
        inheritsSystemMemory: account !== SYSTEM_SCOPE,
        firstSeenAt: profile?.firstSeenAt ?? null,
        lastSeenAt: profile?.lastSeenAt ?? lastActivatedAt(account),
        lastRestoredAt: profile?.lastRestoredAt ?? null,
        lastRestoreRows: profile?.lastRestoreRows ?? 0,
        backfill: {
          lastAt: profile?.lastBackfillAt ?? null,
          imported: profile?.backfillImported ?? 0,
          scanned: profile?.backfillScanned ?? 0,
          status: profile?.backfillStatus ?? null,
          inFlight: this.backfillInFlight.has(account),
        },
        counts: {
          trades: stats.total,
          liveTrades: stats.live,
          shadowTrades: stats.shadow,
          openTrades: stats.open,
          lessons: tableCounts.lesson_artifacts,
          research: tableCounts.research_sources,
          arms: tableCounts.shadow_arms,
          patterns: tableCounts.pattern_stats,
          rlStates: tableCounts.rl_q,
          strategies: tableCounts.strategy_genomes,
          priors: tableCounts.beta_priors,
          agentSamples: agent.samples,
          openShadowContracts: MATRIX_LAB.getSummary().shadowOpen,
        },
      };
    });
  }

  /** The account background learning currently writes for (null → shared system scope). */
  public getStickyAccount(): string | null {
    return getStickyAccount();
  }

  public getDiagnostics(): MemoryDiagnostics {
    return {
      activeAccount: currentAccount(),
      stickyAccount: getStickyAccount(),
      storage: DATA_COLLECTOR.getStorageMode(),
      durable: DATA_COLLECTOR.isPostgresActive(),
      systemScope: SYSTEM_SCOPE,
      accounts: this.listProfiles(),
      lastBootRestore: this.lastBootRestore,
    };
  }
}

export const ACCOUNT_MEMORY = new AccountMemory();
