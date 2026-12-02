/**
 * Cloud (Postgres) durability of the per-account memory, exercised against a real
 * embedded Postgres (PGlite): legacy cloud schema → migration → per-account
 * writes mirrored → local cache wiped → restore on activation → same brain.
 *
 * Runs in its own process (node --test) like every other test file.
 */
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Pool } from 'pg';
import { PGlite } from '@electric-sql/pglite';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notouch-memory-pg-'));
process.env.DATABASE_PATH = path.join(tmpDir, 'cloud.db');
delete process.env.DATABASE_URL;

// A single-connection embedded Postgres behind the `pg` Pool interface the server uses.
const pglite = await PGlite.create();
const pool = {
  query: async (text: string, params?: unknown[]) => {
    if (params !== undefined) return pglite.query(text, params as never[]);
    try {
      return await pglite.query(text);
    } catch (err) {
      // Multi-statement DDL batches must go through the simple protocol.
      if (err instanceof Error && /multiple commands/i.test(err.message)) {
        await pglite.exec(text);
        return { rows: [], fields: [] };
      }
      throw err;
    }
  },
  on: () => undefined,
} as unknown as Pool;

const DEMO = 'VRT1111111';
const REAL = 'CR2222222';

// --- Today's cloud state: learning tables WITHOUT the account scope column. ---
await pool.query(`CREATE TABLE beta_priors (bucket_key TEXT PRIMARY KEY, alpha DOUBLE PRECISION NOT NULL, beta DOUBLE PRECISION NOT NULL, samples INTEGER NOT NULL, updated_at DOUBLE PRECISION NOT NULL)`);
await pool.query(`CREATE TABLE agent_weights (agent_id INTEGER PRIMARY KEY, agent_name TEXT NOT NULL, weight DOUBLE PRECISION NOT NULL, evaluations INTEGER NOT NULL DEFAULT 0, updated_at DOUBLE PRECISION NOT NULL)`);
await pool.query(`CREATE TABLE system_settings (setting_key TEXT PRIMARY KEY, setting_json TEXT NOT NULL, updated_at DOUBLE PRECISION NOT NULL)`);
await pool.query(`INSERT INTO beta_priors (bucket_key, alpha, beta, samples, updated_at) VALUES ('R_100:EARLY:UPPER:CLOUD', 12, 3, 15, 1)`);
await pool.query(`INSERT INTO system_settings (setting_key, setting_json, updated_at) VALUES ('cloud_marker', '{"from":"cloud"}', 1)`);

const { DATA_COLLECTOR } = await import('../server/dataCollector.ts');
const { ACCOUNT_MEMORY } = await import('../server/accountMemory.ts');
const { TRADE_LEDGER } = await import('../server/tradeLedger.ts');
const { MATRIX_LAB } = await import('../server/matrixLab.ts');
const { PATTERN_LAB } = await import('../server/patternLab.ts');
const { RL_POLICY } = await import('../server/rlPolicy.ts');
const { STRATEGY_DISCOVERY } = await import('../server/strategyDiscovery.ts');
const { LESSON_STORE } = await import('../server/lessonStore.ts');
const { LEARNING_ENGINE } = await import('../server/selfLearningEngine.ts');
const { LEARNING_AGENT } = await import('../server/learningAgent.ts');
const { LEARNING_ORCHESTRATOR } = await import('../server/learningOrchestrator.ts');
const { SYSTEM_SCOPE, runWithAccount, setStickyAccount } = await import('../server/accountScope.ts');

const settle = () => new Promise<void>((resolve) => setImmediate(() => resolve()));

before(async () => {
  DATA_COLLECTOR.attachPostgresPoolForTests(pool);
  await ACCOUNT_MEMORY.init(); // real boot path: PG DDL + scoped migration + full restore
  await ACCOUNT_MEMORY.initPostgres();
  await TRADE_LEDGER.initPostgres();
  await MATRIX_LAB.initPostgres();
  await PATTERN_LAB.initPostgres();
  await RL_POLICY.initPostgres();
  await STRATEGY_DISCOVERY.initPostgres();
  await LESSON_STORE.initPostgres();
  await LEARNING_ENGINE.initPostgres();
  await LEARNING_ORCHESTRATOR.init();
});

