import {
  adjustedSurvivalProb,
  computeImpliedVolEdge,
  computeMicrostructureMetrics,
  getDerivSubmarketProfile,
  type DerivSubmarketClass,
} from './derivStrategies.ts';
import {
  evaluateContractProbability,
  normalizeContractType,
  type ContractTypeId,
} from './contractTypes.ts';

export type WindowPhase =
  | 'RECON_MIN_0_2'
  | 'FULL_5M_OPEN_0_60'
  | 'FULL_5M_BUILD_60_120'
  | 'SNIPER_EARLY_120_180'
  | 'SNIPER_MID_180_240'
  | 'SNIPER_ULTRA_240_295'
  | 'MULTI_WINDOW_OPEN'
  | 'SETTLEMENT_LOCK_295_300';

export interface WindowToggleConfig {
  allowLast3mWindow: boolean;
  allowFull5mWindow: boolean;
  allow15mWindow: boolean;
  allow30mWindow: boolean;
  allow1hWindow: boolean;
  allow4hWindow: boolean;
}

export const DEFAULT_WINDOW_TOGGLES: WindowToggleConfig = {
  allowLast3mWindow: true,
  allowFull5mWindow: false,
  allow15mWindow: false,
  allow30mWindow: false,
  allow1hWindow: false,
  allow4hWindow: false,
};

export interface ChronometerState {
  windowId: number;
  nowTs: number;
  elapsedSec: number;
  remainingSec: number;
  phase: WindowPhase;
  executionGateOpen: boolean;
  subWindowLabel: string;
  full5mEnabled?: boolean;
  windowToggles?: WindowToggleConfig;
  activeWindowLabels?: string[];
}

export interface TickSample {
  epoch: number;
  quote: number;
  elapsedSec: number;
}

export interface ReconSummary {
  windowId: number;
  symbol: string;
  tickCount: number;
  openPrice: number;
  currentPrice: number;
  reconHigh: number;
  reconLow: number;
  reconRange: number;
  last3mHigh: number;
  last3mLow: number;
  reconSigmaPerSqrtS: number;
  last3mSigmaPerSqrtS: number;
  volRatio: number;
  tickVelocity: number;
  tickAcceleration: number;
  driftPerSec: number;
  hurstExponent: number;
  sweptHighExhaustion: boolean;
  sweptLowExhaustion: boolean;
  efficiencyRatio?: number;
  jumpRatio?: number;
  jumpIntensityPerSec?: number;
  meanReversionTheta?: number;
  equilibriumPrice?: number;
  submarket?: DerivSubmarketClass;
}

export interface MatrixCellEvaluation {
  windowId: number;
  elapsedSec: number;
  phase: WindowPhase;
  symbol: string;
  contractType?: ContractTypeId;
  barrier2?: string;
  growthRate?: number;
  durationVal: number;
  durationUnit: string;
  durationSecEquiv: number;
  barrier: string;
  direction: 'UPPER' | 'LOWER';
  barrierDistance: number;
  spot: number;
  askPrice: number;
  payout: number;
  yieldPct: number;
  breakEvenWinProb: number;
  fptSurvivalProb: number;
  posteriorSurvivalProb: number;
  blendedSurvivalProb: number;
  expectedValuePerDollar: number;
  kellyFraction: number;
  archetypeTag: string;
  score: number;
  impliedSigma?: number;
  ivRatio?: number;
  jumpPenalty?: number;
  ouBonus?: number;
  submarket?: DerivSubmarketClass;
}

const WINDOW_SEC = 300;
const RECON_END = 120;
const MAX_KELLY_FRACTION = 0.025;

export function normalizeWindowToggles(
  input?: Partial<WindowToggleConfig> | null,
  fallbackFull5m = false
): WindowToggleConfig {
  return {
    allowLast3mWindow:
      typeof input?.allowLast3mWindow === 'boolean' ? input.allowLast3mWindow : true,
    allowFull5mWindow:
      typeof input?.allowFull5mWindow === 'boolean' ? input.allowFull5mWindow : fallbackFull5m,
    allow15mWindow: Boolean(input?.allow15mWindow),
    allow30mWindow: Boolean(input?.allow30mWindow),
    allow1hWindow: Boolean(input?.allow1hWindow),
    allow4hWindow: Boolean(input?.allow4hWindow),
  };
}

export function hasExtendedWindows(toggles: WindowToggleConfig): boolean {
  return Boolean(
    toggles.allow15mWindow ||
      toggles.allow30mWindow ||
      toggles.allow1hWindow ||
      toggles.allow4hWindow
  );
}

export function anyWindowEnabled(toggles: WindowToggleConfig): boolean {
  return Boolean(
    toggles.allowLast3mWindow ||
      toggles.allowFull5mWindow ||
      hasExtendedWindows(toggles)
  );
}

