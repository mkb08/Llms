export type WindowPhase =
  | 'RECON_MIN_0_2'
  | 'SNIPER_EARLY_120_180'
  | 'SNIPER_MID_180_240'
  | 'SNIPER_ULTRA_240_295'
  | 'SETTLEMENT_LOCK_295_300';

export interface ChronometerState {
  windowId: number;
  nowTs: number;
  elapsedSec: number;
  remainingSec: number;
  phase: WindowPhase;
  executionGateOpen: boolean;
  subWindowLabel: string;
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
}

export interface MatrixCellEvaluation {
  windowId: number;
  elapsedSec: number;
  phase: WindowPhase;
  symbol: string;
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
}

const WINDOW_SEC = 300;
const RECON_END = 120;
const MAX_KELLY_FRACTION = 0.025;

export function getChronometerState(timestampSec?: number): ChronometerState {
  const now = timestampSec ?? Date.now() / 1000;
  const windowId = Math.floor(now / WINDOW_SEC) * WINDOW_SEC;
  const elapsed = now - windowId;
  const remaining = Math.max(0, WINDOW_SEC - elapsed);

  let phase: WindowPhase;
  let executionGateOpen: boolean;
  let subWindowLabel: string;

  if (elapsed < RECON_END) {
    phase = 'RECON_MIN_0_2';
    executionGateOpen = false;
    subWindowLabel = 'Minutes 0–2 Reconnaissance & Trap Mapping (Execution Locked)';
  } else if (elapsed < 180) {
    phase = 'SNIPER_EARLY_120_180';
    executionGateOpen = true;
    subWindowLabel = 'Early Last-3m [120s–180s] Post-Sweep Sniper Window';
  } else if (elapsed < 240) {
    phase = 'SNIPER_MID_180_240';
    executionGateOpen = true;
    subWindowLabel = 'Mid Last-3m [180s–240s] Drift-Away Confirmation Window';
  } else if (elapsed < 295) {
    phase = 'SNIPER_ULTRA_240_295';
    executionGateOpen = true;
    subWindowLabel = 'Ultra-Theta Crush [240s–295s] Exponential FPT Decay';
  } else {
    phase = 'SETTLEMENT_LOCK_295_300';
    executionGateOpen = false;
    subWindowLabel = 'Settlement Buffer [295s–300s] New Entries Locked';
  }

  return {
    windowId,
    nowTs: now,
    elapsedSec: Number(elapsed.toFixed(2)),
    remainingSec: Number(remaining.toFixed(2)),
    phase,
    executionGateOpen,
    subWindowLabel,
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
      if (wid < chrono.windowId - 1200) {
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
  barrier: string;
  durationVal: number;
  durationUnit: string;
  spot: number;
  askPrice: number;
  payout: number;
  posteriorProb?: number;
}): MatrixCellEvaluation {
  const { chrono, recon, symbol, barrier, durationVal, durationUnit, spot, askPrice, payout, posteriorProb } = params;
  const direction: 'UPPER' | 'LOWER' = barrier.startsWith('+') ? 'UPPER' : 'LOWER';
  const durSec = durationToSeconds(durationVal, durationUnit);
  const distance = barrier.startsWith('+') || barrier.startsWith('-')
    ? Math.abs(Number(barrier))
    : Math.abs(Number(barrier) - spot);

  const driftAway = direction === 'UPPER' ? -recon.driftPerSec : recon.driftPerSec;
  const sigma = Math.max(recon.last3mSigmaPerSqrtS, recon.reconSigmaPerSqrtS * 0.75, 0.02);
  const fptProb = firstPassageSurvivalProb(distance, driftAway, sigma, durSec);
  const postProb = posteriorProb ?? fptProb;
  const blended = Number((0.55 * fptProb + 0.45 * postProb).toFixed(6));

  const yieldPct = askPrice > 0 ? ((payout - askPrice) / askPrice) * 100 : 0;
  const breakEven = payout > 0 ? askPrice / payout : 1;
  const bOdds = askPrice > 0 ? (payout - askPrice) / askPrice : 0;
  const evPerDollar = blended * (1 + bOdds) - 1;
  const rawKelly = bOdds > 0 ? (blended * (1 + bOdds) - 1) / bOdds : 0;
  const kelly = Math.max(0, Math.min(MAX_KELLY_FRACTION, rawKelly * 0.25));

  let archetypeTag = 'STRUCTURAL_RANGE_SHIELD';
  if (direction === 'UPPER' && recon.sweptHighExhaustion) archetypeTag = 'POST_SWEEP_EXHAUSTION';
  else if (direction === 'LOWER' && recon.sweptLowExhaustion) archetypeTag = 'POST_SWEEP_EXHAUSTION';
  else if (recon.volRatio < 0.85 && chrono.elapsedSec >= 240) archetypeTag = 'THETA_CRUSH';
  else if (driftAway > 0) archetypeTag = 'UNILATERAL_DRIFT_AWAY';

  const score = evPerDollar * 100 + (blended - breakEven) * 50 + (1 - recon.volRatio) * 5;

  return {
    windowId: chrono.windowId,
    elapsedSec: chrono.elapsedSec,
    phase: chrono.phase,
    symbol,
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
  };
}

export const RECON_TRACKER = new ReconTracker();
