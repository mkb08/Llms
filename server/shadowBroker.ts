import { learningMarketFilter } from './marketPolicy.ts';
import crypto from 'node:crypto';
import { DATA_COLLECTOR } from './dataCollector.ts';

/**
 * Way 3 — Digital twin / paper broker.
 *
 * Mirrors the real Deriv execution path without money: the same decision code
 * decides, a virtual wallet fills, and the contract settles against the live
 * tick stream (barrier touch = loss, clean expiry = payout). Every paper fill is
 * written to the same authoritative trade ledger with mode='shadow'.
 *
 * Because no real quotes exist for every config permutation, the payout surface
 * is calibrated online from the real proposal snapshots already archived in
 * `matrix_snapshots` (yield as a function of the risk ratio z = distance/(σ√t)).
 */

export interface PayoutCalibration {
  intercept: number;
  slope: number;
  samples: number;
  fittedAt: number;
  r2: number;
}

export interface ShadowContract {
  id: string;
  symbol: string;
  direction: 'UPPER' | 'LOWER';
  barrierLevel: number;
  barrierLabel: string;
  barrierPct: number;
  stake: number;
  payout: number;
  yieldPct: number;
  durationSec: number;
  openedAt: number;
  expiresAt: number;
  windowId: number;
  entryElapsedSec: number;
  armKey: string | null;
  status: 'open' | 'won' | 'lost';
  profit: number | null;
  closedAt: number | null;
}

// Fallback surface until enough real quotes are archived: a safer barrier
// (larger risk ratio z) pays less, so the slope is negative.
const DEFAULT_CALIBRATION: PayoutCalibration = {
  intercept: Math.log(1.45),
  slope: -0.5,
  samples: 0,
  fittedAt: 0,
  r2: 0,
};

function erfApprox(x: number): number {
  const sign = x >= 0 ? 1 : -1;
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) *
      Math.exp(-a * a);
  return sign * y;
}