export function activeWindowLabels(toggles: WindowToggleConfig): string[] {
  const labels: string[] = [];
  if (toggles.allowLast3mWindow) labels.push('Last-3m');
  if (toggles.allowFull5mWindow) labels.push('Full-5m');
  if (toggles.allow15mWindow) labels.push('15m');
  if (toggles.allow30mWindow) labels.push('30m');
  if (toggles.allow1hWindow) labels.push('1h');
  if (toggles.allow4hWindow) labels.push('4h+');
  return labels;
}

export function isDurationAllowedByToggles(
  durationSec: number,
  chrono: ChronometerState,
  togglesInput?: Partial<WindowToggleConfig> | null
): { allowed: boolean; windowTag: string; reason: string } {
  const toggles = normalizeWindowToggles(
    togglesInput ?? chrono.windowToggles,
    Boolean(chrono.full5mEnabled)
  );
  const elapsed = chrono.elapsedSec;
  if (durationSec <= 240) {
    if (elapsed >= 295) {
      return { allowed: false, windowTag: 'LAST_3M', reason: '5m settlement lock (295–300s) active for <=4m contracts' };
    }
    if (elapsed < 120) {
      if (toggles.allowFull5mWindow) {
        return { allowed: true, windowTag: 'FULL_5M', reason: 'Full-5m window open for early 2m–4m horizon' };
      }
      return { allowed: false, windowTag: 'LAST_3M', reason: 'Full-5m toggle OFF during Min 0–2 recon (120s lock)' };
    }
    if (toggles.allowLast3mWindow || toggles.allowFull5mWindow) {
      return { allowed: true, windowTag: 'LAST_3M', reason: 'Last-3m sniper / Full-5m gate open' };
    }
    return { allowed: false, windowTag: 'LAST_3M', reason: 'Last-3m & Full-5m window toggles are both OFF' };
  }
  if (durationSec <= 300) {
    if (elapsed >= 295) {
      return { allowed: false, windowTag: 'FULL_5M', reason: '5m settlement lock (295–300s) active for 5m contract' };
    }
    if (toggles.allowFull5mWindow) {
      return { allowed: true, windowTag: 'FULL_5M', reason: 'Full-5m window open for 5m horizon' };
    }
    return { allowed: false, windowTag: 'FULL_5M', reason: 'Full-5m window toggle is OFF for 5m contracts' };
  }
  if (durationSec <= 900) {
    return toggles.allow15mWindow
      ? { allowed: true, windowTag: 'W15M', reason: '15-Min window toggle ON' }
      : { allowed: false, windowTag: 'W15M', reason: '15-Min window toggle is OFF' };
  }
  if (durationSec <= 1800) {
    return toggles.allow30mWindow
      ? { allowed: true, windowTag: 'W30M', reason: '30-Min window toggle ON' }
      : { allowed: false, windowTag: 'W30M', reason: '30-Min window toggle is OFF' };
  }
  if (durationSec <= 3600) {
    return toggles.allow1hWindow
      ? { allowed: true, windowTag: 'W1H', reason: '1-Hour window toggle ON' }
      : { allowed: false, windowTag: 'W1H', reason: '1-Hour window toggle is OFF' };
  }
  return toggles.allow4hWindow
    ? { allowed: true, windowTag: 'W4H', reason: '4-Hour+ extended window toggle ON' }
    : { allowed: false, windowTag: 'W4H', reason: '4-Hour+ extended window toggle is OFF' };
}

