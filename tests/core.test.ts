import { canAutoTradeMarket, canLearnMarket, getMarketPolicy, getMarketRankings, getSelectedMarketUniverse, saveMarketPolicy, shouldPreferLaterEntry, winConfidence } from '../server/marketPolicy.ts';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  firstPassageSurvivalProb,
  getChronometerState,
  ReconTracker,
} from '../server/windowMatrix.ts';
import {
  isValidDerivAppId,
  parseDerivFallbackInput,
} from '../server/derivService.ts';
import {
  computeExecutableSlots,
  parseMaxOpenPositions,
} from '../server/positionLimits.ts';
import { DATA_COLLECTOR } from '../server/dataCollector.ts';
import { TRADE_LEDGER, TradeRow } from '../server/tradeLedger.ts';
import { MATRIX_LAB } from '../server/matrixLab.ts';
import { PAYOUT_MODEL } from '../server/shadowBroker.ts';
import { UniversalLearningAgent } from '../server/learningAgent.ts';
import { chiSquarePValue, runsTestPValue } from '../server/patternLab.ts';
import { LEARNING_ORCHESTRATOR } from '../server/learningOrchestrator.ts';

function sampleClosedTrade(overrides: Record<string, unknown> = {}): TradeRow {
  return {
    id: `tr_test_${Math.random().toString(36).slice(2)}`,
    mode: 'shadow',
    account: null,
    contract_id: `c_${Math.random().toString(36).slice(2)}`,
    symbol: 'R_100',
    direction: 'UPPER',
    barrier: '+0.60',
    barrier_level: 100.6,
    duration_sec: 120,
    stake: 10,
    ask: 10,
    payout: 14.8,
    yield_pct: 48,
    break_even: 0.6757,
    fpt_prob: 0.86,
    posterior_prob: 0.84,
    blended_prob: 0.851,
    ev: 0.26,
    kelly: 0.02,
    council_verdict: 'SHADOW_LAB',
    council_approvals: 17,
    council_vetoes: 0,
    learning_verdict: 'APPROVE',
    learning_prob: 0.85,
    learning_confidence: 0.5,
    agent_version: 'test',
    arm_key: null,
    window_id: 1,
    entry_elapsed: 150,
    context_json: JSON.stringify({
      volRatio: 1.0,
      hurst: 0.48,
      entryElapsedSec: 150,
      approvals: 17,
      armWinRate: 0.6,
      armTrials: 40,
      agent: { experts: { council: 0.86, fpt: 0.86, bandit: 0.6, linucb: 0.55, pattern: 0.5 } },
    }),
    status: 'closed',
    outcome: 'win',
    buy_price: 10,
    sell_price: 14.8,
    profit: 4.8,
    settlement_source: 'test',
    opened_at: 0,
    closed_at: 1,
    learned_at: null,
    created_at: 1,
    ...overrides,
  } as TradeRow;
}

describe('windowMatrix math & chronometer', () => {
  it('getChronometerState locks execution during Min 0-2 recon and opens at t=120s', () => {
    const recon = getChronometerState(3000 + 60);
    assert.equal(recon.phase, 'RECON_MIN_0_2');
    assert.equal(recon.executionGateOpen, false);

    const sniper = getChronometerState(3000 + 150);
    assert.equal(sniper.phase, 'SNIPER_EARLY_120_180');
    assert.equal(sniper.executionGateOpen, true);

    const lock = getChronometerState(3000 + 297);
    assert.equal(lock.phase, 'SETTLEMENT_LOCK_295_300');
    assert.equal(lock.executionGateOpen, false);
  });

  it('firstPassageSurvivalProb returns bounded probabilities in [0, 0.9999]', () => {
    const highSurv = firstPassageSurvivalProb(5.0, 0.05, 0.1, 120);
    assert.ok(highSurv > 0.8 && highSurv <= 0.9999);

    const lowSurv = firstPassageSurvivalProb(0.05, -0.1, 0.5, 180);
    assert.ok(lowSurv >= 0 && lowSurv < 0.2);
  });

  it('ReconTracker ingests ticks and summarizes single-pass metrics', () => {
    const tracker = new ReconTracker();
    const base = 6000;
    tracker.ingestTick('R_100', 100.0, base + 10);
    tracker.ingestTick('R_100', 102.5, base + 30);
    const { summary } = tracker.ingestTick('R_100', 101.0, base + 130);

    assert.equal(summary.symbol, 'R_100');
    assert.equal(summary.tickCount, 3);
    assert.equal(summary.reconHigh, 102.5);
    assert.equal(summary.reconLow, 100.0);
    assert.equal(summary.currentPrice, 101.0);
  });
});

