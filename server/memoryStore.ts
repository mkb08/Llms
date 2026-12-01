import { DATA_COLLECTOR } from './dataCollector.ts';
import { SYSTEM_SCOPE, normalizeAccount } from './accountScope.ts';
import type { Pool } from 'pg';

/**
 * Durable per-account memory store.
 *
 * SQLite stays the hot read/write cache; Neon/Postgres is the durable truth
 * that survives Render restarts and redeploys. This module owns:
 *   1. the schema migration that adds the `account` scope column (and composite
 *      primary keys) to every learning table — existing rows become the shared
 *      `__system__` scope that every account inherits, so nothing ever learnt is
 *      orphaned;
 *   2. the restore path that pulls every learning table back into SQLite at
 *      boot and on account activation, so a fresh process never comes up with an
 *      empty brain.
 */

export interface ScopedTableSpec {
  name: string;
  /** Primary key columns of the scoped schema; `account` is always prepended. */
  pk: string[];
  /** Only add the account column, keep the existing primary key. */
  addColumnOnly?: boolean;
  /** Restore policy from Postgres. `null` = never restored (raw market data). */
  restore?: { limit?: number } | false;
}

export const SCOPED_TABLES: ScopedTableSpec[] = [
  { name: 'trades', pk: ['id'], addColumnOnly: true, restore: {} },
  { name: 'shadow_arms', pk: ['arm_key'], restore: {} },
  { name: 'beta_priors', pk: ['bucket_key'], restore: {} },
  { name: 'agent_weights', pk: ['agent_id'], restore: {} },
  { name: 'system_settings', pk: ['setting_key'], restore: {} },
  { name: 'pattern_stats', pk: ['symbol', 'bucket', 'stat_key'], restore: {} },
  { name: 'rl_q', pk: ['state_key', 'action_key'], restore: {} },
  { name: 'lesson_artifacts', pk: ['id'], restore: {} },
  { name: 'research_sources', pk: ['id'], restore: {} },
  { name: 'post_mortems', pk: ['id'], addColumnOnly: true, restore: { limit: 3000 } },
  { name: 'strategy_genomes', pk: ['id'], addColumnOnly: true, restore: {} },
  { name: 'linucb_arms', pk: ['arm_key'], restore: {} },
  { name: 'shadow_contracts', pk: ['id'], restore: {} },
];

interface SqliteColumn {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

const RESTORE_CHUNK = 5000;

function tableColumns(table: string): SqliteColumn[] {
  return DATA_COLLECTOR.getDb().prepare(`PRAGMA table_info(${table})`).all() as unknown as SqliteColumn[];
}

function tableExists(table: string): boolean {
  const row = DATA_COLLECTOR.getDb()
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name: string } | undefined;
  return Boolean(row);
}

function columnDef(col: SqliteColumn): string {
  const type = col.type || 'TEXT';
  const notNull = col.notnull ? ' NOT NULL' : '';
  const dflt = col.dflt_value !== null && col.dflt_value !== undefined ? ` DEFAULT ${col.dflt_value}` : '';
  return `${col.name} ${type}${notNull}${dflt}`;
}

/** Rebuild a table with `account` as the leading primary-key column. */
function rebuildSqliteTable(spec: ScopedTableSpec, cols: SqliteColumn[]): void {
  const db = DATA_COLLECTOR.getDb();
  const dataCols = cols.filter((c) => c.name !== 'account');
  const names = dataCols.map((c) => c.name);
  const defs = [`account TEXT NOT NULL DEFAULT '${SYSTEM_SCOPE}'`, ...dataCols.map(columnDef)];
  const pk = ['account', ...spec.pk];
  const tmp = `__rebuild_${spec.name}`;
  db.exec('BEGIN');
  try {
    db.exec(`DROP TABLE IF EXISTS ${tmp}`);
    db.exec(`CREATE TABLE ${tmp} (${defs.join(', ')}, PRIMARY KEY (${pk.join(', ')}))`);
    db.exec(
      `INSERT INTO ${tmp} (account, ${names.join(', ')}) SELECT '${SYSTEM_SCOPE}', ${names.join(', ')} FROM ${spec.name}`
    );
    db.exec(`DROP TABLE ${spec.name}`);
    db.exec(`ALTER TABLE ${tmp} RENAME TO ${spec.name}`);
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw err;
  }
}

function sqlitePrimaryKeyIncludesAccount(cols: SqliteColumn[]): boolean {
  return cols.some((c) => c.pk > 0 && c.name === 'account');
}

/**
 * Idempotent local migration. Runs before any learning module touches the DB.
 * Existing unscoped rows are attributed to the shared `__system__` scope.
 */