export function getChronometerState(
  timestampSec?: number,
  options?: Partial<WindowToggleConfig>
): ChronometerState {
  const now = timestampSec ?? Date.now() / 1000;
  const windowId = Math.floor(now / WINDOW_SEC) * WINDOW_SEC;
  const elapsed = now - windowId;
  const remaining = Math.max(0, WINDOW_SEC - elapsed);
  const windowToggles = normalizeWindowToggles(options);
  const full5mEnabled = windowToggles.allowFull5mWindow;
  const extEnabled = hasExtendedWindows(windowToggles);
  const labels = activeWindowLabels(windowToggles);

  let phase: WindowPhase;
  let executionGateOpen: boolean;
  let subWindowLabel: string;

  if (elapsed < RECON_END) {
    if (full5mEnabled) {
      executionGateOpen = true;
      if (elapsed < 60) {
        phase = 'FULL_5M_OPEN_0_60';
        subWindowLabel = `Full-5m Open [0s–60s] · Active: ${labels.join(' / ')}`;
      } else {
        phase = 'FULL_5M_BUILD_60_120';
        subWindowLabel = `Full-5m Build [60s–120s] · Active: ${labels.join(' / ')}`;
      }
    } else if (extEnabled) {
      phase = 'MULTI_WINDOW_OPEN';
      executionGateOpen = true;
      subWindowLabel = `Multi-Window Active [${labels.filter((l) => l !== 'Last-3m').join(' / ')}] · 5m Recon Collecting`;
    } else {
      phase = 'RECON_MIN_0_2';
      executionGateOpen = false;
      subWindowLabel = windowToggles.allowLast3mWindow
        ? 'Minutes 0–2 Reconnaissance & Trap Mapping (Execution Locked)'
        : 'All Execution Windows Turned Off (Standing By)';
    }
  } else if (elapsed < 180) {
    if (windowToggles.allowLast3mWindow || full5mEnabled) {
      phase = 'SNIPER_EARLY_120_180';
      executionGateOpen = true;
      subWindowLabel = extEnabled
        ? `Early Last-3m [120s–180s] + Multi-Window (${labels.join(' / ')})`
        : 'Early Last-3m [120s–180s] Post-Sweep Sniper Window';
    } else if (extEnabled) {
      phase = 'MULTI_WINDOW_OPEN';
      executionGateOpen = true;
      subWindowLabel = `Multi-Window Active (${labels.join(' / ')})`;
    } else {
      phase = 'RECON_MIN_0_2';
      executionGateOpen = false;
      subWindowLabel = 'All Execution Windows Turned Off';
    }
  } else if (elapsed < 240) {
    if (windowToggles.allowLast3mWindow || full5mEnabled) {
      phase = 'SNIPER_MID_180_240';
      executionGateOpen = true;
      subWindowLabel = extEnabled
        ? `Mid Last-3m [180s–240s] + Multi-Window (${labels.join(' / ')})`
        : 'Mid Last-3m [180s–240s] Drift-Away Confirmation Window';
    } else if (extEnabled) {
      phase = 'MULTI_WINDOW_OPEN';
      executionGateOpen = true;
      subWindowLabel = `Multi-Window Active (${labels.join(' / ')})`;
    } else {
      phase = 'RECON_MIN_0_2';
      executionGateOpen = false;
      subWindowLabel = 'All Execution Windows Turned Off';
    }
  } else if (elapsed < 295) {
    if (windowToggles.allowLast3mWindow || full5mEnabled) {
      phase = 'SNIPER_ULTRA_240_295';
      executionGateOpen = true;
      subWindowLabel = extEnabled
        ? `Ultra-Theta Crush [240s–295s] + Multi-Window (${labels.join(' / ')})`
        : 'Ultra-Theta Crush [240s–295s] Exponential FPT Decay';
    } else if (extEnabled) {
      phase = 'MULTI_WINDOW_OPEN';
      executionGateOpen = true;
      subWindowLabel = `Multi-Window Active (${labels.join(' / ')})`;
    } else {
      phase = 'RECON_MIN_0_2';
      executionGateOpen = false;
      subWindowLabel = 'All Execution Windows Turned Off';
    }
  } else {
    if (extEnabled) {
      phase = 'MULTI_WINDOW_OPEN';
      executionGateOpen = true;
      subWindowLabel = `Multi-Window Open (${labels.filter((l) => l !== 'Last-3m' && l !== 'Full-5m').join(' / ')}) · 5m Buffer`;
    } else {
      phase = 'SETTLEMENT_LOCK_295_300';
      executionGateOpen = false;
      subWindowLabel = 'Settlement Buffer [295s–300s] New Entries Locked';
    }
  }

  return {
    windowId,
    nowTs: now,
    elapsedSec: Number(elapsed.toFixed(2)),
    remainingSec: Number(remaining.toFixed(2)),
    phase,
    executionGateOpen,
    subWindowLabel,
    full5mEnabled,
    windowToggles,
    activeWindowLabels: labels,
  };
}

function erfApprox(x: number): number {
  const sign = x >= 0 ? 1 : -1;
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t) *
      Math.exp(-a * a);
  return sign * y;
}

function normCdf(x: number): number {
  return 0.5 * (1 + erfApprox(x / Math.SQRT2));
}

export function firstPassageSurvivalProb(
  barrierDistance: number,
  driftAwayPerSec: number,
  sigmaPerSqrtSec: number,
  horizonSec: number
): number {
  const d = Math.abs(barrierDistance);
  const t = Math.max(1, horizonSec);
  const sigma = Math.max(1e-7, sigmaPerSqrtSec);
  const muToward = -driftAwayPerSec;
  const denom = sigma * Math.sqrt(t);

  const term1 = normCdf((d - muToward * t) / denom);
  const exponent = (2 * muToward * d) / (sigma * sigma);
  let term2 = 0;
  if (exponent > -60 && exponent < 60) {
    term2 = Math.exp(exponent) * normCdf((-d - muToward * t) / denom);
  }
  const surv = Math.max(0, Math.min(0.9999, term1 - term2));
  return Number(surv.toFixed(6));
}

export class ReconTracker {
  private ticks = new Map<string, TickSample[]>();

