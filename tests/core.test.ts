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