describe('cloud migration', () => {
  it('adds the account scope to legacy cloud tables and tags existing rows as shared knowledge', async () => {
    const cols = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'beta_priors' AND column_name = 'account'`
    );
    assert.equal(cols.rows.length, 1, 'beta_priors.account exists in the cloud');
    const row = await pool.query<{ account: string; samples: number }>(
      `SELECT account, samples FROM beta_priors WHERE bucket_key = 'R_100:EARLY:UPPER:CLOUD'`
    );
    assert.equal(row.rows[0].account, SYSTEM_SCOPE);
    assert.equal(row.rows[0].samples, 15);
    assert.equal(DATA_COLLECTOR.isPostgresActive(), true);
    assert.equal(ACCOUNT_MEMORY.getSummary(null).durable, true);
    assert.equal(runWithAccount(DEMO, () => LEARNING_ENGINE.getPosterior('R_100:EARLY:UPPER:CLOUD').samples), 15, 'boot restore brought the cloud prior into the local cache');
  });
});

describe('cloud round trip', () => {
  it('mirrors everything an account learns to the cloud under its own loginid', async () => {
    await ACCOUNT_MEMORY.activate(DEMO, null, { backfill: false });
    runWithAccount(DEMO, () => {
      const id = TRADE_LEDGER.recordDecision({
        mode: 'shadow',
        contractId: 'c_pg_demo_1',
        symbol: 'R_100',
        direction: 'UPPER',
        durationSec: 120,
        stake: 10,
        breakEven: 0.7,
        context: { volRatio: 1.2, entryElapsedSec: 150 },
      });
      TRADE_LEDGER.close({ mode: 'shadow', contractId: 'c_pg_demo_1', buyPrice: 10, sellPrice: 14, profit: 4, source: 'pg-test' });
      void id;
      LEARNING_ENGINE.updateBeta('R_100:LATE:UPPER:PGTEST', true, 1);
      LEARNING_ENGINE.updateBeta('R_100:LATE:UPPER:PGTEST', false, 1);
      LEARNING_ENGINE.updateBeta('R_100:LATE:UPPER:PGTEST', true, 1);
      DATA_COLLECTOR.saveSystemSetting('war_room_strict_settings', { stake: 15, maxOpenPositions: 3, savedAt: 42 });
      LEARNING_AGENT.learnFromClosedTrade({
        id: 'tr_pg_demo', account: DEMO, mode: 'shadow', symbol: 'R_100', direction: 'UPPER', barrier: '+0.6', duration_sec: 120,
        stake: 10, break_even: 0.7, fpt_prob: 0.8, blended_prob: 0.75, ev: 0.1, kelly: 0.05, entry_elapsed: 150, posterior_prob: 0.7,
        outcome: 'win', status: 'closed', profit: 4, learned_at: null, context_json: '{"volRatio":1.2,"entryElapsedSec":150}',
        contract_id: 'c_pg_demo_1',
      } as never);
      LEARNING_ENGINE.updateLinUCB('R_100:150s:UPPER:PG', { elapsedSec: 150, volRatio: 1.2, hurst: 0.5, fptProb: 0.8, yieldNorm: 0.2 }, 0.6);
      LEARNING_ENGINE.flushLinucb();
      RL_POLICY.learnFromWindow(2000, 'R_100');
      LESSON_STORE.generateFromTrade({
        id: 'tr_pg_demo', account: DEMO, mode: 'shadow', symbol: 'R_100', direction: 'UPPER', barrier: '+0.6', duration_sec: 120,
        stake: 10, break_even: 0.7, outcome: 'win', status: 'closed', learned_at: null, profit: 4,
        context_json: '{"volRatio":1.2,"entryElapsedSec":150}', contract_id: 'c_pg_demo_1',
      } as never);
    });
    await settle();
    await settle();

    const trades = await pool.query<{ account: string; contract_id: string }>(`SELECT account, contract_id FROM trades WHERE contract_id = 'c_pg_demo_1'`);
    assert.equal(trades.rows.length, 1);
    assert.equal(trades.rows[0].account, DEMO);
    const localPrior = runWithAccount(DEMO, () => LEARNING_ENGINE.getPosterior('R_100:LATE:UPPER:PGTEST'));
    assert.equal(localPrior.samples, 3);
    const prior = await pool.query<{ account: string; alpha: number; beta: number }>(`SELECT account, alpha, beta FROM beta_priors WHERE bucket_key = 'R_100:LATE:UPPER:PGTEST'`);
    assert.equal(prior.rows[0].account, DEMO);
    assert.ok(Math.abs(prior.rows[0].alpha - localPrior.alpha) < 1e-3, `cloud alpha ${prior.rows[0].alpha} === local ${localPrior.alpha}`); // store rounds to 3 dp
    assert.ok(Math.abs(prior.rows[0].beta - localPrior.beta) < 1e-3, `cloud beta ${prior.rows[0].beta} === local ${localPrior.beta}`);
    const setting = await pool.query<{ setting_json: string }>(`SELECT setting_json FROM system_settings WHERE account = $1 AND setting_key = 'war_room_strict_settings'`, [DEMO]);
    assert.equal(JSON.parse(setting.rows[0].setting_json).stake, 15);
    const linucb = await pool.query<{ account: string }>(`SELECT account FROM linucb_arms WHERE arm_key = 'R_100:150s:UPPER:PG'`);
    assert.equal(linucb.rows[0].account, DEMO);
    const agentModel = await pool.query<{ setting_json: string }>(`SELECT setting_json FROM system_settings WHERE account = $1 AND setting_key = 'learning_agent_model'`, [DEMO]);
    assert.equal(agentModel.rows.length, 1, 'the agent model is mirrored for the account');
    assert.ok(JSON.parse(agentModel.rows[0].setting_json).samples >= 1);
    const lesson = await pool.query<{ account: string }>(`SELECT account FROM lesson_artifacts WHERE source LIKE '%tr_pg_demo%' OR evidence_json LIKE '%tr_pg_demo%'`);
    assert.ok(lesson.rows.length >= 1 && lesson.rows[0].account === DEMO, 'the lesson is mirrored for the account');
  });

  it('restores the account brain into an empty local cache from the cloud (fresh deploy)', async () => {
    const snapshotBefore = runWithAccount(DEMO, () => ({
      prior: LEARNING_ENGINE.getPosterior('R_100:LATE:UPPER:PGTEST'),
      samples: LEARNING_AGENT.getDiagnostics().samples,
      tradeIds: TRADE_LEDGER.getRecent(10).map((t) => t.contract_id ?? '').sort(),
    }));
    // Wipe every learned row locally — what a Render redeploy looks like — and
    // drop the in-memory learner caches exactly like a new process would.
    const db = DATA_COLLECTOR.getDb();
    const tables = ['trades', 'shadow_arms', 'beta_priors', 'agent_weights', 'system_settings', 'pattern_stats', 'rl_q', 'lesson_artifacts', 'research_sources', 'post_mortems', 'strategy_genomes', 'linucb_arms', 'shadow_contracts'];
    for (const t of tables) db.exec(`DELETE FROM ${t}`);
    runWithAccount(DEMO, () => ACCOUNT_MEMORY.reloadLearners());
    runWithAccount(DEMO, () => {
      assert.equal(LEARNING_ENGINE.getPosterior('R_100:LATE:UPPER:PGTEST').samples, 0, 'cache is really empty');
      assert.equal(TRADE_LEDGER.getRecent(10).length, 0);
    });

    const summary = await ACCOUNT_MEMORY.activate(DEMO, null, { backfill: false });
    assert.equal(summary.durable, true);
    assert.ok((summary.lastRestoreRows ?? 0) > 0, `restored rows: ${summary.lastRestoreRows}`);
    assert.ok(summary.counts.trades >= 1);
    assert.ok(summary.counts.priors >= 2);

    runWithAccount(DEMO, () => {
      const post = LEARNING_ENGINE.getPosterior('R_100:LATE:UPPER:PGTEST');
      assert.ok(Math.abs(post.alpha - snapshotBefore.prior.alpha) < 1e-6, `alpha restored: ${post.alpha}`);
      assert.ok(Math.abs(post.beta - snapshotBefore.prior.beta) < 1e-6, `beta restored: ${post.beta}`);
      assert.equal(post.samples, snapshotBefore.prior.samples);
      assert.equal(LEARNING_ENGINE.getPosterior('R_100:EARLY:UPPER:CLOUD').samples, 15, 'shared system rows restored too');
      assert.equal(DATA_COLLECTOR.loadSystemSetting<{ stake: number }>('war_room_strict_settings')?.stake, 15);
      assert.ok(TRADE_LEDGER.getRecent(10).some((t) => t.contract_id === 'c_pg_demo_1' && t.account === DEMO));
      assert.equal(TRADE_LEDGER.getRecent(10).find((t) => t.contract_id === 'c_pg_demo_1')?.outcome, 'win');
      const linucbScore = LEARNING_ENGINE.scoreLinUCB('R_100:150s:UPPER:PG', { elapsedSec: 150, volRatio: 1.2, hurst: 0.5, fptProb: 0.8, yieldNorm: 0.2 });
      assert.ok(Number.isFinite(linucbScore));
      assert.equal(LEARNING_AGENT.getDiagnostics().samples, snapshotBefore.samples, 'agent model restored');
      assert.deepEqual(TRADE_LEDGER.getRecent(10).map((t) => t.contract_id ?? '').sort(), snapshotBefore.tradeIds, 'ledger restored');
    });
  });

  it('keeps two accounts apart in the cloud and lets both inherit the shared rows', async () => {
    await ACCOUNT_MEMORY.activate(REAL, null, { backfill: false });
    runWithAccount(REAL, () => {
      assert.equal(LEARNING_ENGINE.getPosterior('R_100:LATE:UPPER:PGTEST').samples, 0, 'demo-only knowledge is not visible to the real account');
      assert.equal(LEARNING_ENGINE.getPosterior('R_100:EARLY:UPPER:CLOUD').samples, 15, 'shared knowledge is');
      assert.equal(TRADE_LEDGER.getRecent(10).some((t) => t.contract_id === 'c_pg_demo_1'), false);
      LEARNING_ENGINE.updateBeta('R_100:LATE:UPPER:PGTEST', false, 1);
    });
    await settle();
    const realLocal = runWithAccount(REAL, () => LEARNING_ENGINE.getPosterior('R_100:LATE:UPPER:PGTEST'));
    assert.equal(realLocal.samples, 1, 'the real account now has its own posterior for that bucket');
    const demoLocal = runWithAccount(DEMO, () => LEARNING_ENGINE.getPosterior('R_100:LATE:UPPER:PGTEST'));
    assert.equal(demoLocal.samples, 3, 'demo untouched');
    const rows = await pool.query<{ account: string; beta: number; samples: number }>(`SELECT account, beta, samples FROM beta_priors WHERE bucket_key = 'R_100:LATE:UPPER:PGTEST' ORDER BY account`);
    assert.deepEqual(rows.rows.map((r) => `${r.account}:${r.samples}`), [`${DEMO}:3`, `${REAL}:1`].sort());
    const byAccount = Object.fromEntries(rows.rows.map((r) => [r.account, r.beta]));
    assert.ok(Math.abs(byAccount[REAL] - realLocal.beta) < 1e-3);
    assert.ok(Math.abs(byAccount[DEMO] - demoLocal.beta) < 1e-3);
    setStickyAccount(null);
  });

  it('never violates idx_trades_contract when Postgres already holds (account, mode, contract_id)', async () => {
    const errors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map((a) => String(a)).join(' '));
      origError(...args);
    };
    try {
      // Wipe ONLY local SQLite trades while leaving c_pg_demo_1 in Postgres
      DATA_COLLECTOR.getDb().exec(`DELETE FROM trades WHERE account = '${DEMO}' AND contract_id = 'c_pg_demo_1'`);

      runWithAccount(DEMO, () => {
        // Re-importing or settling c_pg_demo_1 generates a fresh ledger id locally,
        // which previously crashed Neon mirror writes on idx_trades_contract.
        TRADE_LEDGER.insertExternalSettlement({
          mode: 'shadow',
          account: DEMO,
          contractId: 'c_pg_demo_1',
          symbol: 'R_100',
          buyPrice: 10,
          sellPrice: 14,
          profit: 4,
          source: 'dup-test',
        });

        // Similarly, attaching c_pg_demo_1 to a new decision row must stay conflict-free in Postgres.
        const decId = TRADE_LEDGER.recordDecision({
          mode: 'shadow',
          account: DEMO,
          symbol: 'R_100',
          stake: 10,
        });
        DATA_COLLECTOR.getDb().exec(`DELETE FROM trades WHERE account = '${DEMO}' AND contract_id = 'c_pg_demo_1'`);
        TRADE_LEDGER.attachContract(decId, 'c_pg_demo_1');
      });

      await settle();
      await settle();

      assert.equal(
        errors.some((e) => e.includes('idx_trades_contract') || e.includes('Neon Mirror Write Error')),
        false,
        `Unexpected Neon mirror error: ${errors.join(' | ')}`
      );
    } finally {
      console.error = origError;
    }
  });
});

process.on('exit', () => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});