  public ingestTick(symbol: string, quote: number, epochSec?: number): {
    chrono: ChronometerState;
    summary: ReconSummary;
    closedWindow?: { windowId: number; symbol: string };
  } {
    const chrono = getChronometerState(epochSec);
    const key = `${chrono.windowId}:${symbol}`;
    const prevKey = `${chrono.windowId - WINDOW_SEC}:${symbol}`;
    let closedWindow: { windowId: number; symbol: string } | undefined;

    if (this.ticks.has(prevKey)) {
      const prevTicks = this.ticks.get(prevKey)!;
      if (prevTicks.length > 0 && chrono.elapsedSec < 10) {
        closedWindow = { windowId: chrono.windowId - WINDOW_SEC, symbol };
      }
    }

    const buf = this.ticks.get(key) || [];
    buf.push({ epoch: chrono.nowTs, quote, elapsedSec: chrono.elapsedSec });
    this.ticks.set(key, buf);

    for (const k of this.ticks.keys()) {
      const wid = Number(k.split(':')[0]);
      if (wid < chrono.windowId - 14400) {
        this.ticks.delete(k);
      }
    }

    return { chrono, summary: this.summarize(symbol, chrono.windowId), closedWindow };
  }

  public getTicks(windowId: number, symbol: string): TickSample[] {
    return [...(this.ticks.get(`${windowId}:${symbol}`) || [])];
  }

  private calcSigma(samples: TickSample[]): number {
    if (samples.length < 3) return 0;
    let sum = 0;
    let n = 0;
    for (let i = 1; i < samples.length; i++) {
      const dt = Math.max(0.1, samples[i].epoch - samples[i - 1].epoch);
      const dq = samples[i].quote - samples[i - 1].quote;
      sum += (dq * dq) / dt;
      n += 1;
    }
    return Math.sqrt(sum / Math.max(1, n));
  }

  private calcHurst(prices: number[]): number {
    if (prices.length < 16) return 0.5;
    const diffs: number[] = [];
    for (let i = 1; i < prices.length; i++) diffs.push(prices[i] - prices[i - 1]);
    const mean = diffs.reduce((a, b) => a + b, 0) / diffs.length;
    const dev = diffs.map((d) => d - mean);
    let running = 0;
    let minCum = Infinity;
    let maxCum = -Infinity;
    for (const x of dev) {
      running += x;
      if (running < minCum) minCum = running;
      if (running > maxCum) maxCum = running;
    }
    const r = maxCum - minCum;
    const std = Math.sqrt(dev.reduce((a, x) => a + x * x, 0) / Math.max(1, dev.length));
    if (std <= 1e-12 || r <= 1e-12) return 0.5;
    const h = Math.log(r / std) / Math.log(diffs.length);
    return Number(Math.max(0.05, Math.min(0.95, h)).toFixed(4));
  }