export function migrateSqliteLearningSchema(): string[] {
  const migrated: string[] = [];
  const db = DATA_COLLECTOR.getDb();

  for (const spec of SCOPED_TABLES) {
    if (!tableExists(spec.name)) continue;
    const before = tableColumns(spec.name);
    const hasAccount = before.some((c) => c.name === 'account');

    if (!hasAccount) {
      if (spec.addColumnOnly) {
        db.exec(`ALTER TABLE ${spec.name} ADD COLUMN account TEXT NOT NULL DEFAULT '${SYSTEM_SCOPE}'`);
      } else {
        rebuildSqliteTable(spec, before);
      }
      migrated.push(spec.name);
    } else if (!spec.addColumnOnly && !sqlitePrimaryKeyIncludesAccount(before)) {
      rebuildSqliteTable(spec, before);
      migrated.push(spec.name);
    }

    db.prepare(`UPDATE ${spec.name} SET account = ? WHERE account IS NULL OR account = ''`).run(SYSTEM_SCOPE);
  }

  // Contract ids are only unique *per Deriv account* (each account has its own
  // contract sequence), so the dedupe key must include the scope.
  const idx = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_trades_contract'")
    .get() as { sql: string | null } | undefined;
  if (tableExists('trades') && (!idx || !/account/i.test(idx.sql ?? ''))) {
    db.exec('DROP INDEX IF EXISTS idx_trades_contract');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_trades_contract ON trades (account, mode, contract_id)');
    migrated.push('idx_trades_contract');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_trades_account ON trades (account, created_at)');
  if (tableExists('post_mortems')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_post_mortems_account ON post_mortems (account, id)');
  }
  if (tableExists('shadow_arms')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_shadow_arms_symbol ON shadow_arms (account, symbol, updated_at)');
  }
  return migrated;
}

async function pgPrimaryKeyColumns(pool: Pool, table: string): Promise<string[] | null> {
  try {
    const res = await pool.query<{ attname: string }>(
      `SELECT a.attname
         FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
        WHERE i.indrelid = $1::regclass AND i.indisprimary
        ORDER BY array_position(i.indkey, a.attnum)`,
      [table]
    );
    return res.rows.map((r) => r.attname);
  } catch {
    return null; // table absent
  }
}

/** Idempotent Postgres migration mirroring the SQLite one. */
export async function migratePostgresLearningSchema(pool: Pool): Promise<string[]> {
  const migrated: string[] = [];
  for (const spec of SCOPED_TABLES) {
    try {
      await pool.query(
        `ALTER TABLE IF EXISTS ${spec.name} ADD COLUMN IF NOT EXISTS account TEXT NOT NULL DEFAULT '${SYSTEM_SCOPE}'`
      );
      await pool.query(`UPDATE ${spec.name} SET account = '${SYSTEM_SCOPE}' WHERE account IS NULL OR account = ''`);
      if (!spec.addColumnOnly) {
        const pk = await pgPrimaryKeyColumns(pool, spec.name);
        if (pk && pk.length > 0 && !pk.includes('account')) {
          await pool.query(`ALTER TABLE ${spec.name} DROP CONSTRAINT IF EXISTS ${spec.name}_pkey`);
          await pool.query(`ALTER TABLE ${spec.name} ADD PRIMARY KEY (account, ${spec.pk.join(', ')})`);
          migrated.push(spec.name);
        }
      }
    } catch (err) {
      console.error(`[MemoryStore] Postgres migration skipped for ${spec.name}:`, err instanceof Error ? err.message : err);
    }
  }
  try {
    await pool.query('DROP INDEX IF EXISTS idx_trades_contract');
    await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_trades_contract ON trades (account, mode, contract_id)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_trades_account ON trades (account, created_at)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_post_mortems_account ON post_mortems (account, id)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_shadow_arms_symbol ON shadow_arms (account, symbol, updated_at)');
  } catch (err) {
    console.error('[MemoryStore] Postgres index migration failed:', err instanceof Error ? err.message : err);
  }
  return migrated;
}

function convertValue(type: string, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  const t = (type || '').toUpperCase();
  if (t === 'INTEGER' || t === 'REAL' || t === 'NUMERIC' || t === 'BIGINT') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof value === 'object') return JSON.stringify(value);
  return typeof value === 'string' ? value : String(value);
}

export interface RestoreResult {
  table: string;
  rows: number;
}

