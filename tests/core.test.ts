import { canAutoTradeMarket, canLearnMarket, getMarketPolicy, getMarketRankings, getSelectedMarketUniverse, saveMarketPolicy, shouldPreferLaterEntry, winConfidence } from '../server/marketPolicy.ts';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WINDOW_TOGGLES,
  evaluateMatrixCell,
  firstPassageSurvivalProb,
  getChronometerState,
  isDurationAllowedByToggles,
  RECON_TRACKER,
  ReconTracker,
  type MatrixCellEvaluation,
} from '../server/windowMatrix.ts';
import {
  adjustedSurvivalProb,
  computeAdaptiveKellyRisk,
  computeImpliedVolEdge,
  computeMicrostructureMetrics,
  evaluateDynamicExit,
  evaluateMacroCalendar,
  getDerivSubmarketProfile,
  preRankProposalPairs,
} from '../server/derivStrategies.ts';
import { evaluateAll20Agents } from '../server/agentsNotouch.ts';
import {
  DerivSessionBridge,
  isValidDerivAppId,
  parseDerivFallbackInput,
} from '../server/derivService.ts';
import {
  computeExecutableSlots,
  parseMaxOpenPositions,
  STRICT_SETTINGS_KEY,
} from '../server/positionLimits.ts';
import { runWithAccount, SYSTEM_SCOPE } from '../server/accountScope.ts';
import { DATA_COLLECTOR } from '../server/dataCollector.ts';
import { TRADE_LEDGER, TradeRow } from '../server/tradeLedger.ts';
import { MATRIX_LAB } from '../server/matrixLab.ts';
import { PAPER_BROKER, PAYOUT_MODEL } from '../server/shadowBroker.ts';
import { UniversalLearningAgent } from '../server/learningAgent.ts';
import { chiSquarePValue, runsTestPValue } from '../server/patternLab.ts';
import { LEARNING_ORCHESTRATOR } from '../server/learningOrchestrator.ts';
import { LEARNING_ENGINE } from '../server/selfLearningEngine.ts';
import { RL_POLICY } from '../server/rlPolicy.ts';
import {
  DEFAULT_CONTRACT_TOGGLES,
  accumulatorMetrics,
  dualBarrierSurvivalProb,
  evaluateContractProbability,
  terminalBarrierWinProb,
} from '../server/contractTypes.ts';
import {
  scoreSignalProfitability,
  selectOptimalProfitPortfolio,
  WAR_ROOM_MANAGER,
  type PortfolioCandidate,
} from '../server/warRoomCouncil.ts';
import {
  computeContractTimerState,
  formatCountdownSeconds,
  parseLongcodeDurationSec,
  parseShortcodeTiming,
} from '../src/utils/contractTimer.ts';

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

  it('parses bearer token and OAuth code URLs', async () => {
    const bearer = parseDerivFallbackInput('pat_test_token_123456');
    assert.equal(bearer.kind, 'bearer');

    const wrappedPat = parseDerivFallbackInput('Bearer pat_abc123\n  def456');
    assert.equal(wrappedPat.kind, 'bearer');
    if (wrappedPat.kind === 'bearer') {
      assert.equal(wrappedPat.token, 'pat_abc123def456');
    }

    const oauth = parseDerivFallbackInput('https://example.com/auth/callback?code=abc123&state=xyz');
    assert.equal(oauth.kind, 'oauth_code');
    if (oauth.kind === 'oauth_code') {
      assert.equal(oauth.code, 'abc123');
      assert.equal(oauth.state, 'xyz');
    }

    const bridge = new DerivSessionBridge('test-sid');
    await assert.rejects(
      () => bridge.authorizeBearerToken('pat_2f90d9671c7ecf2d539e0526f91aface'),
      /Deriv App ID required/i
    );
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
    const prevPolicy = getMarketPolicy();
    const windowId = 900000;
    const symbol = 'LAB_TEST';
    try {
      saveMarketPolicy({ autoTradeMarkets: [symbol], learnAllMarkets: false });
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
    } finally {
      saveMarketPolicy(prevPolicy);
    }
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
    const prevPolicy = getMarketPolicy();
    try {
      const trade = sampleClosedTrade({ id: 'tr_pipeline_test', contract_id: 'c_pipeline_test' });
      saveMarketPolicy({ autoTradeMarkets: [trade.symbol], learnAllMarkets: false });
      const before = LEARNING_ORCHESTRATOR.getStats().tradesLearned;
      LEARNING_ORCHESTRATOR.onTradeClosed(trade);
      const after = LEARNING_ORCHESTRATOR.getStats().tradesLearned;
      assert.ok(after >= before + 1);
    } finally {
      saveMarketPolicy(prevPolicy);
    }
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

  it('keeps learnAllMarkets OFF automatically until explicitly turned ON (including legacy saved rows)', () => {
    const db = DATA_COLLECTOR.getDb();
    const original = getMarketPolicy();
    try {
      // Fresh DB without market_policy row defaults to OFF
      db.prepare("DELETE FROM system_settings WHERE setting_key = 'market_policy'").run();
      assert.deepEqual(getMarketPolicy(), { autoTradeMarkets: [], learnAllMarkets: false });

      // Saving only autoTradeMarkets keeps learnAllMarkets OFF
      const afterMarkets = saveMarketPolicy({ autoTradeMarkets: ['R_100'] });
      assert.equal(afterMarkets.learnAllMarkets, false);
      assert.equal(getMarketPolicy().learnAllMarkets, false);

      // Legacy row that had learnAllMarkets: true without explicit user flag stays OFF
      DATA_COLLECTOR.saveSystemSetting('market_policy', { autoTradeMarkets: ['R_100'], learnAllMarkets: true });
      assert.equal(getMarketPolicy().learnAllMarkets, false);

      // Explicitly turning it ON persists and stays ON across subsequent market edits until turned OFF
      const enabled = saveMarketPolicy({ learnAllMarkets: true });
      assert.equal(enabled.learnAllMarkets, true);
      assert.equal(getMarketPolicy().learnAllMarkets, true);
      assert.equal(saveMarketPolicy({ autoTradeMarkets: ['R_100', 'R_75'] }).learnAllMarkets, true);

      // Turning it back OFF persists OFF
      assert.equal(saveMarketPolicy({ learnAllMarkets: false }).learnAllMarkets, false);
      assert.equal(getMarketPolicy().learnAllMarkets, false);
    } finally {
      db.prepare("DELETE FROM system_settings WHERE setting_key = 'market_policy'").run();
      if (original.autoTradeMarkets.length > 0 || original.learnAllMarkets) {
        saveMarketPolicy(original);
      }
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

describe('background shadow matrix execution scoping and gating', () => {
  it('stays halted when War Room is STANDBY and runs strictly on selected markets at saved stake when active', () => {
    const testAcct = 'DOT99998888';
    const nowSec = Math.floor(Date.now() / 1000);
    const db = DATA_COLLECTOR.getDb();

    // Feed live ticks for one selected market and one unselected market
    for (let i = 0; i < 6; i++) {
      const ts = nowSec - (5 - i);
      RECON_TRACKER.ingestTick('TEST_SHD_SEL', 100 + i * 0.03, ts);
      RECON_TRACKER.ingestTick('TEST_SHD_UNSEL', 200 + i * 0.04, ts);
    }

    try {
      // With War Room controllers in STANDBY, normal runShadowCycle must open 0 contracts
      assert.equal(WAR_ROOM_MANAGER.getActiveShadowTargets().length, 0);
      const standbyRun = MATRIX_LAB.runShadowCycle();
      assert.equal(standbyRun.opened, 0);

      // When active on selectedMarkets = ['TEST_SHD_SEL'] with saved stake 3.75:
      // even without pre-seeded shadow_arms, it synthesizes & opens across config matrix
      // strictly on TEST_SHD_SEL at stake 3.75, and never on TEST_SHD_UNSEL.
      const activeRun = MATRIX_LAB.runShadowCycle({
        force: true,
        account: testAcct,
        stake: 3.75,
        maxOpenPositions: 1,
        selectedMarkets: ['TEST_SHD_SEL'],
      });
      assert.ok(activeRun.opened >= 1, 'active shadow cycle must open matrix trades on selected market');

      const opened = PAPER_BROKER.getOpenContracts().filter((c) => c.account === testAcct);
      assert.ok(opened.length >= 1);
      for (const c of opened) {
        assert.equal(c.symbol, 'TEST_SHD_SEL');
        assert.equal(c.stake, 3.75);
      }
      assert.equal(opened.some((c) => c.symbol === 'TEST_SHD_UNSEL'), false);

      // Empty selectedMarkets fails closed
      const emptyRun = MATRIX_LAB.runShadowCycle({
        force: true,
        account: testAcct,
        stake: 3.75,
        selectedMarkets: [],
      });
      assert.equal(emptyRun.opened, 0);
    } finally {
      for (const c of PAPER_BROKER.getOpenContracts().filter((x) => x.account === testAcct)) {
        PAPER_BROKER.discard(c);
      }
      db.prepare('DELETE FROM trades WHERE account = ?').run(testAcct);
    }
  });
});

describe('multi-signal per market and profit prioritization', () => {
  function makeCell(overrides: Partial<MatrixCellEvaluation> = {}): MatrixCellEvaluation {
    return {
      windowId: 1000,
      elapsedSec: 150,
      phase: 'SNIPER_EARLY_120_180',
      symbol: 'R_100',
      durationVal: 120,
      durationUnit: 's',
      durationSecEquiv: 120,
      barrier: '+0.60',
      direction: 'UPPER',
      barrierDistance: 0.6,
      spot: 100,
      askPrice: 10,
      payout: 14.5,
      yieldPct: 45,
      breakEvenWinProb: 10 / 14.5,
      fptSurvivalProb: 0.84,
      posteriorSurvivalProb: 0.82,
      blendedSurvivalProb: 0.83,
      expectedValuePerDollar: 0.2,
      kellyFraction: 0.02,
      archetypeTag: 'BALANCED',
      score: 18,
      ...overrides,
    };
  }

  it('allows multiple distinct signals on the same market up to slots and ranks by profitability', () => {
    const makeCandidate = (
      symbol: string,
      barrier: string,
      direction: 'UPPER' | 'LOWER',
      durationSecEquiv: number,
      payout: number,
      fptSurvivalProb: number
    ): PortfolioCandidate => {
      const cell = makeCell({
        symbol,
        barrier,
        direction,
        durationSecEquiv,
        durationVal: durationSecEquiv,
        payout,
        askPrice: 10,
        yieldPct: Number((((payout - 10) / 10) * 100).toFixed(2)),
        breakEvenWinProb: 10 / payout,
        fptSurvivalProb,
        posteriorSurvivalProb: fptSurvivalProb,
        blendedSurvivalProb: fptSurvivalProb,
      });
      const scored = scoreSignalProfitability({
        cell,
        weightedSurvivalProb: fptSurvivalProb,
        approvals: 18,
      });
      return {
        symbol,
        cell,
        profitUtility: scored.profitUtility,
        expectedEv: scored.expectedEv,
        probEdge: scored.probEdge,
      };
    };

    const sig1HighProfitUpper = makeCandidate('RDBEAR', '+0.60', 'UPPER', 120, 15.2, 0.86);
    const sig2OppDirHedge = makeCandidate('RDBEAR', '-0.60', 'LOWER', 120, 14.8, 0.85);
    const sig3NearDupUpper = makeCandidate('RDBEAR', '+0.62', 'UPPER', 125, 14.1, 0.81);
    const sig4WiderBarrier = makeCandidate('RDBEAR', '+1.10', 'UPPER', 180, 13.8, 0.88);
    const sig5LowerEvOtherMkt = makeCandidate('R_75', '+0.80', 'UPPER', 180, 12.6, 0.84);

    const { selected, blockedDuplicates } = selectOptimalProfitPortfolio({
      executable: [sig3NearDupUpper, sig5LowerEvOtherMkt, sig4WiderBarrier, sig2OppDirHedge, sig1HighProfitUpper],
      slots: 3,
      existingOpen: [],
      allowMarket: () => true,
    });

    assert.equal(selected.length, 3);
    // Top profit signal first, then opposite-direction hedge bonus on RDBEAR, then distinct tier/market
    assert.equal(selected[0].cell.barrier, '+0.60');
    assert.equal(selected[1].cell.barrier, '-0.60');
    assert.equal(selected[1].symbol, 'RDBEAR');
    // Near duplicate (+0.62 UPPER ~125s vs +0.60 UPPER ~120s) must be skipped
    assert.ok(blockedDuplicates >= 1);
    assert.equal(selected.some((s) => s.cell.barrier === '+0.62'), false);
  });

  it('respects existing open contracts on the same market when filtering duplicates', () => {
    const cell = makeCell({ symbol: 'RDBEAR', spot: 890, barrier: '891.0', direction: 'UPPER', durationSecEquiv: 120 });
    const cand: PortfolioCandidate = {
      symbol: 'RDBEAR',
      cell,
      profitUtility: 25,
      expectedEv: 0.25,
      probEdge: 0.15,
    };

    const { selected, blockedDuplicates } = selectOptimalProfitPortfolio({
      executable: [cand],
      slots: 2,
      existingOpen: [{ symbol: 'RDBEAR', barrierLevel: 891.01, direction: 'UPPER', durationSec: 120 }],
      allowMarket: () => true,
    });
    assert.equal(selected.length, 0);
    assert.equal(blockedDuplicates, 1);
  });
});

describe('open-position intelligent countdown timer', () => {
  it('parses shortcode epochs, longcode durations, and computes countdown state accurately', () => {
    assert.deepEqual(parseShortcodeTiming('NOTOUCH_R_100_10_1764631200_1764631320_S0P_0'), {
      startSec: 1764631200,
      expirySec: 1764631320,
    });
    assert.equal(parseLongcodeDurationSec('Win payout if Bear Market Index does not touch 887.16 at any time during the next 2 minutes.'), 120);
    assert.equal(formatCountdownSeconds(75), '01:15');
    assert.equal(formatCountdownSeconds(3661), '1:01:01');

    // Server clock offset of +5000ms means contract started 90s ago and has 30s left of 120s
    const startSec = 1764631200;
    const expirySec = 1764631320;
    const clientNowMs = (startSec + 85) * 1000;
    const state = computeContractTimerState(
      {
        date_start: startSec,
        date_expiry: expirySec,
        buy_price: 10,
        profit: 2.5,
        current_spot: 889.0,
        entry_spot: 889.2,
        barrier: 887.1,
      },
      clientNowMs,
      5000,
      2.5
    );
    assert.equal(state.totalDurationSec, 120);
    assert.equal(state.remainingSec, 30);
    assert.equal(state.progressPct, 75);
    assert.equal(state.countdownText, '00:30');
    assert.equal(state.phase, 'THETA_LOCK');

    // Near barrier + negative P/L flags AT_RISK
    const riskState = computeContractTimerState(
      {
        date_start: startSec,
        date_expiry: expirySec,
        buy_price: 10,
        profit: -4.0,
        current_spot: 887.3,
        entry_spot: 889.2,
        barrier: 887.1,
      },
      (startSec + 60) * 1000,
      0
    );
    assert.equal(riskState.phase, 'AT_RISK');

    // Expired triggers SETTLING
    const settlingState = computeContractTimerState(
      { date_start: startSec, date_expiry: expirySec },
      (expirySec + 3) * 1000,
      0
    );
    assert.equal(settlingState.phase, 'SETTLING');
    assert.equal(settlingState.countdownText, '00:00');
  });
});

describe('universal learning agent guard toggle and strict shadow stake enforcement', () => {
  it('toggles Guard ON and OFF cleanly with FINAL_ARBITER / OFF authority and persists across reload', () => {
    const scope = 'VRT_GUARD_TEST';
    const agent = new UniversalLearningAgent();
    agent.init();
    try {
      runWithAccount(scope, () => {
        const onCfg = agent.setEnabled(true);
        assert.equal(onCfg.enabled, true);
        assert.equal(onCfg.authority, 'FINAL_ARBITER');
        assert.equal(agent.isEnabled(), true);

        agent.reload();
        assert.equal(agent.isEnabled(), true);
        assert.equal(agent.getDiagnostics().config.authority, 'FINAL_ARBITER');

        const offCfg = agent.setEnabled(false);
        assert.equal(offCfg.enabled, false);
        assert.equal(offCfg.authority, 'OFF');
        assert.equal(agent.isEnabled(), false);

        agent.reload();
        assert.equal(agent.isEnabled(), false);
        assert.equal(agent.getDiagnostics().config.authority, 'OFF');
      });
    } finally {
      DATA_COLLECTOR.getDb().prepare("DELETE FROM system_settings WHERE account = ?").run(scope);
    }
  });

  it('strictly enforces the saved War Room stake on every shadow trade and updates immediately when changed', async () => {
    const prevPolicy = getMarketPolicy();
    const ctrl = WAR_ROOM_MANAGER.getController(null, undefined);
    const nowSec = Math.floor(Date.now() / 1000);
    const db = DATA_COLLECTOR.getDb();

    for (let i = 0; i < 6; i++) {
      RECON_TRACKER.ingestTick('TEST_STRICT_STK', 100 + i * 0.02, nowSec - (5 - i));
    }

    try {
      saveMarketPolicy({ autoTradeMarkets: ['TEST_STRICT_STK'] });
      ctrl.reloadMarketPolicy();

      // Save stake = 0.75 in War Room and run in SHADOW mode
      ctrl.updateSettings({ stake: 0.75, maxOpenPositions: 5, mode: 'SHADOW' });
      const activeTargets = WAR_ROOM_MANAGER.getActiveShadowTargets();
      assert.equal(activeTargets.length, 1);
      assert.equal(activeTargets[0].stake, 0.75);

      const firstRun = MATRIX_LAB.runShadowCycle();
      const openedFirst = PAPER_BROKER.getOpenContracts().filter(
        (c) => c.account === SYSTEM_SCOPE && c.symbol === 'TEST_STRICT_STK'
      );
      assert.ok(
        firstRun.opened >= 1 || openedFirst.length >= 1,
        'shadow cycle must open trades when War Room is active'
      );
      for (const c of openedFirst) {
        assert.equal(c.stake, 0.75);
      }

      // Now update War Room stake to 1.85 and verify strictSaved override works immediately
      DATA_COLLECTOR.saveSystemSetting(STRICT_SETTINGS_KEY, {
        stake: 1.85,
        maxOpenPositions: 5,
        savedAt: Date.now() + 1000,
      });
      // Reset cooldown for second immediate test check by running active target cycle via force=false after clearing contracts
      for (const c of openedFirst) {
        PAPER_BROKER.discard(c);
      }
      const secondRun = MATRIX_LAB.runShadowCycle({
        force: true,
        account: SYSTEM_SCOPE,
        selectedMarkets: ['TEST_STRICT_STK'],
      });
      assert.ok(secondRun.opened >= 1);
      const openedSecond = PAPER_BROKER.getOpenContracts().filter(
        (c) => c.account === SYSTEM_SCOPE && c.symbol === 'TEST_STRICT_STK'
      );
      assert.ok(openedSecond.length >= 1);
      for (const c of openedSecond) {
        assert.equal(c.stake, 1.85);
      }
    } finally {
      ctrl.updateSettings({ mode: 'STANDBY' });
      await WAR_ROOM_MANAGER.shutdownPublicFeed();
      for (const c of PAPER_BROKER.getOpenContracts().filter((x) => x.symbol === 'TEST_STRICT_STK')) {
        PAPER_BROKER.discard(c);
      }
      saveMarketPolicy({ autoTradeMarkets: prevPolicy.autoTradeMarkets, learnAllMarkets: prevPolicy.learnAllMarkets });
      db.prepare("DELETE FROM trades WHERE symbol = 'TEST_STRICT_STK'").run();
    }
  });
});

describe('zero-execution fixes & War Room systemLogs telemetry', () => {
  it('UniversalLearningAgent does not pull high-survival NOTOUCH contracts below break-even on cold-start LinUCB', () => {
    const agent = new UniversalLearningAgent();
    // Typical live Deriv NOTOUCH contract: +16% yield => breakEven ~ 0.862, FPT ~ 0.90, EV ~ +5%
    const decision = agent.decide({
      symbol: 'R_75',
      direction: 'UPPER',
      barrier: '+41812.88',
      durationSec: 120,
      stake: 10,
      ask: 10,
      payout: 11.61,
      breakEven: 10 / 11.61,
      fptProb: 0.905,
      posteriorProb: 0.902,
      blendedProb: 0.904,
      ev: 0.049,
      kelly: 0.03,
      elapsedSec: 163,
      volRatio: 0.92,
      hurst: 0.45,
      driftPerSec: -0.01,
      tickVelocity: -0.02,
      approvals: 16,
      hardVetoes: 0,
      weightedSurvivalProb: 0.901,
      linucbScore: 0.0,
      councilVerdict: 'EXECUTE',
    });
    assert.equal(decision.approve, true, `Expected approval, got ${decision.verdict}: ${decision.rationale}`);
    assert.ok(decision.pWin > 10 / 11.61, `Expected pWin (${decision.pWin}) > breakEven (${(10 / 11.61).toFixed(4)})`);
  });

  it('records War Room systemLogs for mode changes, skipped non-autonomous pulses, and supports clearing logs', async () => {
    const ctrl = WAR_ROOM_MANAGER.getController(null, undefined);
    try {
      ctrl.clearSystemLogs();
      assert.equal(ctrl.getSystemLogs().length, 0);

      ctrl.updateSettings({ mode: 'SHADOW', stake: 10, maxOpenPositions: 1 });
      await ctrl.runSingleCycle(true);

      const logs = ctrl.getSystemLogs();
      assert.ok(logs.length >= 2, 'expected MODE and SKIP telemetry entries');
      assert.ok(logs.some((l) => l.category === 'MODE'), 'expected MODE transition log');
      assert.ok(
        logs.some((l) => l.level === 'SKIP'),
        'expected explicit SKIP telemetry entry explaining why live order did not execute'
      );

      ctrl.clearSystemLogs();
      assert.equal(ctrl.getSystemLogs().length, 0);
    } finally {
      ctrl.updateSettings({ mode: 'STANDBY' });
      await WAR_ROOM_MANAGER.shutdownPublicFeed();
    }
  });
});

describe('full 5m window toggle & multi-horizon integration', () => {
  it('opens Min 0-2 execution gates only when allowFull5mWindow is true while preserving settlement lock', () => {
    const base = 3000;
    const lockedOpen = getChronometerState(base + 30);
    assert.equal(lockedOpen.phase, 'RECON_MIN_0_2');
    assert.equal(lockedOpen.executionGateOpen, false);
    assert.equal(lockedOpen.full5mEnabled, false);

    const open0_60 = getChronometerState(base + 30, { allowFull5mWindow: true });
    assert.equal(open0_60.phase, 'FULL_5M_OPEN_0_60');
    assert.equal(open0_60.executionGateOpen, true);
    assert.equal(open0_60.full5mEnabled, true);

    const open60_120 = getChronometerState(base + 90, { allowFull5mWindow: true });
    assert.equal(open60_120.phase, 'FULL_5M_BUILD_60_120');
    assert.equal(open60_120.executionGateOpen, true);
    assert.equal(open60_120.full5mEnabled, true);

    const settleLock = getChronometerState(base + 297, { allowFull5mWindow: true });
    assert.equal(settleLock.phase, 'SETTLEMENT_LOCK_295_300');
    assert.equal(settleLock.executionGateOpen, false);
  });

  it('ReconTracker.summarizeWithCarryover stabilizes baseline during early 5m ticks only when enabled', () => {
    const tracker = new ReconTracker();
    const prevWindow = 6000;
    const currWindow = 6300;
    for (let i = 0; i < 8; i++) {
      tracker.ingestTick('CARRY_SYM', 100 + (i % 2 === 0 ? 0.15 : -0.15), prevWindow + 10 + i * 5);
    }
    tracker.ingestTick('CARRY_SYM', 100.05, currWindow + 4);
    tracker.ingestTick('CARRY_SYM', 100.07, currWindow + 8);

    const withoutCarry = tracker.summarizeWithCarryover('CARRY_SYM', currWindow, false);
    assert.equal(withoutCarry.tickCount, 2);

    const withCarry = tracker.summarizeWithCarryover('CARRY_SYM', currWindow, true);
    assert.ok(withCarry.tickCount >= 6);
    assert.ok(withCarry.reconSigmaPerSqrtS > 0);
  });

  it('evaluateAll20Agents respects allowFull5mWindow for early 0-120s and 5m duration setups', () => {
    const tracker = new ReconTracker();
    const winStart = 9000;
    for (let i = 0; i < 12; i++) {
      tracker.ingestTick('R_100', 100 + Math.sin(i * 0.4) * 0.03, winStart + i * 3);
    }
    const recon = tracker.summarizeWithCarryover('R_100', winStart, true);
    const chronoOff = getChronometerState(winStart + 45, { allowFull5mWindow: false });
    const chronoOn = getChronometerState(winStart + 45, { allowFull5mWindow: true });
    const cell: MatrixCellEvaluation = {
      windowId: winStart,
      elapsedSec: 45,
      phase: chronoOn.phase,
      symbol: 'R_100',
      durationVal: 5,
      durationUnit: 'm',
      durationSecEquiv: 300,
      barrier: '+2.50',
      direction: 'UPPER',
      barrierDistance: 2.5,
      spot: recon.currentPrice,
      askPrice: 10,
      payout: 12.8,
      yieldPct: 28,
      breakEvenWinProb: 10 / 12.8,
      fptSurvivalProb: 0.89,
      posteriorSurvivalProb: 0.87,
      blendedSurvivalProb: 0.88,
      expectedValuePerDollar: 0.126,
      kellyFraction: 0.04,
      archetypeTag: 'FULL_5M_EARLY_ENTRY',
      score: 14,
    };

    const disabledRes = evaluateAll20Agents({
      chrono: chronoOff,
      recon,
      cell: { ...cell, phase: chronoOff.phase },
      wsPingMs: 25,
      oauthValid: true,
      accountBalance: 1000,
      stake: 10,
      allowFull5mWindow: false,
    });
    assert.equal(disabledRes.hardVetoes >= 1, true);
    assert.equal(disabledRes.consensusVerdict, 'VETO');

    const enabledRes = evaluateAll20Agents({
      chrono: chronoOn,
      recon,
      cell,
      wsPingMs: 25,
      oauthValid: true,
      accountBalance: 1000,
      stake: 10,
      allowFull5mWindow: true,
    });
    assert.equal(enabledRes.hardVetoes, 0, `Unexpected hard veto: ${enabledRes.votes.filter((v) => v.verdict === 'VETO').map((v) => v.argument).join('; ')}`);
    assert.ok(enabledRes.approvals >= 13, `Expected >= 13 approvals, got ${enabledRes.approvals}`);
    assert.equal(enabledRes.consensusVerdict, 'EXECUTE');
  });

  it('persists allowFull5mWindow in WarRoomController settings and propagates to shadow target', async () => {
    const ctrl = WAR_ROOM_MANAGER.getController(null, undefined);
    try {
      ctrl.updateSettings({ mode: 'SHADOW', allowFull5mWindow: true, stake: 2.5, maxOpenPositions: 1 });
      const snap = ctrl.getSnapshot();
      assert.equal(snap.settings.allowFull5mWindow, true);
      assert.equal(snap.chrono.full5mEnabled, true);

      const shadowTargets = WAR_ROOM_MANAGER.getActiveShadowTargets();
      assert.equal(shadowTargets.length, 1);
      assert.equal(shadowTargets[0].allowFull5mWindow, true);

      ctrl.reloadStrictSettings();
      assert.equal(ctrl.getSnapshot().settings.allowFull5mWindow, true);

      ctrl.updateSettings({ allowFull5mWindow: false });
      assert.equal(ctrl.getSnapshot().settings.allowFull5mWindow, false);
      assert.equal(ctrl.getSnapshot().chrono.full5mEnabled, false);
      assert.equal(WAR_ROOM_MANAGER.getActiveShadowTargets()[0].allowFull5mWindow, false);
    } finally {
      ctrl.updateSettings({ mode: 'STANDBY', allowFull5mWindow: false });
      await WAR_ROOM_MANAGER.shutdownPublicFeed();
    }
  });
});

describe('all-window toggles (Last-3m, Full-5m, 15m, 30m, 1h, 4h+) & RateLimit protection', () => {
  it('routes execution gates and durations across all 6 independent window toggles', () => {
    const base = 3000;
    // Default keeps Last-3m ON and all extended OFF
    assert.equal(DEFAULT_WINDOW_TOGGLES.allowLast3mWindow, true);
    assert.equal(DEFAULT_WINDOW_TOGGLES.allow15mWindow, false);

    // Extended window ON while Last-3m OFF stays open even during Min 0-2 and 295-300s settlement buffer
    const extOnlyChrono = getChronometerState(base + 297, {
      allowLast3mWindow: false,
      allowFull5mWindow: false,
      allow15mWindow: true,
    });
    assert.equal(extOnlyChrono.phase, 'MULTI_WINDOW_OPEN');
    assert.equal(extOnlyChrono.executionGateOpen, true);

    // Turning ALL windows OFF closes gate across entire cycle
    const allOffChrono = getChronometerState(base + 150, {
      allowLast3mWindow: false,
      allowFull5mWindow: false,
      allow15mWindow: false,
      allow30mWindow: false,
      allow1hWindow: false,
      allow4hWindow: false,
    });
    assert.equal(allOffChrono.executionGateOpen, false);

    // Check isDurationAllowedByToggles for every horizon bucket
    const togglesAll = {
      allowLast3mWindow: true,
      allowFull5mWindow: true,
      allow15mWindow: true,
      allow30mWindow: true,
      allow1hWindow: true,
      allow4hWindow: true,
    };
    const openAt150 = getChronometerState(base + 150, togglesAll);
    assert.equal(isDurationAllowedByToggles(120, openAt150, togglesAll).allowed, true);
    assert.equal(isDurationAllowedByToggles(300, openAt150, togglesAll).allowed, true);
    assert.equal(isDurationAllowedByToggles(900, openAt150, togglesAll).allowed, true);
    assert.equal(isDurationAllowedByToggles(1800, openAt150, togglesAll).allowed, true);
    assert.equal(isDurationAllowedByToggles(3600, openAt150, togglesAll).allowed, true);
    assert.equal(isDurationAllowedByToggles(14400, openAt150, togglesAll).allowed, true);

    // Disabling 15m specifically rejects 900s while keeping 1h allowed
    const only1h = { ...DEFAULT_WINDOW_TOGGLES, allowLast3mWindow: false, allow1hWindow: true };
    assert.equal(isDurationAllowedByToggles(900, openAt150, only1h).allowed, false);
    assert.equal(isDurationAllowedByToggles(3600, openAt150, only1h).allowed, true);
  });

  it('persists and propagates all 6 window toggle flags through WarRoomController', async () => {
    const ctrl = WAR_ROOM_MANAGER.getController(null, undefined);
    try {
      ctrl.updateSettings({
        mode: 'SHADOW',
        allowLast3mWindow: true,
        allowFull5mWindow: true,
        allow15mWindow: true,
        allow30mWindow: true,
        allow1hWindow: true,
        allow4hWindow: true,
      });
      const snap = ctrl.getSnapshot();
      assert.equal(snap.settings.allow15mWindow, true);
      assert.equal(snap.settings.allow30mWindow, true);
      assert.equal(snap.settings.allow1hWindow, true);
      assert.equal(snap.settings.allow4hWindow, true);
      assert.deepEqual(snap.chrono.activeWindowLabels, ['Last-3m', 'Full-5m', '15m', '30m', '1h', '4h+']);

      const target = WAR_ROOM_MANAGER.getActiveShadowTargets()[0];
      assert.equal(target.windowToggles?.allow15mWindow, true);
      assert.equal(target.windowToggles?.allow4hWindow, true);

      ctrl.reloadStrictSettings();
      assert.equal(ctrl.getSnapshot().settings.allow1hWindow, true);
    } finally {
      ctrl.updateSettings({
        mode: 'STANDBY',
        ...DEFAULT_WINDOW_TOGGLES,
      });
      await WAR_ROOM_MANAGER.shutdownPublicFeed();
    }
  });

  it('caches proposals for 10s and enters exponential cooldown on Deriv RateLimit without hammering', async () => {
    const bridge = new DerivSessionBridge('rate-limit-test');
    let rpcCalls = 0;
    let shouldRateLimit = false;

    bridge.request = (async (payload: Record<string, unknown>) => {
      rpcCalls += 1;
      if (shouldRateLimit) {
        throw new Error('Deriv API [RateLimit]: You have reached the rate limit for proposal.');
      }
      return {
        proposal: {
          id: `prop_${rpcCalls}`,
          ask_price: 10,
          payout: 12.5,
          spot: 360.5,
          longcode: `Mock proposal ${String(payload.barrier || '')}`,
        },
      };
    }) as typeof bridge.request;

    // First scan prices 2 pairs -> 2 RPC calls
    const first = await bridge.priceProposalMatrix({
      symbol: 'R_50',
      stake: 10,
      barriers: [],
      durations: [],
      pairs: [
        { barrier: '+0.60', duration: 2, durationUnit: 'm' },
        { barrier: '-0.60', duration: 2, durationUnit: 'm' },
      ],
    });
    assert.equal(first.length, 2);
    assert.equal(rpcCalls, 2);

    // Immediate second scan uses 10s proposal cache -> 0 new RPC calls
    const second = await bridge.priceProposalMatrix({
      symbol: 'R_50',
      stake: 10,
      barriers: [],
      durations: [],
      pairs: [
        { barrier: '+0.60', duration: 2, durationUnit: 'm' },
        { barrier: '-0.60', duration: 2, durationUnit: 'm' },
      ],
    });
    assert.equal(second.length, 2);
    assert.equal(rpcCalls, 2);

    // RateLimit triggers cooldown and aborts remaining chunks/subsequent scan attempts
    shouldRateLimit = true;
    const rlFirst = await bridge.priceProposalMatrix({
      symbol: 'R_50',
      stake: 10,
      barriers: [],
      durations: [],
      forceFresh: true,
      pairs: [
        { barrier: '+0.80', duration: 3, durationUnit: 'm' },
        { barrier: '-0.80', duration: 3, durationUnit: 'm' },
      ],
    });
    assert.ok(rlFirst.some((q) => /RateLimit/i.test(q.error || '')));
    const status = bridge.getProposalRateLimitStatus();
    assert.equal(status.limited, true);
    assert.ok(status.remainingSec >= 15);

    const callsBeforeCooldownAttempt = rpcCalls;
    const rlBlocked = await bridge.priceProposalMatrix({
      symbol: 'R_50',
      stake: 10,
      barriers: [],
      durations: [],
      pairs: [{ barrier: '+0.95', duration: 5, durationUnit: 'm' }],
    });
    assert.equal(rpcCalls, callsBeforeCooldownAttempt, 'must not call Deriv RPC while cooldown is active');
    assert.ok(/cooldown/i.test(rlBlocked[0]?.error || ''));
  });
});

describe('10 deriv NOTOUCH quantitative strategies', () => {
  it('Strategy 1: extracts Deriv implied volatility edge via quote inversion and boosts evaluateMatrixCell', () => {
    // Low askPrice/payout => high implied sigma relative to low realized sigma
    const iv = computeImpliedVolEdge({
      barrierDistance: 2.0,
      realizedSigmaPerSqrtS: 0.08,
      durationSec: 120,
      askPrice: 10,
      payout: 13.5,
    });
    assert.ok(iv.impliedSigma > 0.08);
    assert.ok(iv.ivRatio > 1.1);
    assert.equal(iv.mispricedPositive, true);

    const tracker = new ReconTracker();
    const winStart = 12000;
    for (let i = 0; i < 12; i++) {
      tracker.ingestTick('R_100', 100 + (i % 2 === 0 ? 0.05 : -0.05), winStart + i * 2);
    }
    const recon = tracker.summarize('R_100', winStart);
    const chrono = getChronometerState(winStart + 150);
    const cell = evaluateMatrixCell({
      chrono,
      recon,
      symbol: 'R_100',
      barrier: '+2.00',
      durationVal: 2,
      durationUnit: 'm',
      spot: 100,
      askPrice: 10,
      payout: 13.5,
    });
    assert.ok((cell.ivRatio ?? 0) > 1.0);
    assert.ok((cell.impliedSigma ?? 0) > 0);
  });

  it('Strategy 2 & 3: applies Jump-Diffusion touch penalty and OU mean-reversion bonus', () => {
    // Tick stream with sudden persistent Poisson jump for JD75
    const jumpTicks = Array.from({ length: 20 }, (_, i) => ({
      epoch: 1000 + i,
      quote: 100 + (i >= 12 ? 4.5 : 0) + (i % 2 === 0 ? 0.02 : -0.02),
    }));
    const jumpMicro = computeMicrostructureMetrics(jumpTicks);
    assert.ok(jumpMicro.jumpRatio > 0.25);
    assert.ok(jumpMicro.jumpIntensityPerSec > 0);

    const jumpAdj = adjustedSurvivalProb({
      symbol: 'JD75',
      direction: 'UPPER',
      spot: 100,
      barrierDistance: 2.0,
      driftAwayPerSec: 0,
      sigmaPerSqrtSec: 0.12,
      durationSec: 120,
      hurstExponent: 0.52,
      micro: jumpMicro,
    });
    assert.ok(jumpAdj.jumpPenalty > 0);
    assert.ok(jumpAdj.adjustedProb < jumpAdj.baseFptProb);

    // Mean-reverting OU stream with spot displaced above equilibrium
    const ouTicks = Array.from({ length: 24 }, (_, i) => ({
      epoch: 2000 + i * 2,
      quote: 100 + (i % 2 === 0 ? 0.4 : -0.4),
    }));
    const ouMicro = computeMicrostructureMetrics(ouTicks);
    assert.ok(ouMicro.meanReversionTheta > 0);

    const ouAdj = adjustedSurvivalProb({
      symbol: 'STPUSD',
      direction: 'UPPER',
      spot: ouMicro.equilibriumPrice + 0.5,
      barrierDistance: 1.5,
      driftAwayPerSec: 0,
      sigmaPerSqrtSec: 0.08,
      durationSec: 120,
      hurstExponent: 0.35,
      micro: ouMicro,
    });
    assert.ok(ouAdj.ouBonus > 0);
  });

  it('Strategy 4: triggers early convexity theta lock and velocity-accelerated barrier rescue', () => {
    const now = Date.now();
    const convexity = evaluateDynamicExit({
      contractId: 101,
      buyPrice: 10,
      bidPrice: 11.1,
      payout: 14,
      profit: 1.1,
      curDist: 1.4,
      initDist: 1.5,
      elapsedFraction: 0.62,
      takeProfitRatio: 0.14,
      rescueDistanceRatio: 0.2,
      bidHistory: [
        { ts: now - 6000, bid: 11.08 },
        { ts: now - 4000, bid: 11.09 },
        { ts: now - 2000, bid: 11.10 },
        { ts: now, bid: 11.10 },
      ],
    });
    assert.equal(convexity.shouldSell, true);
    assert.equal(convexity.action, 'CONVEXITY_LOCK');

    const velocityRescue = evaluateDynamicExit({
      contractId: 102,
      buyPrice: 10,
      bidPrice: 6.2,
      payout: 14,
      profit: -3.8,
      curDist: 0.35,
      initDist: 1.0,
      elapsedFraction: 0.3,
      takeProfitRatio: 0.14,
      rescueDistanceRatio: 0.2,
      bidHistory: [
        { ts: now - 3000, bid: 8.2 },
        { ts: now - 2000, bid: 7.5 },
        { ts: now - 1000, bid: 6.9 },
        { ts: now, bid: 6.2 },
      ],
    });
    assert.equal(velocityRescue.shouldSell, true);
    assert.equal(velocityRescue.action, 'VELOCITY_RESCUE');
  });

  it('Strategy 5 & 7: enforces submarket spike vetoes (BOOM/CRASH) and Efficiency Ratio breakout veto', () => {
    const boomProfile = getDerivSubmarketProfile('BOOM1000');
    assert.equal(boomProfile.blockedSpikeDirection, 'UPPER');
    const crashProfile = getDerivSubmarketProfile('CRASH500');
    assert.equal(crashProfile.blockedSpikeDirection, 'LOWER');

    const tracker = new ReconTracker();
    const winStart = 15000;
    // Pure linear upward breakout -> ER close to 1.0, drift toward UPPER
    for (let i = 0; i < 16; i++) {
      tracker.ingestTick('BOOM1000', 1000 + i * 0.25, winStart + i * 2);
    }
    const recon = tracker.summarize('BOOM1000', winStart);
    assert.ok((recon.efficiencyRatio ?? 0) > 0.85);

    const chrono = getChronometerState(winStart + 160);
    const cell = evaluateMatrixCell({
      chrono,
      recon,
      symbol: 'BOOM1000',
      barrier: '+3.00',
      durationVal: 2,
      durationUnit: 'm',
      spot: recon.currentPrice,
      askPrice: 10,
      payout: 12.5,
    });
    const res = evaluateAll20Agents({
      chrono,
      recon,
      cell,
      wsPingMs: 25,
      oauthValid: true,
      accountBalance: 500,
      stake: 10,
    });
    const a3 = res.votes.find((v) => v.agentId === 3);
    const a7 = res.votes.find((v) => v.agentId === 7);
    assert.equal(a3?.verdict, 'VETO');
    assert.equal(a7?.verdict, 'VETO');
    assert.equal(res.consensusVerdict, 'VETO');
  });

  it('Strategy 6: preRankProposalPairs filters and ranks optimal proposal pairs locally under quota', () => {
    const pairs = preRankProposalPairs({
      symbol: 'CRASH500',
      spot: 4500,
      sigmaPerSqrtSec: 0.4,
      driftPerSec: 0.01,
      hurstExponent: 0.45,
      barriers: ['+2.0', '-2.0', '+3.5', '-3.5', '+5.0', '-5.0'],
      durations: [
        { duration: 2, durationUnit: 'm', sec: 120 },
        { duration: 3, durationUnit: 'm', sec: 180 },
      ],
      predictYield: ({ distance, sigmaPerSqrtSec, durationSec }) =>
        PAYOUT_MODEL.predictYield({ distance, sigmaPerSqrtSec, durationSec }),
      maxPairs: 6,
    });
    assert.ok(pairs.length <= 6 && pairs.length > 0);
    // CRASH500 blocks LOWER barriers during pre-ranking
    assert.equal(pairs.some((p) => p.barrier.startsWith('-')), false);
  });

  it('Strategy 8: penalizes cross-symbol same-direction correlation clusters in portfolio allocation', () => {
    const makeCand = (symbol: string, direction: 'UPPER' | 'LOWER', profitUtility: number): PortfolioCandidate => ({
      symbol,
      cell: {
        windowId: 1000,
        elapsedSec: 150,
        phase: 'SNIPER_EARLY_120_180',
        symbol,
        durationVal: 120,
        durationUnit: 's',
        durationSecEquiv: 120,
        barrier: direction === 'UPPER' ? '+1.20' : '-1.20',
        direction,
        barrierDistance: 1.2,
        spot: 100,
        askPrice: 10,
        payout: 14.5,
        yieldPct: 45,
        breakEvenWinProb: 10 / 14.5,
        fptSurvivalProb: 0.84,
        posteriorSurvivalProb: 0.82,
        blendedSurvivalProb: 0.83,
        expectedValuePerDollar: 0.1,
        kellyFraction: 0.02,
        archetypeTag: 'BALANCED',
        score: profitUtility,
      },
      profitUtility,
      expectedEv: 0.1,
      probEdge: 0.08,
    });

    // 1HZ75V is in SYN_VOL_HIGH (same cluster as already-open R_75 UPPER),
    // while RDBEAR is uncorrelated (SYN_VOL_LOW) with slightly lower raw utility (20 vs 21).
    const { selected } = selectOptimalProfitPortfolio({
      executable: [makeCand('1HZ75V', 'UPPER', 21), makeCand('RDBEAR', 'UPPER', 20)],
      slots: 1,
      existingOpen: [{ symbol: 'R_75', barrierLevel: 1000, direction: 'UPPER', durationSec: 120 }],
      allowMarket: () => true,
    });
    assert.equal(selected.length, 1);
    assert.equal(selected[0].symbol, 'RDBEAR');
  });

  it('Strategy 9 & 10: gates FX rollover windows and tightens EV/Kelly under loss-streak probation', () => {
    // Tuesday 21:02 UTC is FX rollover window
    const rolloverEpoch = Date.UTC(2026, 2, 10, 21, 2, 0) / 1000;
    const fxMacro = evaluateMacroCalendar('frxEURUSD', rolloverEpoch);
    assert.equal(fxMacro.fxRolloverLock, true);
    assert.equal(fxMacro.macroShock, true);

    // Synthetic index remains unaffected by FX rollover
    const synMacro = evaluateMacroCalendar('R_100', rolloverEpoch);
    assert.equal(synMacro.macroShock, false);

    // 4 consecutive losses trigger PROBATION
    const risk = computeAdaptiveKellyRisk({
      recentOutcomes: [
        { won: false, predictedProb: 0.9 },
        { won: false, predictedProb: 0.9 },
        { won: false, predictedProb: 0.9 },
        { won: false, predictedProb: 0.9 },
        { won: true, predictedProb: 0.9 },
      ],
    });
    assert.equal(risk.status, 'PROBATION');
    assert.equal(risk.kellyMultiplier, 0.25);
    assert.ok(risk.minEvRequired >= 0.06);
  });
});

describe('5 new Deriv contract types, toggles & strict learning isolation', () => {
  it('computes accurate probability complements and compounding metrics across all 5 new contract families', () => {
    // 1. NOTOUCH + ONETOUCH complement
    const noTouch = evaluateContractProbability({
      contractType: 'NOTOUCH',
      symbol: 'R_100',
      spot: 100,
      barrier: '+0.80',
      durationSec: 120,
      driftPerSec: 0,
      sigmaPerSqrtSec: 0.06,
      hurstExponent: 0.45,
    });
    const oneTouch = evaluateContractProbability({
      contractType: 'ONETOUCH',
      symbol: 'R_100',
      spot: 100,
      barrier: '+0.80',
      durationSec: 120,
      driftPerSec: 0,
      sigmaPerSqrtSec: 0.06,
      hurstExponent: 0.45,
    });
    assert.ok(Math.abs(noTouch.winProb + oneTouch.winProb - 1) < 1e-4);

    // 2. RANGE + UPORDOWN dual-barrier complement
    const dualSurv = dualBarrierSurvivalProb({
      symbol: 'R_100',
      spot: 100,
      highDistance: 1.0,
      lowDistance: 1.0,
      driftUpPerSec: 0,
      sigmaPerSqrtSec: 0.06,
      durationSec: 120,
      hurstExponent: 0.45,
    });
    const rangeP = evaluateContractProbability({
      contractType: 'RANGE',
      symbol: 'R_100',
      spot: 100,
      barrier: '+1.00',
      barrier2: '-1.00',
      durationSec: 120,
      driftPerSec: 0,
      sigmaPerSqrtSec: 0.06,
      hurstExponent: 0.45,
    });
    const upOrDownP = evaluateContractProbability({
      contractType: 'UPORDOWN',
      symbol: 'R_100',
      spot: 100,
      barrier: '+1.00',
      barrier2: '-1.00',
      durationSec: 120,
      driftPerSec: 0,
      sigmaPerSqrtSec: 0.06,
      hurstExponent: 0.45,
    });
    assert.ok(dualSurv.survivalProb > 0.1 && dualSurv.survivalProb < 0.99);
    assert.ok(Math.abs(rangeP.winProb + upOrDownP.winProb - 1) < 1e-4);

    // 3. EXPIRYRANGE + EXPIRYMISS terminal dual complement (>= dual survival)
    const expRange = terminalBarrierWinProb({
      contractType: 'EXPIRYRANGE',
      symbol: 'R_100',
      spot: 100,
      signedBarrierHigh: 1.0,
      signedBarrierLow: 1.0,
      driftUpPerSec: 0,
      sigmaPerSqrtSec: 0.06,
      durationSec: 120,
      hurstExponent: 0.45,
    });
    const expMiss = terminalBarrierWinProb({
      contractType: 'EXPIRYMISS',
      symbol: 'R_100',
      spot: 100,
      signedBarrierHigh: 1.0,
      signedBarrierLow: 1.0,
      driftUpPerSec: 0,
      sigmaPerSqrtSec: 0.06,
      durationSec: 120,
      hurstExponent: 0.45,
    });
    assert.ok(Math.abs(expRange.winProb + expMiss.winProb - 1) < 1e-4);
    assert.ok(expRange.winProb > dualSurv.survivalProb, 'terminal corridor win prob exceeds path-survival RANGE prob');

    // 4. CALLE + PUTE directional terminal offset
    const calle = terminalBarrierWinProb({
      contractType: 'CALLE',
      symbol: 'R_100',
      spot: 100,
      signedBarrierHigh: 0.4,
      driftUpPerSec: 0.01,
      sigmaPerSqrtSec: 0.06,
      durationSec: 120,
      hurstExponent: 0.58,
    });
    const pute = terminalBarrierWinProb({
      contractType: 'PUTE',
      symbol: 'R_100',
      spot: 100,
      signedBarrierHigh: -0.4,
      driftUpPerSec: 0.01,
      sigmaPerSqrtSec: 0.06,
      durationSec: 120,
      hurstExponent: 0.58,
    });
    assert.ok(calle.winProb > pute.winProb);

    // 5. ACCU compounding yield & survival decay
    const acc5 = accumulatorMetrics({
      symbol: 'R_100',
      spot: 100,
      growthRate: 0.03,
      targetTicks: 5,
      sigmaPerSqrtSec: 0.05,
      hurstExponent: 0.45,
    });
    const acc12 = accumulatorMetrics({
      symbol: 'R_100',
      spot: 100,
      growthRate: 0.03,
      targetTicks: 12,
      sigmaPerSqrtSec: 0.05,
      hurstExponent: 0.45,
    });
    assert.ok(acc12.yieldPct > acc5.yieldPct);
    assert.ok(acc12.winProb < acc5.winProb);
  });

  it('settles all 9 contract types accurately in PaperBroker', () => {
    const t0 = 10_000;
    const baseOpen = {
      symbol: 'SETTLE_SYM',
      direction: 'UPPER' as const,
      barrierPct: 0.01,
      stake: 10,
      yieldPct: 0.5,
      durationSec: 60,
      windowId: 9900,
      entryElapsedSec: 120,
      nowSec: t0,
    };

    // ONETOUCH wins immediately upon touch
    const otWin = PAPER_BROKER.open({ ...baseOpen, contractType: 'ONETOUCH', barrierLevel: 101, barrierLabel: '+1.00' });
    const otRes = PAPER_BROKER.settle(otWin, [{ epoch: t0 + 5, quote: 101.2 }], t0 + 10);
    assert.equal(otRes.changed, true);
    assert.equal(otRes.contract.status, 'won');

    // RANGE loses on either barrier breach, wins cleanly if untouched
    const rngLose = PAPER_BROKER.open({ ...baseOpen, contractType: 'RANGE', barrierLevel: 101, barrier2Level: 99, barrierLabel: '+1.00' });
    assert.equal(PAPER_BROKER.settle(rngLose, [{ epoch: t0 + 5, quote: 98.9 }], t0 + 10).contract.status, 'lost');

    const rngWin = PAPER_BROKER.open({ ...baseOpen, contractType: 'RANGE', barrierLevel: 101, barrier2Level: 99, barrierLabel: '+1.00' });
    assert.equal(PAPER_BROKER.settle(rngWin, [{ epoch: t0 + 20, quote: 100.3 }], t0 + 60).contract.status, 'won');

    // UPORDOWN wins immediately on breakout
    const uodWin = PAPER_BROKER.open({ ...baseOpen, contractType: 'UPORDOWN', barrierLevel: 101, barrier2Level: 99, barrierLabel: '+1.00' });
    assert.equal(PAPER_BROKER.settle(uodWin, [{ epoch: t0 + 6, quote: 101.05 }], t0 + 10).contract.status, 'won');

    // EXPIRYRANGE ignores mid-window excursion outside band if terminal closes inside
    const erWin = PAPER_BROKER.open({ ...baseOpen, contractType: 'EXPIRYRANGE', barrierLevel: 101, barrier2Level: 99, barrierLabel: '+1.00' });
    assert.equal(PAPER_BROKER.settle(erWin, [{ epoch: t0 + 10, quote: 103.0 }], t0 + 20).changed, false);
    assert.equal(
      PAPER_BROKER.settle(
        erWin,
        [
          { epoch: t0 + 10, quote: 103.0 },
          { epoch: t0 + 60, quote: 100.2 },
        ],
        t0 + 60
      ).contract.status,
      'won'
    );

    // EXPIRYMISS wins when terminal closes outside even if mid-window inside
    const emWin = PAPER_BROKER.open({ ...baseOpen, contractType: 'EXPIRYMISS', barrierLevel: 101, barrier2Level: 99, barrierLabel: '+1.00' });
    assert.equal(
      PAPER_BROKER.settle(
        emWin,
        [
          { epoch: t0 + 10, quote: 100.1 },
          { epoch: t0 + 60, quote: 98.5 },
        ],
        t0 + 60
      ).contract.status,
      'won'
    );

    // CALLE & PUTE settle strictly at expiry against offset barrier
    const calleWin = PAPER_BROKER.open({ ...baseOpen, contractType: 'CALLE', barrierLevel: 100.5, barrierLabel: '+0.50' });
    assert.equal(PAPER_BROKER.settle(calleWin, [{ epoch: t0 + 60, quote: 100.8 }], t0 + 60).contract.status, 'won');

    const puteWin = PAPER_BROKER.open({ ...baseOpen, direction: 'LOWER', contractType: 'PUTE', barrierLevel: 99.5, barrierLabel: '-0.50' });
    assert.equal(PAPER_BROKER.settle(puteWin, [{ epoch: t0 + 60, quote: 99.1 }], t0 + 60).contract.status, 'won');

    // ACCU knocks out if any tick step exceeds koBand; wins if surviving targetTicks
    const accuLose = PAPER_BROKER.open({
      ...baseOpen,
      contractType: 'ACCU',
      barrierLevel: 0.25,
      barrierPct: 0.0025,
      growthRate: 0.02,
      targetTicks: 3,
      barrierLabel: 'ACCU 2%/3t',
    });
    assert.equal(
      PAPER_BROKER.settle(
        accuLose,
        [
          { epoch: t0 + 1, quote: 100.0 },
          { epoch: t0 + 2, quote: 100.45 },
        ],
        t0 + 5
      ).contract.status,
      'lost'
    );

    const accuWin = PAPER_BROKER.open({
      ...baseOpen,
      contractType: 'ACCU',
      barrierLevel: 0.25,
      barrierPct: 0.0025,
      growthRate: 0.02,
      targetTicks: 3,
      barrierLabel: 'ACCU 2%/3t',
    });
    assert.equal(
      PAPER_BROKER.settle(
        accuWin,
        [
          { epoch: t0 + 1, quote: 100.0 },
          { epoch: t0 + 2, quote: 100.1 },
          { epoch: t0 + 3, quote: 100.02 },
          { epoch: t0 + 4, quote: 100.15 },
        ],
        t0 + 5
      ).contract.status,
      'won'
    );

    for (const c of PAPER_BROKER.getOpenContracts().filter((x) => x.symbol === 'SETTLE_SYM')) {
      PAPER_BROKER.discard(c);
    }
  });

  it('enforces contract toggles in evaluateAll20Agents and persists toggles in WarRoomController', async () => {
    const tracker = new ReconTracker();
    const winStart = 24000;
    for (let i = 0; i < 12; i++) {
      tracker.ingestTick('R_100', 100 + Math.sin(i * 0.4) * 0.03, winStart + i * 3);
    }
    const recon = tracker.summarizeWithCarryover('R_100', winStart, true);
    const chrono = getChronometerState(winStart + 150);
    const rangeCell = evaluateMatrixCell({
      chrono,
      recon,
      symbol: 'R_100',
      contractType: 'RANGE',
      barrier: '+1.50',
      barrier2: '-1.50',
      durationVal: 2,
      durationUnit: 'm',
      spot: recon.currentPrice,
      askPrice: 10,
      payout: 13.8,
    });

    const vetoed = evaluateAll20Agents({
      chrono,
      recon,
      cell: rangeCell,
      wsPingMs: 25,
      oauthValid: true,
      accountBalance: 1000,
      stake: 10,
      contractToggles: { ...DEFAULT_CONTRACT_TOGGLES, allowRangeDual: false },
    });
    assert.equal(vetoed.consensusVerdict, 'VETO');
    assert.ok(vetoed.hardVetoes >= 1);

    const allowed = evaluateAll20Agents({
      chrono,
      recon,
      cell: rangeCell,
      wsPingMs: 25,
      oauthValid: true,
      accountBalance: 1000,
      stake: 10,
      contractToggles: { ...DEFAULT_CONTRACT_TOGGLES, allowRangeDual: true },
    });
    assert.notEqual(
      allowed.votes.find((v) => v.agentId === 3)?.argument.includes('disabled'),
      true
    );

    const ctrl = WAR_ROOM_MANAGER.getController(null, undefined);
    try {
      ctrl.updateSettings({
        mode: 'SHADOW',
        allowOnetouch: true,
        allowRangeDual: true,
        allowAccu: true,
      });
      const snap = ctrl.getSnapshot();
      assert.equal(snap.settings.allowOnetouch, true);
      assert.equal(snap.settings.allowRangeDual, true);
      assert.equal(snap.settings.allowAccu, true);
      assert.equal(WAR_ROOM_MANAGER.getActiveShadowTargets()[0].contractToggles?.allowOnetouch, true);

      ctrl.reloadStrictSettings();
      assert.equal(ctrl.getSnapshot().settings.allowAccu, true);
    } finally {
      ctrl.updateSettings({ mode: 'STANDBY', ...DEFAULT_CONTRACT_TOGGLES });
      await WAR_ROOM_MANAGER.shutdownPublicFeed();
    }
  });

  it('strictly pauses shadow trading, matrix replay, RL, counterfactual replay, and trade learning when a contract type toggle is OFF', async () => {
    const prevPolicy = getMarketPolicy();
    const ctrl = WAR_ROOM_MANAGER.getController(null, undefined);
    const db = DATA_COLLECTOR.getDb();
    const winId = 36000;
    const sym = 'TEST_CT_ISO';
    const nowSec = Math.floor(Date.now() / 1000);

    try {
      saveMarketPolicy({ autoTradeMarkets: [sym], learnAllMarkets: true });
      ctrl.reloadMarketPolicy();

      db.prepare('DELETE FROM ticks WHERE window_id = ? AND symbol = ?').run(winId, sym);
      // Populate both live recon ticks (for shadow swarm) and archived window ticks (for replay & RL)
      for (let i = 0; i < 6; i++) {
        RECON_TRACKER.ingestTick(sym, 100 + Math.sin(i * 0.4) * 0.04, nowSec - (5 - i));
      }
      for (let s = 0; s <= 300; s += 2) {
        const quote = 100 + Math.sin(s * 0.08) * 0.12;
        DATA_COLLECTOR.recordTick(winId, sym, winId + s, quote, s);
      }
      DATA_COLLECTOR.flushBuffers();

      // A) With ONETOUCH OFF and NOTOUCH OFF (only RANGE ON), no ONETOUCH/NOTOUCH shadow or replay runs
      ctrl.updateSettings({
        mode: 'SHADOW',
        stake: 2,
        maxOpenPositions: 2,
        allowNotouch: false,
        allowOnetouch: false,
        allowRangeDual: true,
        allowExpiryDual: false,
        allowCallPut: false,
        allowAccu: false,
      });

      const ctOffShadow = MATRIX_LAB.runShadowCycle({
        force: true,
        account: SYSTEM_SCOPE,
        selectedMarkets: [sym],
        contractToggles: {
          allowNotouch: false,
          allowOnetouch: false,
          allowRangeDual: true,
          allowExpiryDual: false,
          allowCallPut: false,
          allowAccu: false,
        },
      });
      assert.ok(ctOffShadow.opened >= 1);
      const openAfter = PAPER_BROKER.getOpenContracts().filter((c) => c.symbol === sym);
      assert.ok(openAfter.every((c) => c.contractType === 'RANGE' || c.contractType === 'UPORDOWN'));
      for (const c of openAfter) PAPER_BROKER.discard(c);

      // Counterfactual replay skips ONETOUCH snapshots while toggle is OFF
      db.prepare('DELETE FROM matrix_snapshots WHERE window_id = ? AND symbol = ?').run(winId, sym);
      DATA_COLLECTOR.recordMatrixSnapshot({
        windowId: winId,
        symbol: sym,
        elapsedSec: 150,
        durationStr: '2m',
        durationSec: 120,
        barrier: '+0.80',
        direction: 'UPPER',
        spot: 100,
        askPrice: 10,
        payout: 14,
        yieldPct: 40,
        fptProb: 0.4,
        posteriorProb: 0.4,
        evPct: 0.1,
        wasTraded: 0,
        context: { contractType: 'ONETOUCH', volRatio: 1.0 },
      });

      const cfSkipped = LEARNING_ENGINE.runCounterfactualReplay(winId, sym);
      assert.equal(cfSkipped.evaluated, 0, 'must not grade ONETOUCH snapshot while allowOnetouch is OFF');

      // Closed ONETOUCH trade must remain unlearned while allowOnetouch is OFF
      const closedOnetouch = sampleClosedTrade({
        id: 'tr_onetouch_off_guard',
        symbol: sym,
        context_json: JSON.stringify({ contractType: 'ONETOUCH', volRatio: 1.0, entryElapsedSec: 150 }),
      });
      TRADE_LEDGER.recordDecision({
        mode: 'shadow',
        account: SYSTEM_SCOPE,
        contractId: String(closedOnetouch.contract_id),
        symbol: sym,
        direction: 'UPPER',
        barrier: '+0.80',
        stake: 10,
        ask: 10,
        payout: 14,
        status: 'open',
        context: { contractType: 'ONETOUCH', volRatio: 1.0, entryElapsedSec: 150 },
      });
      const closedRow = TRADE_LEDGER.close({
        mode: 'shadow',
        contractId: String(closedOnetouch.contract_id),
        account: SYSTEM_SCOPE,
        buyPrice: 10,
        sellPrice: 14,
        profit: 4,
        source: 'test',
      })!;
      LEARNING_ORCHESTRATOR.onTradeClosed(closedRow);
      const afterOff = db.prepare('SELECT learned_at FROM trades WHERE id = ?').get(closedRow.id) as {
        learned_at: number | null;
      };
      assert.equal(afterOff.learned_at, null, 'must NOT learn closed ONETOUCH trade while toggle is OFF');

      // RL policy skips disabled contract types
      const rlOff = RL_POLICY.learnFromWindow(winId, sym, 0.12, {
        allowNotouch: false,
        allowOnetouch: false,
        allowRangeDual: false,
        allowExpiryDual: false,
        allowCallPut: false,
        allowAccu: false,
      });
      assert.equal(rlOff, 0);

      // B) Flip allowOnetouch ON -> replay + trade close learning immediately execute and mark learned
      ctrl.updateSettings({ allowOnetouch: true });
      const cfEnabled = LEARNING_ENGINE.runCounterfactualReplay(winId, sym);
      assert.equal(cfEnabled.evaluated, 1);

      LEARNING_ORCHESTRATOR.onTradeClosed(closedRow);
      const afterOn = db.prepare('SELECT learned_at FROM trades WHERE id = ?').get(closedRow.id) as {
        learned_at: number | null;
      };
      assert.ok(afterOn.learned_at !== null, 'must learn closed ONETOUCH trade once allowOnetouch is ON');

      const rlOn = RL_POLICY.learnFromWindow(winId, sym, 0.12, {
        ...DEFAULT_CONTRACT_TOGGLES,
        allowNotouch: false,
        allowOnetouch: true,
      });
      assert.ok(rlOn > 0);
    } finally {
      ctrl.updateSettings({ mode: 'STANDBY', ...DEFAULT_CONTRACT_TOGGLES });
      await WAR_ROOM_MANAGER.shutdownPublicFeed();
      saveMarketPolicy({ autoTradeMarkets: prevPolicy.autoTradeMarkets, learnAllMarkets: prevPolicy.learnAllMarkets });
      db.prepare('DELETE FROM matrix_snapshots WHERE window_id = ? OR symbol = ?').run(winId, sym);
      db.prepare('DELETE FROM ticks WHERE window_id = ? OR symbol = ?').run(winId, sym);
      db.prepare("DELETE FROM trades WHERE settlement_source = 'test' OR symbol IN ('TEST_STRICT_STK', 'TEST_CT_ISO')").run();
      db.prepare("DELETE FROM shadow_arms WHERE symbol IN ('TEST_STRICT_STK', 'TEST_CT_ISO')").run();
    }
  });
});