  public summarize(symbol: string, windowId?: number): ReconSummary {
    const wid = windowId ?? getChronometerState().windowId;
    const buf = this.ticks.get(`${wid}:${symbol}`) || [];
    const profile = getDerivSubmarketProfile(symbol);
    const len = buf.length;
    if (len === 0) {
      return {
        windowId: wid,
        symbol,
        tickCount: 0,
        openPrice: 0,
        currentPrice: 0,
        reconHigh: 0,
        reconLow: 0,
        reconRange: 0,
        last3mHigh: 0,
        last3mLow: 0,
        reconSigmaPerSqrtS: 0,
        last3mSigmaPerSqrtS: 0,
        volRatio: 1,
        tickVelocity: 0,
        tickAcceleration: 0,
        driftPerSec: 0,
        hurstExponent: 0.5,
        sweptHighExhaustion: false,
        sweptLowExhaustion: false,
        efficiencyRatio: 0,
        jumpRatio: 0,
        jumpIntensityPerSec: 0,
        meanReversionTheta: 0,
        equilibriumPrice: 0,
        submarket: profile.submarket,
      };
    }

    // Single-pass scan for recon & last3m min/max/split (avoids .filter().map() + Math.max(...spread))
    let reconHigh = -Infinity;
    let reconLow = Infinity;
    let reconCount = 0;
    let last3mHigh = -Infinity;
    let last3mLow = Infinity;
    let last3mStartIdx = len;

    for (let i = 0; i < len; i++) {
      const t = buf[i];
      if (t.elapsedSec < RECON_END) {
        reconCount++;
        if (t.quote > reconHigh) reconHigh = t.quote;
        if (t.quote < reconLow) reconLow = t.quote;
      } else {
        if (last3mStartIdx === len) last3mStartIdx = i;
        if (t.quote > last3mHigh) last3mHigh = t.quote;
        if (t.quote < last3mLow) last3mLow = t.quote;
      }
    }

    if (reconCount === 0) {
      reconHigh = last3mHigh;
      reconLow = last3mLow;
    }
    if (last3mStartIdx === len) {
      last3mHigh = reconHigh;
      last3mLow = reconLow;
    }

    const reconSlice = reconCount >= 3 ? buf.slice(0, reconCount) : buf;
    const sigmaRecon = this.calcSigma(reconSlice);
    const last3mLen = len - last3mStartIdx;
    const sigmaLast3m = last3mLen >= 3 ? this.calcSigma(buf.slice(last3mStartIdx)) : sigmaRecon;
    const volRatio = sigmaRecon > 1e-12 ? sigmaLast3m / sigmaRecon : 1.0;

    const recentStart = Math.max(0, len - 10);
    const recentLen = len - recentStart;
    let velCurr = 0;
    let accel = 0;
    if (recentLen >= 4) {
      const midIdx = recentStart + Math.floor(recentLen / 2);
      const dt1 = Math.max(0.25, buf[midIdx].epoch - buf[recentStart].epoch);
      const dt2 = Math.max(0.25, buf[len - 1].epoch - buf[midIdx].epoch);
      const velPrev = (buf[midIdx].quote - buf[recentStart].quote) / dt1;
      velCurr = (buf[len - 1].quote - buf[midIdx].quote) / dt2;
      accel = (velCurr - velPrev) / Math.max(0.25, (dt1 + dt2) * 0.5);
    } else if (recentLen >= 2) {
      const dt = Math.max(0.25, buf[len - 1].epoch - buf[recentStart].epoch);
      velCurr = (buf[len - 1].quote - buf[recentStart].quote) / dt;
    }

    const totalDt = Math.max(1, buf[len - 1].epoch - buf[0].epoch);
    const drift = (buf[len - 1].quote - buf[0].quote) / totalDt;
    const hurstStart = Math.max(0, len - 64);
    const hurstPrices: number[] = [];
    for (let i = hurstStart; i < len; i++) hurstPrices.push(buf[i].quote);
    const hurst = this.calcHurst(hurstPrices);

    const spot = buf[len - 1].quote;
    const reconRange = Math.max(0, reconHigh - reconLow);
    const sweptHigh = reconRange > 0 && last3mHigh > reconHigh && spot < reconHigh - 0.15 * reconRange && velCurr < 0;
    const sweptLow = reconRange > 0 && last3mLow < reconLow && spot > reconLow + 0.15 * reconRange && velCurr > 0;
    const micro = computeMicrostructureMetrics(buf);

    return {
      windowId: wid,
      symbol,
      tickCount: len,
      openPrice: buf[0].quote,
      currentPrice: spot,
      reconHigh,
      reconLow,
      reconRange: Number(reconRange.toFixed(6)),
      last3mHigh,
      last3mLow,
      reconSigmaPerSqrtS: sigmaRecon,
      last3mSigmaPerSqrtS: sigmaLast3m,
      volRatio: Number(volRatio.toFixed(4)),
      tickVelocity: velCurr,
      tickAcceleration: accel,
      driftPerSec: drift,
      hurstExponent: hurst,
      sweptHighExhaustion: sweptHigh,
      sweptLowExhaustion: sweptLow,
      efficiencyRatio: micro.efficiencyRatio,
      jumpRatio: micro.jumpRatio,
      jumpIntensityPerSec: micro.jumpIntensityPerSec,
      meanReversionTheta: micro.meanReversionTheta,
      equilibriumPrice: micro.equilibriumPrice,
      submarket: profile.submarket,
    };
  }

  /**
   * Window-rollover-safe Recon summary: when full-5m trading is active during
   * early seconds of a brand-new window (< 10 ticks recorded yet), carry over
   * volatility, trap range, and tick count baseline from the closing window
   * so 0s-20s entries evaluate truthfully without zero-sigma degeneracy.
   */
  public summarizeWithCarryover(
    symbol: string,
    windowId?: number,
    allowFull5mWindow = false
  ): ReconSummary {
    const wid = windowId ?? getChronometerState().windowId;
    const cur = this.summarize(symbol, wid);
    if (!allowFull5mWindow || cur.tickCount >= 10) {
      return cur;
    }
    const prev = this.summarize(symbol, wid - WINDOW_SEC);
    if (prev.tickCount < 6) {
      return cur;
    }
    const sigmaRecon = cur.reconSigmaPerSqrtS > 1e-12 ? cur.reconSigmaPerSqrtS : prev.last3mSigmaPerSqrtS || prev.reconSigmaPerSqrtS;
    const sigmaLast3m = cur.last3mSigmaPerSqrtS > 1e-12 ? cur.last3mSigmaPerSqrtS : prev.last3mSigmaPerSqrtS || prev.reconSigmaPerSqrtS;
    const reconHigh = cur.tickCount > 0 ? Math.max(cur.reconHigh, prev.last3mHigh || prev.reconHigh) : prev.last3mHigh || prev.reconHigh;
    const reconLow =
      cur.tickCount > 0
        ? Math.min(cur.reconLow, prev.last3mLow > 0 ? prev.last3mLow : prev.reconLow)
        : prev.last3mLow > 0
          ? prev.last3mLow
          : prev.reconLow;
    const reconRange = Math.max(0, reconHigh - reconLow);
    const currentPrice = cur.currentPrice > 0 ? cur.currentPrice : prev.currentPrice;
    return {
      ...cur,
      tickCount: Math.max(cur.tickCount, Math.min(6, prev.tickCount)),
      openPrice: cur.openPrice > 0 ? cur.openPrice : prev.currentPrice,
      currentPrice,
      reconHigh,
      reconLow,
      reconRange: Number(reconRange.toFixed(6)),
      last3mHigh: cur.last3mHigh > 0 ? cur.last3mHigh : reconHigh,
      last3mLow: cur.last3mLow > 0 ? cur.last3mLow : reconLow,
      reconSigmaPerSqrtS: sigmaRecon,
      last3mSigmaPerSqrtS: sigmaLast3m,
      volRatio: sigmaRecon > 1e-12 ? Number((sigmaLast3m / sigmaRecon).toFixed(4)) : prev.volRatio,
      hurstExponent: cur.tickCount >= 16 ? cur.hurstExponent : prev.hurstExponent,
      tickVelocity: cur.tickCount >= 2 ? cur.tickVelocity : prev.tickVelocity,
      driftPerSec: cur.tickCount >= 3 ? cur.driftPerSec : prev.driftPerSec,
    };
  }