describe('derivService input validation', () => {
  it('validates Deriv App IDs', () => {
    assert.equal(isValidDerivAppId('1089'), true);
    assert.equal(isValidDerivAppId('my_app-1'), true);
    assert.equal(isValidDerivAppId(''), false);
    assert.equal(isValidDerivAppId('bad id!'), false);
  });

  it('parses bearer token and OAuth code URLs', () => {
    const bearer = parseDerivFallbackInput('pat_test_token_123456');
    assert.equal(bearer.kind, 'bearer');

    const oauth = parseDerivFallbackInput('https://example.com/auth/callback?code=abc123&state=xyz');
    assert.equal(oauth.kind, 'oauth_code');
    if (oauth.kind === 'oauth_code') {
      assert.equal(oauth.code, 'abc123');
      assert.equal(oauth.state, 'xyz');
    }
  });
});

describe('strict max open positions input', () => {
  it('accepts only whole numbers between 1 and 20', () => {
    assert.equal(parseMaxOpenPositions(3), 3);
    assert.equal(parseMaxOpenPositions('3'), 3);
    assert.equal(parseMaxOpenPositions(1), 1);
    assert.equal(parseMaxOpenPositions(20), 20);

    assert.equal(parseMaxOpenPositions(0), null);
    assert.equal(parseMaxOpenPositions(21), null);
    assert.equal(parseMaxOpenPositions(2.5), null);
    assert.equal(parseMaxOpenPositions('2.5'), null);
    assert.equal(parseMaxOpenPositions('abc'), null);
    assert.equal(parseMaxOpenPositions(''), null);
    assert.equal(parseMaxOpenPositions(null), null);
    assert.equal(parseMaxOpenPositions(undefined), null);
    assert.equal(parseMaxOpenPositions(true), null);
  });

  it('fills every free slot up to the saved cap and never overfills', () => {
    assert.equal(computeExecutableSlots(3, 0), 3);
    assert.equal(computeExecutableSlots(3, 2), 1);
    assert.equal(computeExecutableSlots(3, 3), 0);
    assert.equal(computeExecutableSlots(3, 5), 0);
    assert.equal(computeExecutableSlots(1, 0), 1);
    // Invalid caps fall back to the strict default of a single position
    assert.equal(computeExecutableSlots(0, 0), 1);
    assert.equal(computeExecutableSlots('nonsense', 0), 1);
  });
});

describe('payout surface (digital twin)', () => {
  it('pays less for a safer (further) barrier and stays bounded', () => {
    const near = PAYOUT_MODEL.predictYield({ distance: 0.3, sigmaPerSqrtSec: 0.05, durationSec: 120 });
    const far = PAYOUT_MODEL.predictYield({ distance: 1.2, sigmaPerSqrtSec: 0.05, durationSec: 120 });
    assert.ok(far < near, 'further barrier must pay less');
    assert.ok(near >= 0.03 && near <= 4, 'yield must stay inside sane bounds');
    const longer = PAYOUT_MODEL.predictYield({ distance: 0.3, sigmaPerSqrtSec: 0.05, durationSec: 240 });
    assert.ok(longer > near, 'longer duration must pay more for the same barrier');
  });
});