/** Inverse error function via bisection — only used during payout calibration. */
function erfInv(target: number): number {
  const y = Math.max(-0.999999, Math.min(0.999999, target));
  let lo = -4;
  let hi = 4;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if (erfApprox(mid) < y) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export class PayoutModel {
  private calibration: PayoutCalibration = { ...DEFAULT_CALIBRATION };

  public getCalibration(): PayoutCalibration {
    return { ...this.calibration };
  }

  /** Risk ratio used by both calibration and prediction. */
  public static riskRatio(distance: number, sigmaPerSqrtSec: number, durationSec: number): number {
    const sigma = Math.max(1e-6, sigmaPerSqrtSec);
    const d = Math.max(1e-6, Math.abs(distance));
    return d / (sigma * Math.sqrt(Math.max(1, durationSec)));
  }

  /**
   * Fit log(1 + yield) = intercept + slope * log(z) from real archived quotes.
   * Payout falls as the barrier gets safer (larger z), so slope is expected negative.
   */
  public fitFromArchive(limit = 400): PayoutCalibration {
    const { sql, params } = learningMarketFilter();
    const db = DATA_COLLECTOR.getDb();
    const rows = db
      .prepare(
        `SELECT spot, barrier, duration_sec, ask_price, payout, fpt_prob
         FROM matrix_snapshots
         WHERE ask_price > 0 AND payout > ask_price AND duration_sec > 0 ${sql}
         ORDER BY id DESC LIMIT ?`
      )
      .all(...params, limit) as {
      spot: number;
      barrier: string;
      duration_sec: number;
      ask_price: number;
      payout: number;
      fpt_prob: number;
    }[];

    const xs: number[] = [];
    const ys: number[] = [];
    for (const row of rows) {
      const spot = Number(row.spot);
      const distance = Math.abs(Number(row.barrier));
      if (!Number.isFinite(distance) || distance <= 0 || !Number.isFinite(spot) || spot <= 0) continue;
      const durationSec = Math.max(15, Number(row.duration_sec));
      const yieldPct = (Number(row.payout) - Number(row.ask_price)) / Number(row.ask_price);
      if (!Number.isFinite(yieldPct) || yieldPct <= 0.01) continue;

      // Implied sigma from the recorded diffusion survival probability.
      const pSurv = Math.max(0.02, Math.min(0.98, Number(row.fpt_prob) || 0.8));
      const erfTarget = pSurv;
      const sigma = distance / (Math.sqrt(2 * durationSec) * Math.max(1e-3, Math.abs(erfInv(erfTarget))));
      if (!Number.isFinite(sigma) || sigma <= 0) continue;
      const z = PayoutModel.riskRatio(distance, sigma, durationSec);
      if (!Number.isFinite(z) || z <= 0) continue;
      xs.push(Math.log(z));
      ys.push(Math.log(1 + yieldPct));
    }

    if (xs.length >= 30) {
      const n = xs.length;
      const meanX = xs.reduce((a, b) => a + b, 0) / n;
      const meanY = ys.reduce((a, b) => a + b, 0) / n;
      let sxy = 0;
      let sxx = 0;
      for (let i = 0; i < n; i++) {
        sxy += (xs[i] - meanX) * (ys[i] - meanY);
        sxx += (xs[i] - meanX) ** 2;
      }
      if (sxx > 1e-9) {
        const slope = Math.max(-3, Math.min(3, sxy / sxx));
        const intercept = meanY - slope * meanX;
        let ssRes = 0;
        let ssTot = 0;
        for (let i = 0; i < n; i++) {
          const pred = intercept + slope * xs[i];
          ssRes += (ys[i] - pred) ** 2;
          ssTot += (ys[i] - meanY) ** 2;
        }
        this.calibration = {
          intercept,
          slope,
          samples: n,
          fittedAt: Date.now(),
          r2: ssTot > 1e-9 ? Number((1 - ssRes / ssTot).toFixed(4)) : 0,
        };
        return this.getCalibration();
      }
    }

    this.calibration = { ...DEFAULT_CALIBRATION, samples: rows.length, fittedAt: Date.now() };
    return this.getCalibration();
  }

  public predictYield(params: { distance: number; sigmaPerSqrtSec: number; durationSec: number }): number {
    const z = PayoutModel.riskRatio(params.distance, params.sigmaPerSqrtSec, params.durationSec);
    const logYield = this.calibration.intercept + this.calibration.slope * Math.log(Math.max(1e-6, z));
    const yieldPct = Math.exp(Math.max(Math.log(1.03), Math.min(Math.log(5), logYield))) - 1;
    return Number(Math.max(0.03, Math.min(4, yieldPct)).toFixed(4));
  }
}

export const PAYOUT_MODEL = new PayoutModel();

export class PaperBroker {
  private contracts = new Map<string, ShadowContract>();
  private startingBalance = 10_000;

  public getVirtualBalance(): number {
    let equity = this.startingBalance;
    for (const c of this.contracts.values()) {
      equity += c.status === 'open' ? 0 : Number(c.profit ?? 0);
    }
    return Number(equity.toFixed(2));
  }

  public getOpenContracts(): ShadowContract[] {
    return Array.from(this.contracts.values()).filter((c) => c.status === 'open');
  }

  public open(params: {
    symbol: string;
    direction: 'UPPER' | 'LOWER';
    barrierLevel: number;
    barrierLabel: string;
    barrierPct: number;
    stake: number;
    yieldPct: number;
    durationSec: number;
    windowId: number;
    entryElapsedSec: number;
    armKey?: string | null;
    nowSec?: number;
  }): ShadowContract {
    const openedAt = params.nowSec ?? Date.now() / 1000;
    const payout = Number((params.stake * (1 + params.yieldPct)).toFixed(2));
    const contract: ShadowContract = {
      id: `shd_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
      symbol: params.symbol,
      direction: params.direction,
      barrierLevel: params.barrierLevel,
      barrierLabel: params.barrierLabel,
      barrierPct: params.barrierPct,
      stake: Number(params.stake.toFixed(2)),
      payout,
      yieldPct: params.yieldPct,
      durationSec: Math.max(15, params.durationSec),
      openedAt,
      expiresAt: openedAt + Math.max(15, params.durationSec),
      windowId: params.windowId,
      entryElapsedSec: params.entryElapsedSec,
      armKey: params.armKey ?? null,
      status: 'open',
      profit: null,
      closedAt: null,
    };
    this.contracts.set(contract.id, contract);
    return contract;
  }

  /**
   * Settle one contract against observed ticks. A NOTOUCH contract loses the
   * moment the barrier is touched and wins if it expires untouched.
   */
  public settle(
    contract: ShadowContract,
    ticks: { epoch: number; quote: number }[],
    nowSec = Date.now() / 1000
  ): { changed: boolean; contract: ShadowContract } {
    if (contract.status !== 'open') return { changed: false, contract };
    const relevant = ticks.filter((t) => t.epoch >= contract.openedAt && t.epoch <= Math.min(nowSec, contract.expiresAt));
    const touched = relevant.some((t) =>
      contract.direction === 'UPPER' ? t.quote >= contract.barrierLevel : t.quote <= contract.barrierLevel
    );

    if (touched) {
      contract.status = 'lost';
      contract.profit = Number((-contract.stake).toFixed(2));
      contract.closedAt = nowSec;
      return { changed: true, contract };
    }
    if (nowSec >= contract.expiresAt) {
      contract.status = 'won';
      contract.profit = Number((contract.payout - contract.stake).toFixed(2));
      contract.closedAt = nowSec;
      return { changed: true, contract };
    }
    return { changed: false, contract };
  }

  public prune(nowSec = Date.now() / 1000): void {
    for (const [id, c] of this.contracts.entries()) {
      if (c.status !== 'open' && c.closedAt !== null && nowSec - c.closedAt > 6 * 3600) {
        this.contracts.delete(id);
      }
    }
  }
}

export const PAPER_BROKER = new PaperBroker();