  /**
   * Horizon-aware recon summary: blends volatility and structural range across trailing
   * 5m windows matching longer contract horizons (15m, 30m, 1h, 4h) while preserving
   * fast tick-level responsiveness for 2m-5m contracts.
   */
  public summarizeForHorizon(
    symbol: string,
    windowId: number,
    durationSec: number,
    useCarryover = false
  ): ReconSummary {
    const base = this.summarizeWithCarryover(symbol, windowId, useCarryover || durationSec > 300);
    if (durationSec <= 300) return base;

    const windowsBack = Math.max(2, Math.min(48, Math.ceil(durationSec / WINDOW_SEC)));
    const combined: TickSample[] = [];
    for (let i = windowsBack - 1; i >= 0; i--) {
      const wTicks = this.ticks.get(`${windowId - i * WINDOW_SEC}:${symbol}`);
      if (wTicks && wTicks.length > 0) combined.push(...wTicks);
    }
    if (combined.length < 10) return base;

    const horizonSigma = this.calcSigma(combined);
    let hHigh = -Infinity;
    let hLow = Infinity;
    const tailPrices: number[] = [];
    for (let i = 0; i < combined.length; i++) {
      const q = combined[i].quote;
      if (q > hHigh) hHigh = q;
      if (q < hLow) hLow = q;
      if (i >= combined.length - 128) tailPrices.push(q);
    }
    const dtSpan = Math.max(1, combined[combined.length - 1].epoch - combined[0].epoch);
    const horizonDrift = (combined[combined.length - 1].quote - combined[0].quote) / dtSpan;
    const blendedSigma =
      base.last3mSigmaPerSqrtS > 1e-12 && horizonSigma > 1e-12
        ? 0.45 * base.last3mSigmaPerSqrtS + 0.55 * horizonSigma
        : horizonSigma || base.last3mSigmaPerSqrtS;
    const blendedDrift = 0.5 * base.driftPerSec + 0.5 * horizonDrift;

    const horizonMicro = computeMicrostructureMetrics(combined);
    return {
      ...base,
      tickCount: Math.max(base.tickCount, combined.length),
      reconHigh: Number.isFinite(hHigh) ? Math.max(base.reconHigh, hHigh) : base.reconHigh,
      reconLow: Number.isFinite(hLow) ? Math.min(base.reconLow || hLow, hLow) : base.reconLow,
      reconRange:
        Number.isFinite(hHigh) && Number.isFinite(hLow)
          ? Number(Math.max(base.reconRange, hHigh - hLow).toFixed(6))
          : base.reconRange,
      reconSigmaPerSqrtS: blendedSigma > 0 ? blendedSigma : base.reconSigmaPerSqrtS,
      last3mSigmaPerSqrtS: blendedSigma > 0 ? blendedSigma : base.last3mSigmaPerSqrtS,
      volRatio:
        horizonSigma > 1e-12 && base.last3mSigmaPerSqrtS > 1e-12
          ? Number((base.last3mSigmaPerSqrtS / horizonSigma).toFixed(4))
          : base.volRatio,
      driftPerSec: blendedDrift,
      hurstExponent: tailPrices.length >= 16 ? this.calcHurst(tailPrices) : base.hurstExponent,
      efficiencyRatio: horizonMicro.efficiencyRatio,
      jumpRatio: horizonMicro.jumpRatio,
      jumpIntensityPerSec: horizonMicro.jumpIntensityPerSec,
      meanReversionTheta: horizonMicro.meanReversionTheta,
      equilibriumPrice: horizonMicro.equilibriumPrice,
    };
  }
}

export function durationToSeconds(duration: number, unit: string): number {
  if (unit === 's') return duration;
  if (unit === 'm') return duration * 60;
  if (unit === 't') return duration * 1.5;
  return duration * 60;
}