describe('universal learning agent', () => {
  const baseCandidate = {
    symbol: 'R_100',
    direction: 'UPPER',
    barrier: '+0.60',
    durationSec: 120,
    stake: 10,
    ask: 10,
    payout: 14.8,
    breakEven: 0.6757,
    fptProb: 0.86,
    posteriorProb: 0.84,
    blendedProb: 0.851,
    ev: 0.26,
    kelly: 0.02,
    elapsedSec: 150,
    volRatio: 1.05,
    hurst: 0.48,
    driftPerSec: -0.001,
    tickVelocity: -0.02,
    approvals: 17,
    hardVetoes: 0,
    weightedSurvivalProb: 0.84,
    linucbScore: 0.12,
    councilVerdict: 'EXECUTE' as const,
  };

  it('approves a strong council candidate and vetoes a sub-break-even one', () => {
    const agent = new UniversalLearningAgent();
    const good = agent.decide(baseCandidate);
    assert.equal(good.approve, true);
    assert.ok(good.pWin > baseCandidate.breakEven);

    const weak = agent.decide({
      ...baseCandidate,
      weightedSurvivalProb: 0.55,
      fptProb: 0.55,
      blendedProb: 0.55,
      posteriorProb: 0.55,
    });
    assert.equal(weak.approve, false);
    assert.ok(weak.verdict === 'VETO' || weak.verdict === 'HOLD');
  });

  it('never approves when the council is blocked or EV is non-positive', () => {
    const agent = new UniversalLearningAgent();
    assert.equal(agent.decide({ ...baseCandidate, councilVerdict: 'HOLD' }).approve, false);
    assert.equal(agent.decide({ ...baseCandidate, ev: -0.05 }).approve, false);
    assert.equal(agent.decide({ ...baseCandidate, hardVetoes: 1 }).approve, false);
  });

  it('learns from a closed trade and increases its sample count', () => {
    const agent = new UniversalLearningAgent();
    const before = agent.getDiagnostics().samples;
    const result = agent.learnFromClosedTrade(sampleClosedTrade({ outcome: 'win' }));
    assert.equal(result.updated, true);
    assert.equal(agent.getDiagnostics().samples, before + 1);
  });
});

describe('trade ledger', () => {
  it('stores a decision, closes it once, and ignores duplicate settlements', () => {
    const id = TRADE_LEDGER.recordDecision({
      mode: 'shadow',
      contractId: `test_${Date.now()}`,
      symbol: 'R_100',
      direction: 'UPPER',
      barrier: '+0.50%',
      barrierLevel: 100.5,
      durationSec: 120,
      stake: 5,
      ask: 5,
      payout: 6.8,
      yieldPct: 36,
      breakEven: 0.735,
      councilVerdict: 'SHADOW_LAB',
      context: { windowId: 123, entryElapsedSec: 150, volRatio: 1.0 },
    });
    assert.ok(id.startsWith('tr_'));
    const contractId = `test_${Date.now()}_c`;
    TRADE_LEDGER.attachContract(id, contractId);
    const first = TRADE_LEDGER.close({
      mode: 'shadow',
      contractId,
      buyPrice: 5,
      sellPrice: 6.8,
      profit: 1.8,
      source: 'test',
    });
    assert.ok(first);
    assert.equal(first?.status, 'closed');
    assert.equal(first?.outcome, 'win');
    const second = TRADE_LEDGER.close({
      mode: 'shadow',
      contractId,
      buyPrice: 5,
      sellPrice: 6.8,
      profit: 1.8,
      source: 'test',
    });
    assert.equal(second, null);
  });
});

describe('matrix lab', () => {
  it('replays a window into arm statistics', () => {
    const windowId = 900000;
    const symbol = 'LAB_TEST';
    let price = 100;
    for (let sec = 0; sec <= 300; sec += 2) {
      price += Math.sin(sec / 7) * 0.04;
      DATA_COLLECTOR.recordTick(windowId, symbol, windowId + sec, Number(price.toFixed(4)), sec);
    }
    DATA_COLLECTOR.flushBuffers();
    const arms = MATRIX_LAB.evaluateWindow(windowId, symbol, true);
    assert.ok(arms > 0, 'dense replay must evaluate arms');
    const stats = MATRIX_LAB.getArmStats(symbol, 5);
    assert.ok(stats.length > 0);
    assert.ok(stats[0].cfTrials > 0);
  });
});

describe('pattern lab statistics', () => {
  it('treats a uniform digit distribution as no edge', () => {
    const p = chiSquarePValue(9, 9);
    assert.ok(p > 0.1, 'uniform chi-square must not look significant');
  });
  it('flags an extreme runs count as significant', () => {
    const p = runsTestPValue(200, 200, 400);
    assert.ok(p < 0.05);
    const normal = runsTestPValue(200, 200, 201);
    assert.ok(normal > 0.5);
  });
});

describe('post-trade learning pipeline', () => {
  it('learns from a closed trade exactly once and records a lesson', () => {
    const trade = sampleClosedTrade({ id: 'tr_pipeline_test', contract_id: 'c_pipeline_test' });
    const before = LEARNING_ORCHESTRATOR.getStats().tradesLearned;
    LEARNING_ORCHESTRATOR.onTradeClosed(trade);
    const after = LEARNING_ORCHESTRATOR.getStats().tradesLearned;
    assert.ok(after >= before + 1);
  });
});