/** Pull one learning table (optionally only one account's slice) into SQLite. */
export async function restoreTableFromPostgres(
  pool: Pool,
  spec: ScopedTableSpec,
  options: { accounts?: string[]; force?: boolean } = {}
): Promise<RestoreResult> {
  if (spec.restore === false) return { table: spec.name, rows: 0 };
  const db = DATA_COLLECTOR.getDb();
  if (!tableExists(spec.name)) return { table: spec.name, rows: 0 };
  const localCols = tableColumns(spec.name);
  if (!localCols.some((c) => c.name === 'account')) return { table: spec.name, rows: 0 };

  const accounts = (options.accounts ?? []).map(normalizeAccount).filter(Boolean);
  const scopeSql = accounts.length ? ` WHERE account IN (${accounts.map(() => '?').join(', ')})` : '';
  const scopeParams = accounts.length ? accounts : [];

  // A learning table the cloud has not created yet (first boot after a deploy)
  // simply has nothing to restore. (Probe failures → assume it exists.)
  try {
    const reg = await pool.query<{ t: string | null }>('SELECT to_regclass($1::text) AS t', [`public.${spec.name}`]);
    if (reg.rows[0] && !reg.rows[0].t) return { table: spec.name, rows: 0 };
  } catch {
    // fall through
  }

  // Skip work when the local cache already holds everything the cloud has.
  if (!options.force) {
    const remote = await pool.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM ${spec.name}${accounts.length ? ` WHERE account IN (${accounts.map((_, i) => `$${i + 1}`).join(', ')})` : ''}`,
      accounts
    );
    const local = db
      .prepare(`SELECT COUNT(*) AS c FROM ${spec.name}${scopeSql}`)
      .get(...scopeParams) as { c: number };
    if (Number(local.c) >= Number(remote.rows[0]?.c ?? 0)) return { table: spec.name, rows: 0 };
  }

  const pk = spec.addColumnOnly ? spec.pk : ['account', ...spec.pk];
  const nonPk = localCols.map((c) => c.name).filter((n) => !pk.includes(n));
  const upsert = db.prepare(
    `INSERT INTO ${spec.name} (${localCols.map((c) => c.name).join(', ')})
     VALUES (${localCols.map(() => '?').join(', ')})
     ON CONFLICT(${pk.join(', ')}) DO UPDATE SET ${nonPk.map((c) => `${c} = excluded.${c}`).join(', ')}`
  );

  const keyCol = spec.pk[0];
  const restoreLimit = spec.restore && typeof spec.restore === 'object' ? spec.restore.limit : undefined;
  let total = 0;
  let lastKey: string | null = null;

  const writeRows = (rows: Record<string, unknown>[], fields: string[]): void => {
    db.exec('BEGIN');
    try {
      for (const row of rows) {
        const values = localCols.map((c) => (fields.includes(c.name) ? convertValue(c.type, row[c.name]) : null));
        try {
          upsert.run(...(values as (string | number | null)[]));
        } catch {
          // A malformed legacy row must never block the whole restore.
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      console.error(`[MemoryStore] Restore batch failed for ${spec.name}:`, err instanceof Error ? err.message : err);
    }
  };

  for (;;) {
    const params: unknown[] = [...accounts];
    const whereParts: string[] = [];
    if (accounts.length) whereParts.push(`account IN (${accounts.map((_, i) => `$${i + 1}`).join(', ')})`);
    // Bounded tables restore their newest slice in one shot; everything else is
    // keyset-paginated so a very large cloud ledger never has to fit in memory.
    const descending = restoreLimit !== undefined;
    if (!descending && lastKey !== null) {
      params.push(lastKey);
      whereParts.push(`${keyCol} > $${params.length}`);
    }
    params.push(restoreLimit ?? RESTORE_CHUNK);
    const sql =
      `SELECT * FROM ${spec.name}${whereParts.length ? ` WHERE ${whereParts.join(' AND ')}` : ''} ` +
      `ORDER BY ${keyCol} ${descending ? 'DESC' : 'ASC'} LIMIT $${params.length}`;
    const res = await pool.query(sql, params);
    if (res.rows.length === 0) break;
    const fields = res.fields.map((f) => f.name);
    writeRows(res.rows as Record<string, unknown>[], fields);
    total += res.rows.length;
    if (descending) break;
    const lastRow = res.rows[res.rows.length - 1] as Record<string, unknown>;
    lastKey = String(lastRow[keyCol] ?? '');
    if (res.rows.length < RESTORE_CHUNK) break;
  }
  return { table: spec.name, rows: total };
}

/** Restore every learning table (whole cloud memory) into the local cache. */
export async function restoreAllFromPostgres(pool: Pool, force = false): Promise<RestoreResult[]> {
  const out: RestoreResult[] = [];
  for (const spec of SCOPED_TABLES) {
    try {
      out.push(await restoreTableFromPostgres(pool, spec, { force }));
    } catch (err) {
      console.error(`[MemoryStore] Restore failed for ${spec.name}:`, err instanceof Error ? err.message : err);
    }
  }
  return out;
}

/** Restore only the slices an account reads (its own rows + the shared system rows). */
export async function restoreAccountFromPostgres(pool: Pool, accounts: string[]): Promise<RestoreResult[]> {
  const out: RestoreResult[] = [];
  for (const spec of SCOPED_TABLES) {
    try {
      out.push(await restoreTableFromPostgres(pool, spec, { accounts }));
    } catch (err) {
      console.error(`[MemoryStore] Account restore failed for ${spec.name}:`, err instanceof Error ? err.message : err);
    }
  }
  return out;
}

/** Row counts per learning table for one readable scope (used by the memory panel). */
export function scopedCounts(accounts: string[]): Record<string, number> {
  const db = DATA_COLLECTOR.getDb();
  const out: Record<string, number> = {};
  const inSql = accounts.map(() => '?').join(', ');
  for (const spec of SCOPED_TABLES) {
    if (!tableExists(spec.name)) {
      out[spec.name] = 0;
      continue;
    }
    const row = db.prepare(`SELECT COUNT(*) AS c FROM ${spec.name} WHERE account IN (${inSql})`).get(...accounts) as {
      c: number;
    };
    out[spec.name] = Number(row?.c ?? 0);
  }
  return out;
}
