/**
 * Per-account durable memory.
 *
 * Run in its own process (node --test): the data collector reads DATABASE_PATH
 * at import time, so the environment is prepared before any server module loads.
 */
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notouch-memory-'));
const dbPath = path.join(tmpDir, 'legacy.db');
process.env.DATABASE_PATH = dbPath;
delete process.env.DATABASE_URL;

/** Build a pre-migration (single global brain) database with learned rows in it. */
function seedLegacyDatabase(): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE windows (window_id INTEGER NOT NULL, symbol TEXT NOT NULL, start_ts INTEGER NOT NULL, end_ts INTEGER NOT NULL,
      recon_high REAL, recon_low REAL, recon_range REAL, recon_sigma REAL, last3m_sigma REAL, vol_ratio REAL, hurst REAL,
      summary_json TEXT, PRIMARY KEY (window_id, symbol));
    CREATE TABLE ticks (id INTEGER PRIMARY KEY AUTOINCREMENT, window_id INTEGER NOT NULL, symbol TEXT NOT NULL, epoch REAL NOT NULL,
      quote REAL NOT NULL, elapsed_sec REAL NOT NULL);
    CREATE INDEX idx_ticks_win_sym ON ticks (window_id, symbol, epoch);
    CREATE TABLE matrix_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, window_id INTEGER NOT NULL, symbol TEXT NOT NULL,
      elapsed_sec REAL NOT NULL, duration_str TEXT NOT NULL, duration_sec REAL NOT NULL, barrier TEXT NOT NULL, direction TEXT NOT NULL,
      spot REAL NOT NULL, ask_price REAL NOT NULL, payout REAL NOT NULL, yield_pct REAL NOT NULL, fpt_prob REAL NOT NULL,
      posterior_prob REAL NOT NULL, ev_pct REAL NOT NULL, was_traded INTEGER NOT NULL DEFAULT 0, context_json TEXT);
    CREATE TABLE post_mortems (id INTEGER PRIMARY KEY AUTOINCREMENT, window_id INTEGER NOT NULL, symbol TEXT NOT NULL,
      traded_contract_id INTEGER, best_counterfactual_cell TEXT, best_counterfactual_ev REAL,
      counterfactual_evaluated INTEGER NOT NULL DEFAULT 0, counterfactual_wins INTEGER NOT NULL DEFAULT 0,
      lesson_summary TEXT NOT NULL, created_at REAL NOT NULL);
    CREATE TABLE beta_priors (bucket_key TEXT PRIMARY KEY, alpha REAL NOT NULL, beta REAL NOT NULL, samples INTEGER NOT NULL, updated_at REAL NOT NULL);
    CREATE TABLE agent_weights (agent_id INTEGER PRIMARY KEY, agent_name TEXT NOT NULL, weight REAL NOT NULL, evaluations INTEGER NOT NULL DEFAULT 0, updated_at REAL NOT NULL);
    CREATE TABLE system_settings (setting_key TEXT PRIMARY KEY, setting_json TEXT NOT NULL, updated_at REAL NOT NULL);

    CREATE TABLE trades (id TEXT PRIMARY KEY, mode TEXT NOT NULL, account TEXT, contract_id TEXT, symbol TEXT NOT NULL, direction TEXT,
      barrier TEXT, barrier_level REAL, duration_sec REAL, stake REAL NOT NULL, ask REAL, payout REAL, yield_pct REAL, break_even REAL,
      fpt_prob REAL, posterior_prob REAL, blended_prob REAL, ev REAL, kelly REAL, council_verdict TEXT, council_approvals INTEGER,
      council_vetoes INTEGER, learning_verdict TEXT, learning_prob REAL, learning_confidence REAL, agent_version TEXT, arm_key TEXT,
      window_id INTEGER, entry_elapsed REAL, context_json TEXT, status TEXT NOT NULL, outcome TEXT, buy_price REAL, sell_price REAL,
      profit REAL, settlement_source TEXT, opened_at REAL, closed_at REAL, learned_at REAL, created_at REAL NOT NULL);
    CREATE INDEX idx_trades_status ON trades (status, created_at);
    CREATE UNIQUE INDEX idx_trades_contract ON trades (mode, contract_id);
    CREATE TABLE trade_events (id INTEGER PRIMARY KEY AUTOINCREMENT, trade_id TEXT NOT NULL, event TEXT NOT NULL, payload_json TEXT, created_at REAL NOT NULL);

    CREATE TABLE shadow_arms (arm_key TEXT PRIMARY KEY, symbol TEXT NOT NULL, config_json TEXT NOT NULL, cf_trials INTEGER NOT NULL DEFAULT 0,
      cf_wins INTEGER NOT NULL DEFAULT 0, pt_trials INTEGER NOT NULL DEFAULT 0, pt_wins INTEGER NOT NULL DEFAULT 0, pnl REAL NOT NULL DEFAULT 0,
      beta_alpha REAL NOT NULL DEFAULT 1, beta_beta REAL NOT NULL DEFAULT 1, updated_at REAL NOT NULL);
    CREATE TABLE pattern_stats (symbol TEXT NOT NULL, bucket TEXT NOT NULL, stat_key TEXT NOT NULL, value REAL NOT NULL, samples INTEGER NOT NULL,
      chi_square REAL, p_value REAL, verdict TEXT NOT NULL, updated_at REAL NOT NULL, PRIMARY KEY (symbol, bucket, stat_key));
    CREATE TABLE rl_q (state_key TEXT NOT NULL, action_key TEXT NOT NULL, q REAL NOT NULL, visits INTEGER NOT NULL, updated_at REAL NOT NULL,
      PRIMARY KEY (state_key, action_key));
    CREATE TABLE strategy_genomes (id TEXT PRIMARY KEY, genome_json TEXT NOT NULL, generation INTEGER NOT NULL, fitness REAL NOT NULL,
      trials INTEGER NOT NULL, wins INTEGER NOT NULL, status TEXT NOT NULL, parents_json TEXT, created_at REAL NOT NULL, updated_at REAL NOT NULL);
    CREATE TABLE lesson_artifacts (id TEXT PRIMARY KEY, kind TEXT NOT NULL, condition_json TEXT NOT NULL, action TEXT NOT NULL,
      expected_effect REAL NOT NULL, support_n INTEGER NOT NULL, effect_size REAL NOT NULL, confidence REAL NOT NULL, evidence_json TEXT,
      source TEXT NOT NULL, status TEXT NOT NULL, created_at REAL NOT NULL);
    CREATE TABLE research_sources (id TEXT PRIMARY KEY, url TEXT NOT NULL, title TEXT NOT NULL, publisher TEXT NOT NULL, excerpt TEXT NOT NULL,
      fetched_at REAL NOT NULL, status TEXT NOT NULL, claims_json TEXT);

    INSERT INTO trades (id, mode, account, contract_id, symbol, stake, status, outcome, profit, context_json, closed_at, learned_at, created_at)
      VALUES ('tr_legacy_unscoped', 'shadow', NULL, 'c_legacy_1', 'R_100', 10, 'closed', 'win', 4.8, '{"volRatio":1,"entryElapsedSec":150}', 1000, NULL, 1000),
             ('tr_legacy_demo', 'live', 'VRT9999999', '9001', 'R_100', 10, 'closed', 'loss', -10, '{}', 1001, NULL, 1001);
    INSERT INTO beta_priors (bucket_key, alpha, beta, samples, updated_at) VALUES ('R_100:EARLY:UPPER:NORMAL', 20, 5, 30, 1);
    INSERT INTO agent_weights (agent_id, agent_name, weight, evaluations, updated_at) VALUES (1, 'Agent 1', 0.09, 3, 1);
    INSERT INTO system_settings (setting_key, setting_json, updated_at) VALUES ('war_room_strict_settings', '{"stake":7.5,"maxOpenPositions":2,"savedAt":1}', 1),
      ('learning_agent_model', '{"weights":[0,0,1,0,0,0,0,0,0,0,0,0,0,0,0,0],"samples":11,"wins":6,"losses":5,"logLoss":7,"expertBrier":{},"version":1}', 1);
    INSERT INTO shadow_arms (arm_key, symbol, config_json, cf_trials, cf_wins, pt_trials, pt_wins, pnl, beta_alpha, beta_beta, updated_at)
      VALUES ('R_100|150|0.0025|120|UPPER', 'R_100', '{"symbol":"R_100","entryBucket":150,"barrierPct":0.0025,"durationSec":120,"direction":"UPPER"}', 40, 25, 2, 1, 7.5, 9, 4, 1);
    INSERT INTO lesson_artifacts (id, kind, condition_json, action, expected_effect, support_n, effect_size, confidence, source, status, created_at)
      VALUES ('ls_legacy', 'trade', '{"symbol":"R_100"}', 'REPEAT', 0.4, 1, 0.1, 0.2, 'trade:x', 'open', 1);
    INSERT INTO rl_q (state_key, action_key, q, visits, updated_at) VALUES ('NORM|MID|RANDOM', 'B1|UPPER', 0.2, 12, 1);
    INSERT INTO pattern_stats (symbol, bucket, stat_key, value, samples, chi_square, p_value, verdict, updated_at)
      VALUES ('R_100', 'sequence', 'p_continue_up', 0.55, 100, NULL, NULL, 'NO_EDGE', 1);
    INSERT INTO strategy_genomes (id, genome_json, generation, fitness, trials, wins, status, created_at, updated_at)
      VALUES ('st_legacy', '{"entryMin":120,"entryMax":180,"barrierPctMin":0.0008,"barrierPctMax":0.009,"durationSec":120,"direction":"BOTH","maxVolRatio":1.25,"hurstMin":0.05,"hurstMax":0.95}', 0, 0.1, 300, 200, 'champion', 1, 1);
    INSERT INTO post_mortems (window_id, symbol, counterfactual_evaluated, counterfactual_wins, lesson_summary, created_at)
      VALUES (300, 'R_100', 10, 6, 'Legacy autopsy', 1);
  `);
  db.close();
}

seedLegacyDatabase();

const { ACCOUNT_MEMORY } = await import('../server/accountMemory.ts');
const { DATA_COLLECTOR } = await import('../server/dataCollector.ts');
const { TRADE_LEDGER } = await import('../server/tradeLedger.ts');
const { LEARNING_ENGINE } = await import('../server/selfLearningEngine.ts');
const { LEARNING_AGENT } = await import('../server/learningAgent.ts');
const { RL_POLICY } = await import('../server/rlPolicy.ts');
const { MATRIX_LAB, loadMergedArmRows } = await import('../server/matrixLab.ts');
const { PAPER_BROKER } = await import('../server/shadowBroker.ts');
const { LESSON_STORE } = await import('../server/lessonStore.ts');
const { STRATEGY_DISCOVERY } = await import('../server/strategyDiscovery.ts');
const { LEARNING_ORCHESTRATOR } = await import('../server/learningOrchestrator.ts');
const { getMarketPolicy, saveMarketPolicy } = await import('../server/marketPolicy.ts');
const {
  SYSTEM_SCOPE,
  currentAccount,
  readAccounts,
  runWithAccount,
  runWithStickyAccount,
  setStickyAccount,
  sqliteScope,
  isValidLoginid,
} = await import('../server/accountScope.ts');

const DEMO = 'VRT1234567';
const REAL = 'CR7654321';

before(async () => {
  await ACCOUNT_MEMORY.init();
});

describe('legacy migration: existing learned records are never orphaned', () => {
  it('attributes every unscoped legacy row to the shared system scope and rewrites primary keys', () => {
    const db = DATA_COLLECTOR.getDb();
    const row = db.prepare("SELECT account FROM trades WHERE id = 'tr_legacy_unscoped'").get() as { account: string };
    assert.equal(row.account, SYSTEM_SCOPE);
    const tagged = db.prepare("SELECT account FROM trades WHERE id = 'tr_legacy_demo'").get() as { account: string };
    assert.equal(tagged.account, 'VRT9999999', 'rows already tagged with a loginid keep it');

    for (const table of ['shadow_arms', 'beta_priors', 'system_settings', 'pattern_stats', 'rl_q', 'lesson_artifacts']) {
      const pk = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; pk: number }[]).filter((c) => c.pk > 0);
      assert.equal(pk[0]?.name, 'account', `${table} primary key must start with account`);
    }
    const idx = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_trades_contract'").get() as { sql: string };
    assert.match(idx.sql, /account, mode, contract_id/);
  });

  it('is idempotent: a second migration changes nothing and keeps the legacy data', async () => {
    const { migrateSqliteLearningSchema } = await import('../server/memoryStore.ts');
    const before = DATA_COLLECTOR.getDb().prepare('SELECT COUNT(*) AS c FROM trades').get() as { c: number };
    migrateSqliteLearningSchema();
    const after = DATA_COLLECTOR.getDb().prepare('SELECT COUNT(*) AS c FROM trades').get() as { c: number };
    assert.equal(after.c, before.c);
  });

  it('exposes the legacy brain to the system scope (priors, arms, settings, strategies)', () => {
    const post = LEARNING_ENGINE.getPosterior('R_100:EARLY:UPPER:NORMAL');
    assert.equal(post.samples, 30);
    const arms = MATRIX_LAB.getArmStats('R_100', 5);
    assert.equal(arms.length, 1);
    assert.equal(arms[0].cfTrials, 40);
    assert.equal(STRATEGY_DISCOVERY.getSummary().population, 1);
    assert.equal(LEARNING_AGENT.getDiagnostics().samples, 11);
  });
});

describe('account scoping', () => {
  it('never leaks one account\'s rows into another, while both inherit the system scope', () => {
    runWithAccount(DEMO, () => assert.equal(TRADE_LEDGER.getRecent(100).some((t) => t.id === 'tr_legacy_demo'), false));
    runWithAccount('VRT9999999', () => assert.equal(TRADE_LEDGER.getRecent(100).some((t) => t.id === 'tr_legacy_demo'), true));
    runWithAccount(REAL, () => assert.equal(TRADE_LEDGER.getRecent(100).some((t) => t.id === 'tr_legacy_unscoped'), true));
    assert.deepEqual(runWithAccount(DEMO, () => readAccounts()), [DEMO, SYSTEM_SCOPE]);
    assert.deepEqual(runWithAccount(SYSTEM_SCOPE, () => sqliteScope()), { sql: ' AND account IN (?)', params: [SYSTEM_SCOPE] });
    assert.equal(runWithAccount(DEMO, () => currentAccount()), DEMO);
    assert.equal(isValidLoginid('ab'), false);
    assert.equal(isValidLoginid(SYSTEM_SCOPE), false);
  });

  it('inherits settings from the system scope until the account saves its own', () => {
    runWithAccount(DEMO, () => {
      assert.equal(DATA_COLLECTOR.loadSystemSetting<{ stake: number }>('war_room_strict_settings')?.stake, 7.5);
      DATA_COLLECTOR.saveSystemSetting('war_room_strict_settings', { stake: 25, maxOpenPositions: 1, savedAt: 2 });
      assert.equal(DATA_COLLECTOR.loadSystemSetting<{ stake: number }>('war_room_strict_settings')?.stake, 25);
    });
    runWithAccount(REAL, () => {
      assert.equal(DATA_COLLECTOR.loadSystemSetting<{ stake: number }>('war_room_strict_settings')?.stake, 7.5, 'real account still inherits');
    });
    runWithAccount(SYSTEM_SCOPE, () => {
      assert.equal(DATA_COLLECTOR.loadSystemSetting<{ stake: number }>('war_room_strict_settings')?.stake, 7.5, 'system value untouched');
    });
  });

  it('lets an account override a posterior without disturbing the inherited one', () => {
    const bucket = 'R_100:EARLY:UPPER:NORMAL';
    runWithAccount(DEMO, () => LEARNING_ENGINE.updateBeta(bucket, false, 1));
    runWithAccount(DEMO, () => assert.equal(LEARNING_ENGINE.getPosterior(bucket).samples, 31));
    runWithAccount(REAL, () => assert.equal(LEARNING_ENGINE.getPosterior(bucket).samples, 30));
    const rows = DATA_COLLECTOR.getDb()
      .prepare('SELECT account, samples FROM beta_priors WHERE bucket_key = ? ORDER BY account')
      .all(bucket) as { account: string; samples: number }[];
    assert.deepEqual(
      rows.map((r) => `${r.account}:${r.samples}`).sort(),
      [`${DEMO}:31`, `${SYSTEM_SCOPE}:30`].sort()
    );
  });

  it('merges additive arm counters across own + inherited rows', () => {
    runWithAccount(DEMO, () => {
      DATA_COLLECTOR.getDb()
        .prepare(
          `INSERT INTO shadow_arms (account, arm_key, symbol, config_json, cf_trials, cf_wins, pt_trials, pt_wins, pnl, beta_alpha, beta_beta, updated_at)
           VALUES (?, 'R_100|150|0.0025|120|UPPER', 'R_100', '{"symbol":"R_100","entryBucket":150,"barrierPct":0.0025,"durationSec":120,"direction":"UPPER"}', 10, 10, 0, 0, 3, 5, 1, 2)`
        )
        .run(DEMO);
      const merged = loadMergedArmRows('R_100');
      assert.equal(merged.length, 1, 'same arm key collapses into one merged row');
      assert.equal(merged[0].cf_trials, 50);
      assert.equal(merged[0].cf_wins, 35);
      assert.equal(MATRIX_LAB.selectArms('R_100', 150, 3).length, 1);
    });
    runWithAccount(REAL, () => {
      const merged = loadMergedArmRows('R_100');
      assert.equal(merged[0].cf_trials, 40, 'real account only sees the inherited counters');
    });
  });
});

describe('activation', () => {
  it('restores the account scope, records a profile and makes it the sticky scope for background learning', async () => {
    const summary = await ACCOUNT_MEMORY.activate(DEMO, null, { backfill: false });
    assert.equal(summary.account, DEMO);
    assert.equal(summary.accountType, 'demo');
    assert.equal(summary.inheritsSystemMemory, true);
    assert.ok(summary.counts.trades >= 1, 'inherits the legacy ledger');
    assert.equal(summary.durable, false, 'no cloud database in this test run');
    assert.equal(ACCOUNT_MEMORY.getStickyAccount(), DEMO);
    assert.ok(ACCOUNT_MEMORY.listProfiles().some((p) => p.loginid === DEMO));

    // Background work (no explicit scope) now lands in the sticky account's memory.
    runWithStickyAccount(() => {
      assert.equal(currentAccount(), DEMO);
      TRADE_LEDGER.recordDecision({ mode: 'shadow', contractId: 'shd_sticky_1', symbol: 'R_100', stake: 10 });
    });
    const row = DATA_COLLECTOR.getDb()
      .prepare("SELECT account FROM trades WHERE contract_id = 'shd_sticky_1'")
      .get() as { account: string };
    assert.equal(row.account, DEMO);
  });

  it('switching accounts switches the whole brain (agent model, strict settings) instantly', async () => {
    await ACCOUNT_MEMORY.activate(REAL, null, { backfill: false });
    runWithAccount(REAL, () => {
      const strict = DATA_COLLECTOR.loadSystemSetting<{ stake: number }>('war_room_strict_settings');
      assert.equal(strict?.stake, 7.5, 'real account did not inherit the demo stake');
    });
    runWithAccount(DEMO, () => {
      assert.equal(LEARNING_AGENT.getDiagnostics().samples, 11, 'demo inherits the legacy agent model');
    });
    setStickyAccount(null);
  });
});

describe('learning pipeline per scope', () => {
  it('learns an account trade into that account\'s memory exactly once', () => {
    const bucket = 'R_75:MID:LOWER:EXPANDING';
    const prevDemoPolicy = runWithAccount(DEMO, () => getMarketPolicy());
    runWithAccount(DEMO, () => saveMarketPolicy({ autoTradeMarkets: ['R_75'], learnAllMarkets: false }));
    try {
      const learned = runWithAccount(DEMO, () => {
        const id = TRADE_LEDGER.recordDecision({
          mode: 'shadow',
          contractId: `c_acct_${Date.now()}`,
          symbol: 'R_75',
          direction: 'LOWER',
          durationSec: 120,
          stake: 10,
          breakEven: 0.7,
          context: { volRatio: 1.5, entryElapsedSec: 200 },
        });
        TRADE_LEDGER.attachContract(id, TRADE_LEDGER.getById(id)!.contract_id as string);
        const closed = TRADE_LEDGER.close({
          mode: 'shadow',
          contractId: TRADE_LEDGER.getById(id)!.contract_id as string,
          buyPrice: 10,
          sellPrice: 14.8,
          profit: 4.8,
          source: 'test',
        })!;
        // Reported from a *different* scope on purpose: the row's own account decides.
        runWithAccount(REAL, () => LEARNING_ORCHESTRATOR.onTradeClosed(closed));
        return TRADE_LEDGER.getById(id)!;
      });
      assert.equal(learned.account, DEMO);
      assert.equal(learned.learned_at !== null, true, 'marked learned');
      assert.equal(runWithAccount(DEMO, () => LEARNING_ENGINE.getPosterior(bucket).samples), 1);
      assert.equal(runWithAccount(REAL, () => LEARNING_ENGINE.getPosterior(bucket).samples), 0);
      assert.equal(
        runWithAccount(DEMO, () => TRADE_LEDGER.getUnlearnedClosed(100)).some((t) => t.id === learned.id),
        false,
        'the drain never re-learns a consumed trade'
      );
      const agentRow = DATA_COLLECTOR.getDb()
        .prepare("SELECT account FROM system_settings WHERE setting_key = 'learning_agent_model' ORDER BY account")
        .all() as { account: string }[];
      assert.ok(agentRow.some((r) => r.account === DEMO), 'the agent model was updated in the account scope');
    } finally {
      runWithAccount(DEMO, () => saveMarketPolicy(prevDemoPolicy));
    }
  });

  it('keeps LinUCB arms durable per account across a reload', () => {
    const armId = 'R_100:120s:UPPER';
    runWithAccount(DEMO, () => {
      LEARNING_ENGINE.updateLinUCB(armId, { elapsedSec: 150, volRatio: 1, hurst: 0.5, fptProb: 0.85, yieldNorm: 0.3 }, 0.5);
      const written = LEARNING_ENGINE.flushLinucb();
      assert.ok(written >= 1);
    });
    LEARNING_ENGINE.reload();
    runWithAccount(DEMO, () => {
      const b = LEARNING_ENGINE.scoreLinUCB(armId, { elapsedSec: 150, volRatio: 1, hurst: 0.5, fptProb: 0.85, yieldNorm: 0.3 });
      assert.ok(Number.isFinite(b));
    });
    const rows = DATA_COLLECTOR.getDb().prepare('SELECT account FROM linucb_arms WHERE arm_key = ?').all(armId) as {
      account: string;
    }[];
    assert.deepEqual(rows.map((r) => r.account), [DEMO]);
  });

});

describe('Deriv history backfill', () => {
  it('imports every contract once, tagged with the account, and learns from the new ones', () => {
    const mk = (n: number, profit: number) => ({
      mode: 'live' as const,
      contractId: `bf_${n}`,
      account: REAL,
      symbol: 'R_100',
      barrier: '+0.60',
      buyPrice: 10,
      sellPrice: 10 + profit,
      profit,
      source: 'deriv-profit-table',
      purchaseTime: 5000,
      closedAt: 5120,
    });
    const first = TRADE_LEDGER.importExternalHistory([mk(1, 4.8), mk(2, -10), mk(1, 4.8)], REAL);
    assert.deepEqual(first, { imported: 2, skipped: 1, claimed: 0 });
    const second = TRADE_LEDGER.importExternalHistory([mk(1, 4.8), mk(2, -10)], REAL);
    assert.deepEqual(second, { imported: 0, skipped: 2, claimed: 0 }, 're-running the backfill adds nothing');
    // A legacy record of the same contract (pre-scoping, shared system scope) is
    // handed over to the account it was traded on instead of being duplicated.
    DATA_COLLECTOR.getDb()
      .prepare(
        `INSERT INTO trades (id, mode, account, contract_id, symbol, stake, status, outcome, profit, created_at, closed_at)
         VALUES ('tr_legacy_live_bf3', 'live', ?, 'bf_3', 'R_100', 10, 'closed', 'win', 2.5, 1, 1)`
      )
      .run(SYSTEM_SCOPE);
    const claimed = TRADE_LEDGER.importExternalHistory([mk(3, 2.5)], REAL);
    assert.deepEqual(claimed, { imported: 0, skipped: 0, claimed: 1 });
    const row = DATA_COLLECTOR.getDb().prepare("SELECT account FROM trades WHERE id = 'tr_legacy_live_bf3'").get() as {
      account: string;
    };
    assert.equal(row.account, REAL);
    assert.equal(TRADE_LEDGER.importExternalHistory([mk(3, 2.5)], REAL).claimed, 0, 'claimed once');
    const prevRealPolicy = runWithAccount(REAL, () => getMarketPolicy());
    runWithAccount(REAL, () => saveMarketPolicy({ autoTradeMarkets: ['R_100'], learnAllMarkets: false }));
    try {
      runWithAccount(REAL, () => {
        const stats = TRADE_LEDGER.getStats();
        assert.ok(stats.live >= 2);
        // Both imported contracts plus the claimed legacy one are queued for this account's learning.
        assert.equal(TRADE_LEDGER.getUnlearnedClosed(50).filter((t) => String(t.contract_id ?? '').startsWith('bf_')).length, 3);
      });
    } finally {
      runWithAccount(REAL, () => saveMarketPolicy(prevRealPolicy));
    }
    runWithAccount(DEMO, () => {
      assert.equal(TRADE_LEDGER.getRecent(500).some((t) => String(t.contract_id ?? '').startsWith('bf_')), false, "demo never sees real's contracts");
    });
    const sameContractOtherAccount = TRADE_LEDGER.importExternalHistory([mk(1, 4.8)], DEMO);
    assert.equal(sameContractOtherAccount.imported, 1, 'contract ids are unique per account, not globally');
  });
});

describe('paper contracts survive a restart', () => {
  it('recovers an open shadow contract and settles it from the archived tick stream', async () => {
    const windowId = Math.floor(Date.now() / 1000 / 300) * 300 - 600;
    const openedAt = windowId + 150;
    const symbol = 'RECOVER_TEST';
    let price = 100;
    for (let s = 0; s <= 300; s += 1) {
      price += Math.sin(s / 9) * 0.01;
      DATA_COLLECTOR.recordTick(windowId, symbol, windowId + s, Number(price.toFixed(4)), s);
    }
    DATA_COLLECTOR.flushBuffers();

    const contract = runWithAccount(DEMO, () =>
      PAPER_BROKER.open({
        symbol,
        direction: 'UPPER',
        barrierLevel: 101.5,
        barrierLabel: '+1.50%',
        barrierPct: 0.015,
        stake: 10,
        yieldPct: 0.4,
        durationSec: 120,
        windowId,
        entryElapsedSec: 150,
        armKey: `${symbol}|150|0.015|120|UPPER`,
        nowSec: openedAt,
      })
    );
    assert.equal(contract.account, DEMO);
    runWithAccount(DEMO, () => TRADE_LEDGER.recordDecision({ mode: 'shadow', contractId: contract.id, symbol, stake: 10 }));
    const persisted = DATA_COLLECTOR.getDb()
      .prepare('SELECT account FROM shadow_contracts WHERE id = ?')
      .get(contract.id) as { account: string };
    assert.equal(persisted.account, DEMO);

    // Simulate a restart: the in-memory window buffers are gone, only the archive remains.
    const result = await MATRIX_LAB.recoverAfterRestart();
    assert.ok(result.recovered >= 1);
    assert.ok(result.settled >= 1, 'expired contract with archived ticks must settle (win: barrier never touched)');
    const row = runWithAccount(DEMO, () => TRADE_LEDGER.findByContract('shadow', contract.id, DEMO));
    assert.equal(row?.status, 'closed');
    assert.equal(row?.outcome, 'win');
    const remaining = DATA_COLLECTOR.getDb().prepare('SELECT COUNT(*) AS c FROM shadow_contracts').get() as { c: number };
    assert.equal(Number(remaining.c), 0, 'settled contracts are removed from the recovery table');
  });

  it('voids (never guesses) a recovered contract whose tick evidence is gone', async () => {
    const contract = runWithAccount(DEMO, () =>
      PAPER_BROKER.open({
        symbol: 'GONE_TEST',
        direction: 'LOWER',
        barrierLevel: 99,
        barrierLabel: '-1.00%',
        barrierPct: 0.01,
        stake: 10,
        yieldPct: 0.4,
        durationSec: 60,
        windowId: 1000,
        entryElapsedSec: 150,
        nowSec: 1000,
      })
    );
    runWithAccount(DEMO, () => TRADE_LEDGER.recordDecision({ mode: 'shadow', contractId: contract.id, symbol: 'GONE_TEST', stake: 10 }));
    const result = await MATRIX_LAB.recoverAfterRestart();
    assert.equal(result.voided, 1);
    const row = runWithAccount(DEMO, () => TRADE_LEDGER.findByContract('shadow', contract.id, DEMO));
    assert.equal(row?.outcome, 'void');
    assert.equal(row?.settlement_source, 'server-restart-unverifiable');
    const remaining = DATA_COLLECTOR.getDb().prepare('SELECT COUNT(*) AS c FROM shadow_contracts').get() as { c: number };
    assert.equal(Number(remaining.c), 0);
  });
});

describe('scoped learners and summaries', () => {
  it('keeps RL Q-values, patterns, lessons and research per account with inheritance', () => {
    runWithAccount(REAL, () => assert.equal(RL_POLICY.getSummary().states, 1));
    runWithAccount(DEMO, () => {
      RL_POLICY.learnFromWindow(1000, 'NOPE');
      LESSON_STORE.generateFromTrade({
        id: 'tr_lesson_demo', account: DEMO, mode: 'shadow', symbol: 'R_100', direction: 'UPPER', barrier: '+0.6',
        duration_sec: 120, stake: 10, break_even: 0.7, profit: 4, outcome: 'win', status: 'closed', learned_at: null,
        context_json: '{"volRatio":1.1,"entryElapsedSec":150}', contract_id: 'c_lesson_demo',
      } as never);
      assert.ok(LESSON_STORE.getCounts().lessons >= 2, 'own lessons + inherited legacy lesson');
    });
    runWithAccount(REAL, () => assert.equal(LESSON_STORE.getCounts().lessons, 1, 'real only sees the inherited lesson'));
    const accounts = DATA_COLLECTOR.getDb().prepare('SELECT DISTINCT account FROM lesson_artifacts ORDER BY account').all() as {
      account: string;
    }[];
    assert.deepEqual(accounts.map((a) => a.account), [DEMO, SYSTEM_SCOPE].sort());
  });

  it('reports a memory summary for the active account', async () => {
    await ACCOUNT_MEMORY.activate(DEMO, null, { backfill: false });
    const summary = ACCOUNT_MEMORY.getSummary(DEMO);
    assert.equal(summary.account, DEMO);
    assert.ok(summary.counts.trades > 0);
    assert.ok(summary.counts.lessons >= 1);
    assert.deepEqual(summary.readableScopes, [DEMO, SYSTEM_SCOPE]);
    const system = ACCOUNT_MEMORY.getSummary(null);
    assert.equal(system.account, SYSTEM_SCOPE);
    assert.equal(system.inheritsSystemMemory, false);
  });
});

process.on('exit', () => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});