describe('strict market policy and scoped rankings', () => {
  it('persists the selection and scopes outcomes and pending learning without discarding history', () => {
    const original = getMarketPolicy();
    const ids: string[] = [];
    const db = DATA_COLLECTOR.getDb();
    const close = (symbol: string, profit: number, elapsed: number) => {
      const contractId = `market_test_${Math.random()}`;
      const id = TRADE_LEDGER.recordDecision({ mode: 'shadow', symbol, stake: 10, entryElapsedSec: elapsed });
      ids.push(id);
      TRADE_LEDGER.attachContract(id, contractId);
      TRADE_LEDGER.close({ mode: 'shadow', contractId, buyPrice: 10, sellPrice: 10 + profit, profit, source: 'test' });
    };
    try {
      saveMarketPolicy({ autoTradeMarkets: ['TEST_A', ' TEST_A ', 'TEST_B'], learnAllMarkets: false });
      assert.deepEqual(getMarketPolicy().autoTradeMarkets, ['TEST_A', 'TEST_B']);
      assert.throws(() => saveMarketPolicy({ autoTradeMarkets: ['TEST_A', '*'], learnAllMarkets: true }));
      assert.equal(canLearnMarket('TEST_C'), false);
      assert.equal(canLearnMarket('TEST_B'), true);
      assert.equal(canAutoTradeMarket('TEST_A'), true);
      assert.equal(canAutoTradeMarket('TEST_C'), false);
      assert.deepEqual(getSelectedMarketUniverse('TEST_C', true), ['TEST_A', 'TEST_B']);
      assert.deepEqual(getSelectedMarketUniverse('TEST_B', false), ['TEST_B']);
      assert.deepEqual(getSelectedMarketUniverse('TEST_C', false), [],
        'manual preview must not stream or scan an unselected stale symbol');
      close('TEST_A', 2, 149);
      close('TEST_A', -10, 141);
      close('TEST_C', 2, 170);
      assert.deepEqual(getMarketRankings().entries.map(({ symbol, entrySec, trials, wins }) =>
        ({ symbol, entrySec, trials, wins })), [{ symbol: 'TEST_A', entrySec: 140, trials: 2, wins: 1 }]);
      assert.equal(TRADE_LEDGER.getUnlearnedClosed(1000).filter(t => ids.includes(t.id)).length, 2);
      saveMarketPolicy({ learnAllMarkets: true });
      assert.equal(canLearnMarket('TEST_C'), true);
      assert.equal(canAutoTradeMarket('TEST_C'), false);
      assert.deepEqual(getSelectedMarketUniverse('TEST_C', true), ['TEST_A', 'TEST_B'],
        'learning from all markets must never widen the War Room scan or execution universe');
      assert.equal(getMarketRankings().markets.some(row => row.symbol === 'TEST_C'), true);
      assert.equal(TRADE_LEDGER.getUnlearnedClosed(1000).filter(t => ids.includes(t.id)).length, 3);
      saveMarketPolicy({ autoTradeMarkets: [], learnAllMarkets: false });
      assert.deepEqual(getMarketRankings(), { markets: [], entries: [] });
      assert.equal(canAutoTradeMarket('TEST_A'), false); // A previously eligible quote is now blocked.
      assert.deepEqual(getSelectedMarketUniverse('TEST_A', true), [],
        'an empty selection must fail closed for the entire scan and execution universe');
    } finally {
      for (const id of ids) db.prepare('DELETE FROM trades WHERE id = ?').run(id);
      saveMarketPolicy(original);
    }
  });

  it('favors well-supported wins and waits only for stronger, executable future entry buckets', () => {
    assert.ok(winConfidence(18, 20) > winConfidence(1, 1));
    const entries = [
      { entrySec: 140, score: 0.3, trials: 10 },
      { entrySec: 160, score: 0.6, trials: 12 },
      { entrySec: 180, score: 0.8, trials: 2 },
    ];
    assert.equal(shouldPreferLaterEntry(entries, 145, () => true), true);
    assert.equal(shouldPreferLaterEntry(entries, 145, () => false), false);
    assert.equal(shouldPreferLaterEntry(entries, 160, () => true), false);
  });
});