export function evaluateMatrixCell(params: {
  chrono: ChronometerState;
  recon: ReconSummary;
  symbol: string;
  contractType?: ContractTypeId | string;
  barrier: string;
  barrier2?: string;
  growthRate?: number;
  durationVal: number;
  durationUnit: string;
  spot: number;
  askPrice: number;
  payout: number;
  posteriorProb?: number;
  kellyMultiplier?: number;
}): MatrixCellEvaluation {
  const {
    chrono,
    recon,
    symbol,
    barrier,
    barrier2,
    growthRate,
    durationVal,
    durationUnit,
    spot,
    askPrice,
    payout,
    posteriorProb,
    kellyMultiplier = 1,
  } = params;
  const contractType = normalizeContractType(params.contractType ?? 'NOTOUCH');
  const durSec = durationToSeconds(durationVal, durationUnit);

  const profile = getDerivSubmarketProfile(symbol);
  const sigma = Math.max(recon.last3mSigmaPerSqrtS, recon.reconSigmaPerSqrtS * 0.75, 0.02);
  const micro =
    recon.equilibriumPrice !== undefined
      ? {
          efficiencyRatio: recon.efficiencyRatio ?? 0,
          jumpRatio: recon.jumpRatio ?? 0,
          jumpIntensityPerSec: recon.jumpIntensityPerSec ?? 0,
          meanReversionTheta: recon.meanReversionTheta ?? 0,
          equilibriumPrice: recon.equilibriumPrice ?? spot,
        }
      : undefined;

  let direction: 'UPPER' | 'LOWER' = barrier.startsWith('+') ? 'UPPER' : 'LOWER';
  let distance =
    barrier.startsWith('+') || barrier.startsWith('-')
      ? Math.abs(Number(barrier))
      : Math.abs(Number(barrier) - spot);
  let fptProb: number;
  let jumpPenalty: number;
  let ouBonus: number;
  let driftAway = direction === 'UPPER' ? -recon.driftPerSec : recon.driftPerSec;

  if (contractType === 'NOTOUCH') {
    const res = adjustedSurvivalProb({
      symbol,
      direction,
      spot,
      barrierDistance: distance,
      driftAwayPerSec: driftAway,
      sigmaPerSqrtSec: sigma,
      durationSec: durSec,
      hurstExponent: recon.hurstExponent,
      micro,
    });
    fptProb = res.adjustedProb;
    jumpPenalty = res.jumpPenalty;
    ouBonus = res.ouBonus;
  } else {
    const evalRes = evaluateContractProbability({
      contractType,
      symbol,
      spot,
      barrier,
      barrier2,
      durationSec: durSec,
      driftPerSec: recon.driftPerSec,
      sigmaPerSqrtSec: sigma,
      hurstExponent: recon.hurstExponent,
      micro,
      growthRate,
    });
    fptProb = evalRes.winProb;
    direction = evalRes.direction;
    distance = evalRes.barrierDistance;
    jumpPenalty = evalRes.jumpPenalty;
    ouBonus = evalRes.ouBonus;
    driftAway =
      contractType === 'ONETOUCH' || contractType === 'CALLE' || contractType === 'PUTE'
        ? contractType === 'ONETOUCH'
          ? -(direction === 'UPPER' ? -recon.driftPerSec : recon.driftPerSec)
          : contractType === 'CALLE'
            ? recon.driftPerSec
            : -recon.driftPerSec
        : 0;
  }

  const iv =
    contractType === 'NOTOUCH'
      ? computeImpliedVolEdge({
          barrierDistance: distance,
          realizedSigmaPerSqrtS: sigma,
          durationSec: durSec,
          askPrice,
          payout,
        })
      : {
          impliedSigma: Number(sigma.toFixed(6)),
          realizedSigma: Number(sigma.toFixed(6)),
          ivRatio: 1.0,
          ivEdge: 0,
          mispricedPositive: false,
        };

  const postProb = posteriorProb ?? fptProb;
  const blended = Number((0.55 * fptProb + 0.45 * postProb).toFixed(6));

  const yieldPct = askPrice > 0 ? ((payout - askPrice) / askPrice) * 100 : 0;
  const breakEven = payout > 0 ? askPrice / payout : 1;
  const bOdds = askPrice > 0 ? (payout - askPrice) / askPrice : 0;
  const evPerDollar = blended * (1 + bOdds) - 1;
  const rawKelly = bOdds > 0 ? (blended * (1 + bOdds) - 1) / bOdds : 0;
  const kelly = Math.max(0, Math.min(MAX_KELLY_FRACTION, rawKelly * 0.25 * Math.max(0.1, Math.min(1, kellyMultiplier))));

  let archetypeTag = 'STRUCTURAL_RANGE_SHIELD';
  if (contractType === 'NOTOUCH') {
    if (direction === 'UPPER' && recon.sweptHighExhaustion) archetypeTag = 'POST_SWEEP_EXHAUSTION';
    else if (direction === 'LOWER' && recon.sweptLowExhaustion) archetypeTag = 'POST_SWEEP_EXHAUSTION';
    else if (iv.mispricedPositive && (recon.efficiencyRatio ?? 0) < 0.35) archetypeTag = 'IV_OVERPRICED_ARB';
    else if (recon.hurstExponent < 0.45 && ouBonus > 0) archetypeTag = 'OU_MEAN_REVERSION_SHIELD';
    else if (recon.volRatio < 0.85 && chrono.elapsedSec >= 240 && durSec <= 300) archetypeTag = 'THETA_CRUSH';
    else if (durSec >= 7200) archetypeTag = 'MULTI_WINDOW_4H_EXTENDED';
    else if (durSec >= 2400) archetypeTag = 'MULTI_WINDOW_1H_SWING';
    else if (durSec >= 1200) archetypeTag = 'MULTI_WINDOW_30M_RANGE';
    else if (durSec >= 600) archetypeTag = 'MULTI_WINDOW_15M_TREND';
    else if (driftAway > 0) archetypeTag = 'UNILATERAL_DRIFT_AWAY';
    else if (chrono.full5mEnabled && chrono.elapsedSec < 120) archetypeTag = 'FULL_5M_EARLY_ENTRY';
  } else if (contractType === 'ONETOUCH') {
    archetypeTag = (recon.efficiencyRatio ?? 0) >= 0.48 ? 'BREAKOUT_ONETOUCH_IMPULSE' : 'ONETOUCH_MOMENTUM_STRIKE';
  } else if (contractType === 'RANGE') {
    archetypeTag = recon.hurstExponent < 0.46 ? 'OU_TUNNEL_RANGE_SHIELD' : 'DUAL_BARRIER_COIL_RANGE';
  } else if (contractType === 'UPORDOWN') {
    archetypeTag = 'EXPANSION_UPORDOWN_BREAKOUT';
  } else if (contractType === 'EXPIRYRANGE') {
    archetypeTag = 'EXPIRY_EQUILIBRIUM_CORRIDOR';
  } else if (contractType === 'EXPIRYMISS') {
    archetypeTag = 'EXPIRY_TREND_ESCAPE';
  } else if (contractType === 'CALLE' || contractType === 'PUTE') {
    archetypeTag = driftAway > 0 ? 'DIRECTIONAL_TREND_CONVERGENCE' : 'OFFSET_DIRECTIONAL_VALUE';
  } else if (contractType === 'ACCU') {
    archetypeTag = `ACCU_COMPOUND_${Math.round((growthRate ?? 0.02) * 100)}PCT`;
  }

  const ivBonus = iv.mispricedPositive ? Math.min(8, iv.ivEdge * 12) : 0;
  const er = recon.efficiencyRatio ?? 0;
  let erAdj = 0;
  let volAdj = (1 - recon.volRatio) * 5;
  if (contractType === 'NOTOUCH') {
    erAdj = er > 0.5 && driftAway < 0 ? -(er - 0.5) * 18 : 0;
  } else if (contractType === 'ONETOUCH' || contractType === 'UPORDOWN' || contractType === 'EXPIRYMISS') {
    erAdj = er >= 0.4 ? (er - 0.35) * 14 : -4;
    volAdj = (recon.volRatio - 0.9) * 6;
  } else if (contractType === 'RANGE' || contractType === 'EXPIRYRANGE' || contractType === 'ACCU') {
    erAdj = er > 0.45 ? -(er - 0.45) * 16 : 3;
    volAdj = (1.05 - recon.volRatio) * 8 - (recon.jumpRatio ?? 0) * 10;
  } else {
    erAdj = driftAway > 0 ? er * 8 : -er * 10;
  }
  const score = evPerDollar * 100 + (blended - breakEven) * 50 + volAdj + ivBonus + erAdj;

  return {
    windowId: chrono.windowId,
    elapsedSec: chrono.elapsedSec,
    phase: chrono.phase,
    symbol,
    contractType,
    barrier2,
    growthRate,
    durationVal,
    durationUnit,
    durationSecEquiv: durSec,
    barrier,
    direction,
    barrierDistance: Number(distance.toFixed(6)),
    spot,
    askPrice,
    payout,
    yieldPct: Number(yieldPct.toFixed(2)),
    breakEvenWinProb: Number(breakEven.toFixed(4)),
    fptSurvivalProb: fptProb,
    posteriorSurvivalProb: Number(postProb.toFixed(4)),
    blendedSurvivalProb: blended,
    expectedValuePerDollar: Number(evPerDollar.toFixed(4)),
    kellyFraction: Number(kelly.toFixed(5)),
    archetypeTag,
    score: Number(score.toFixed(4)),
    impliedSigma: iv.impliedSigma,
    ivRatio: iv.ivRatio,
    jumpPenalty,
    ouBonus,
    submarket: profile.submarket,
  };
}

export const RECON_TRACKER = new ReconTracker();
