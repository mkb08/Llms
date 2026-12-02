import { firstPassageSurvivalProb } from './windowMatrix.ts';
import {
  evaluateContractProbability,
  isDualBarrierContract,
  normalizeContractType,
  predictContractShadowYield,
  type ContractTypeId,
} from './contractTypes.ts';

/**
 * Quantitative Deriv NOTOUCH Strategy Suite (Strategies 1-10)
 *
 * Centralizes Deriv microstructure profiles, jump-diffusion & Ornstein-Uhlenbeck
 * survival adjustments, implied-vol inversion, Kaufman efficiency ratio,
 * local yield-surface proposal pre-screening, dynamic early-resale convexity,
 * correlation clustering, UTC macro/rollover calendar gating, and Brier/streak
 * adaptive risk scaling.
 */

export type DerivSubmarketClass =
  | 'VOL_1HZ'
  | 'VOL_STD'
  | 'JUMP'
  | 'STEP'
  | 'CRASH_BOOM'
  | 'FX_METAL';

export interface DerivSubmarketProfile {
  submarket: DerivSubmarketClass;
  tickIntervalSec: number;
  minReconTicks: number;
  stepSize: number | null;
  jumpSensitive: boolean;
  ouWeight: number;
  maxVolRatio: number;
  minEvFloor: number;
  /** Crash/Boom indices have asymmetric spike risk on one side. */
  blockedSpikeDirection: 'UPPER' | 'LOWER' | null;
  correlationCluster: string;
}

export interface MicrostructureMetrics {
  efficiencyRatio: number;
  jumpRatio: number;
  jumpIntensityPerSec: number;
  meanReversionTheta: number;
  equilibriumPrice: number;
}

export interface ImpliedVolResult {
  impliedSigma: number;
  realizedSigma: number;
  ivRatio: number;
  ivEdge: number;
  mispricedPositive: boolean;
}

export interface MacroCalendarState {
  utcHour: number;
  utcMinute: number;
  session: 'ASIA' | 'LONDON' | 'LONDON_NY_OVERLAP' | 'NY' | 'ROLLOVER' | 'WEEKEND';
  fxRolloverLock: boolean;
  hourBoundaryCaution: boolean;
  macroShock: boolean;
  reason: string;
}

export interface CalibrationRiskState {
  status: 'NOMINAL' | 'CAUTION' | 'PROBATION';
  consecutiveLosses: number;
  recentWinRate: number;
  recentSamples: number;
  calibrationDrift: number;
  kellyMultiplier: number;
  minEvRequired: number;
  reason: string;
}

export interface DynamicExitEvaluation {
  shouldSell: boolean;
  action: 'NONE' | 'CONVEXITY_LOCK' | 'TAKE_PROFIT' | 'PAYOUT_CAPTURE' | 'BARRIER_RESCUE' | 'VELOCITY_RESCUE';
  reason: string | null;
  bidVelocityPerSec: number;
}

/** Strategy 5: Classify a Deriv symbol into its true microstructure & correlation cluster. */
export function getDerivSubmarketProfile(symbol: string): DerivSubmarketProfile {
  const s = (symbol || '').trim().toUpperCase();

  if (s.startsWith('JD')) {
    return {
      submarket: 'JUMP',
      tickIntervalSec: 1,
      minReconTicks: 10,
      stepSize: null,
      jumpSensitive: true,
      ouWeight: 0.15,
      maxVolRatio: 1.25,
      minEvFloor: 0.045,
      blockedSpikeDirection: null,
      correlationCluster: 'JUMP_CLUSTER',
    };
  }
  if (s.startsWith('STP')) {
    return {
      submarket: 'STEP',
      tickIntervalSec: 1,
      minReconTicks: 10,
      stepSize: 0.1,
      jumpSensitive: false,
      ouWeight: 0.45,
      maxVolRatio: 1.35,
      minEvFloor: 0.03,
      blockedSpikeDirection: null,
      correlationCluster: 'STEP_CLUSTER',
    };
  }
  if (s.startsWith('BOOM')) {
    return {
      submarket: 'CRASH_BOOM',
      tickIntervalSec: 1,
      minReconTicks: 10,
      stepSize: null,
      jumpSensitive: true,
      ouWeight: 0.1,
      maxVolRatio: 1.25,
      minEvFloor: 0.04,
      blockedSpikeDirection: 'UPPER', // BOOM spikes violently upward
      correlationCluster: 'BOOM_CLUSTER',
    };
  }
  if (s.startsWith('CRASH')) {
    return {
      submarket: 'CRASH_BOOM',
      tickIntervalSec: 1,
      minReconTicks: 10,
      stepSize: null,
      jumpSensitive: true,
      ouWeight: 0.1,
      maxVolRatio: 1.25,
      minEvFloor: 0.04,
      blockedSpikeDirection: 'LOWER', // CRASH spikes violently downward
      correlationCluster: 'CRASH_CLUSTER',
    };
  }
  if (/^\d*HZ\d+V$/.test(s) || s.includes('HZ')) {
    const highVol = s.includes('75') || s.includes('100') || s.includes('150') || s.includes('250');
    return {
      submarket: 'VOL_1HZ',
      tickIntervalSec: 1,
      minReconTicks: 10,
      stepSize: null,
      jumpSensitive: highVol,
      ouWeight: 0.3,
      maxVolRatio: 1.35,
      minEvFloor: 0.03,
      blockedSpikeDirection: null,
      correlationCluster: highVol ? 'SYN_VOL_HIGH' : 'SYN_VOL_LOW',
    };
  }
  if (s.startsWith('R_') || s === 'RDBEAR' || s === 'RDBULL') {
    const highVol = s === 'R_75' || s === 'R_100';
    return {
      submarket: 'VOL_STD',
      tickIntervalSec: 2,
      minReconTicks: 4,
      stepSize: null,
      jumpSensitive: false,
      ouWeight: 0.3,
      maxVolRatio: 1.35,
      minEvFloor: 0.03,
      blockedSpikeDirection: null,
      correlationCluster: highVol ? 'SYN_VOL_HIGH' : 'SYN_VOL_LOW',
    };
  }

  // Forex, Metals, Crypto, OTC
  const isJpy = s.includes('JPY');
  const isCrypto = s.includes('BTC') || s.includes('ETH') || s.includes('CRY');
  return {
    submarket: 'FX_METAL',
    tickIntervalSec: 1,
    minReconTicks: 6,
    stepSize: null,
    jumpSensitive: true,
    ouWeight: 0.25,
    maxVolRatio: 1.28,
    minEvFloor: 0.035,
    blockedSpikeDirection: null,
    correlationCluster: isCrypto ? 'CRYPTO_CLUSTER' : isJpy ? 'JPY_CROSSES' : 'USD_MAJORS',
  };
}

/**
 * Strategy 7 + Strategy 2 + Strategy 3 microstructure metrics from raw ticks:
 * - Kaufman Efficiency Ratio (ER): separates coiling chop from directional breakouts
 * - Bipower Variation vs Quadratic Variation: isolates Poisson jump ratio
 * - Ornstein-Uhlenbeck restoring parameter theta & window equilibrium price
 */
export function computeMicrostructureMetrics(
  ticks: { epoch: number; quote: number }[]
): MicrostructureMetrics {
  const n = ticks.length;
  if (n < 4) {
    const eq = n > 0 ? ticks[n - 1].quote : 0;
    return {
      efficiencyRatio: 0,
      jumpRatio: 0,
      jumpIntensityPerSec: 0,
      meanReversionTheta: 0,
      equilibriumPrice: eq,
    };
  }

  // Equilibrium price (window mean)
  let sumQ = 0;
  for (let i = 0; i < n; i++) sumQ += ticks[i].quote;
  const equilibriumPrice = sumQ / n;

  // Efficiency Ratio over trailing min(24, n) ticks
  const erStart = Math.max(0, n - 24);
  const netMove = Math.abs(ticks[n - 1].quote - ticks[erStart].quote);
  let pathLength = 0;
  for (let i = erStart + 1; i < n; i++) {
    pathLength += Math.abs(ticks[i].quote - ticks[i - 1].quote);
  }
  const efficiencyRatio = pathLength > 1e-12 ? Math.min(1, netMove / pathLength) : 0;

  // Bipower Variation (BV) vs Realized Variance (RV) for jump decomposition
  let rv = 0;
  let bv = 0;
  const absDiffs: number[] = [];
  const dts: number[] = [];
  for (let i = 1; i < n; i++) {
    const dq = ticks[i].quote - ticks[i - 1].quote;
    const dt = Math.max(0.1, ticks[i].epoch - ticks[i - 1].epoch);
    rv += dq * dq;
    absDiffs.push(Math.abs(dq));
    dts.push(dt);
    if (i >= 2) {
      bv += Math.abs(ticks[i].quote - ticks[i - 1].quote) * Math.abs(ticks[i - 1].quote - ticks[i - 2].quote);
    }
  }
  const scaledBv = (Math.PI / 2) * bv;
  const jumpRatio = rv > 1e-12 ? Math.max(0, Math.min(0.95, (rv - scaledBv) / rv)) : 0;

  // Count jumps exceeding 3.2 * median-normalized diffusive step
  const totalSpanSec = Math.max(1, ticks[n - 1].epoch - ticks[0].epoch);
  const sortedAbs = [...absDiffs].sort((a, b) => a - b);
  const medAbs = sortedAbs[Math.floor(sortedAbs.length / 2)] || 0;
  const approxSigmaStep = Math.max(1e-9, medAbs / 0.6745);
  let jumpCount = 0;
  for (let i = 0; i < absDiffs.length; i++) {
    if (absDiffs[i] > 3.5 * approxSigmaStep * Math.sqrt(Math.max(1, dts[i]))) {
      jumpCount += 1;
    }
  }
  const jumpIntensityPerSec = jumpCount / totalSpanSec;

  // Estimate OU mean-reversion rate theta via AR(1) on centered deviations
  let num = 0;
  let den = 0;
  let dtSum = 0;
  for (let i = 1; i < n; i++) {
    const xPrev = ticks[i - 1].quote - equilibriumPrice;
    const xCurr = ticks[i].quote - equilibriumPrice;
    num += xPrev * xCurr;
    den += xPrev * xPrev;
    dtSum += Math.max(0.1, ticks[i].epoch - ticks[i - 1].epoch);
  }
  const avgDt = dtSum / Math.max(1, n - 1);
  const phi = den > 1e-12 ? num / den : 1;
  const clampedPhi = Math.max(0.05, Math.min(0.999, phi));
  const meanReversionTheta = phi < 0.995 ? Math.min(0.25, -Math.log(clampedPhi) / Math.max(0.5, avgDt)) : 0;

  return {
    efficiencyRatio: Number(efficiencyRatio.toFixed(4)),
    jumpRatio: Number(jumpRatio.toFixed(4)),
    jumpIntensityPerSec: Number(jumpIntensityPerSec.toFixed(5)),
    meanReversionTheta: Number(meanReversionTheta.toFixed(5)),
    equilibriumPrice: Number(equilibriumPrice.toFixed(6)),
  };
}

/**
 * Strategy 1: Invert Deriv's live quote (`askPrice / payout`) against the
 * symmetric Brownian FPT survival curve to extract Deriv's implied sigma.
 */
export function computeImpliedVolEdge(params: {
  barrierDistance: number;
  realizedSigmaPerSqrtS: number;
  durationSec: number;
  askPrice: number;
  payout: number;
}): ImpliedVolResult {
  const { barrierDistance, realizedSigmaPerSqrtS, durationSec, askPrice, payout } = params;
  const realizedSigma = Math.max(1e-6, realizedSigmaPerSqrtS);
  const targetSurv = payout > 0 && askPrice > 0 ? Math.max(0.02, Math.min(0.985, askPrice / payout)) : 0.75;
  const d = Math.max(1e-6, Math.abs(barrierDistance));
  const t = Math.max(1, durationSec);

  // Survival decreases monotonically with sigma in zero-drift FPT.
  let lo = realizedSigma * 0.05;
  let hi = Math.max(realizedSigma * 25, (d / Math.sqrt(t)) * 8);
  for (let i = 0; i < 36; i++) {
    const mid = 0.5 * (lo + hi);
    const p = firstPassageSurvivalProb(d, 0, mid, t);
    if (p > targetSurv) lo = mid;
    else hi = mid;
  }
  const impliedSigma = 0.5 * (lo + hi);
  const ivRatio = impliedSigma / realizedSigma;
  const ivEdge = (impliedSigma - realizedSigma) / realizedSigma;

  return {
    impliedSigma: Number(impliedSigma.toFixed(6)),
    realizedSigma: Number(realizedSigma.toFixed(6)),
    ivRatio: Number(ivRatio.toFixed(4)),
    ivEdge: Number(ivEdge.toFixed(4)),
    mispricedPositive: ivRatio >= 1.1,
  };
}

/**
 * Strategy 2 + Strategy 3: Adjust pure Brownian FPT survival for:
 * - Ornstein-Uhlenbeck restoring drift when Hurst < 0.46
 * - Jump-Diffusion (Poisson jump touch hazard) on jump-sensitive symbols or elevated jumpRatio
 */
export function adjustedSurvivalProb(params: {
  symbol: string;
  direction: 'UPPER' | 'LOWER';
  spot: number;
  barrierDistance: number;
  driftAwayPerSec: number;
  sigmaPerSqrtSec: number;
  durationSec: number;
  hurstExponent: number;
  micro?: MicrostructureMetrics;
}): {
  adjustedProb: number;
  ouBonus: number;
  jumpPenalty: number;
  baseFptProb: number;
} {
  const profile = getDerivSubmarketProfile(params.symbol);
  const micro = params.micro;
  let effectiveDriftAway = params.driftAwayPerSec;
  let ouBonus = 0;

  // Strategy 3: OU restoring drift when market is mean-reverting (H < 0.46)
  if (micro && micro.equilibriumPrice > 0 && params.hurstExponent < 0.46 && micro.meanReversionTheta > 0) {
    const displacement = params.spot - micro.equilibriumPrice;
    // Restoring drift pulls spot toward equilibrium: dr/dt = theta * (eq - spot) = -theta * displacement
    const restoringDrift = -micro.meanReversionTheta * displacement;
    const restoringAway = params.direction === 'UPPER' ? -restoringDrift : restoringDrift;
    const ouContribution = restoringAway * profile.ouWeight;
    effectiveDriftAway += ouContribution;
    ouBonus = Number(ouContribution.toFixed(6));
  }

  const baseFptProb = firstPassageSurvivalProb(
    params.barrierDistance,
    effectiveDriftAway,
    params.sigmaPerSqrtSec,
    params.durationSec
  );

  // Strategy 2: Poisson Jump hazard reduction
  let jumpPenalty = 0;
  if (micro && (profile.jumpSensitive || micro.jumpRatio > 0.22)) {
    // Expected number of adverse large jumps that can cross barrierDistance
    const horizon = Math.max(1, params.durationSec);
    const jumpScale = profile.submarket === 'JUMP' ? 0.55 : profile.submarket === 'CRASH_BOOM' ? 0.65 : 0.35;
    const rawLambda = Math.max(micro.jumpIntensityPerSec, micro.jumpRatio * 0.008);
    // Tail probability scales down rapidly with barrierDistance / (sigma*sqrt(t))
    const zSafety = params.barrierDistance / Math.max(1e-6, params.sigmaPerSqrtSec * Math.sqrt(horizon));
    const tailAttenuation = Math.exp(-0.55 * Math.max(0, zSafety));
    const pJumpTouch = 1 - Math.exp(-rawLambda * horizon * jumpScale * tailAttenuation);
    jumpPenalty = Math.max(0, Math.min(0.45, pJumpTouch));
  }

  const adjustedProb = Number(Math.max(0, Math.min(0.9999, baseFptProb * (1 - jumpPenalty))).toFixed(6));
  return {
    adjustedProb,
    ouBonus,
    jumpPenalty: Number(jumpPenalty.toFixed(5)),
    baseFptProb,
  };
}

export interface RankedProposalPair {
  contractType?: ContractTypeId;
  barrier: string;
  barrier2?: string;
  growthRate?: number;
  duration: number;
  durationUnit: string;
  estEv: number;
}

/**
 * Strategy 6: Local Yield-Surface Pre-Screening before consuming Deriv's 20/min proposal quota.
 * Scores all (contractType, barrier, duration) pairs locally and selects a diversified top subset.
 */
export function preRankProposalPairs(params: {
  symbol: string;
  spot: number;
  sigmaPerSqrtSec: number;
  driftPerSec: number;
  hurstExponent: number;
  micro?: MicrostructureMetrics;
  barriers: string[];
  durations: { duration: number; durationUnit: string; sec: number }[];
  predictYield: (args: { distance: number; sigmaPerSqrtSec: number; durationSec: number }) => number;
  maxPairs?: number;
  contractTypes?: ContractTypeId[];
  dualBarrierAbsList?: number[];
  growthRates?: number[];
}): RankedProposalPair[] {
  const maxPairs = params.maxPairs ?? 8;
  const profile = getDerivSubmarketProfile(params.symbol);
  const sigma = Math.max(params.sigmaPerSqrtSec, 0.02);
  const enabledTypes: ContractTypeId[] =
    params.contractTypes && params.contractTypes.length > 0 ? params.contractTypes : ['NOTOUCH'];

  const scored: {
    contractType: ContractTypeId;
    barrier: string;
    barrier2?: string;
    growthRate?: number;
    duration: number;
    durationUnit: string;
    direction: 'UPPER' | 'LOWER';
    sec: number;
    estEv: number;
  }[] = [];

  for (const ct of enabledTypes) {
    if (ct === 'ACCU') {
      if (profile.submarket === 'CRASH_BOOM') continue;
      const gList = params.growthRates && params.growthRates.length > 0 ? params.growthRates : [0.01, 0.02, 0.03];
      for (const g of gList) {
        const targetTicks = g <= 0.015 ? 10 : g <= 0.025 ? 8 : 6;
        const durSec = targetTicks * Math.max(1, profile.tickIntervalSec);
        const evalProb = evaluateContractProbability({
          contractType: 'ACCU',
          symbol: params.symbol,
          spot: params.spot,
          barrier: String(g),
          durationSec: durSec,
          driftPerSec: params.driftPerSec,
          sigmaPerSqrtSec: sigma,
          hurstExponent: params.hurstExponent,
          micro: params.micro,
          growthRate: g,
        });
        const predYield = predictContractShadowYield({
          contractType: 'ACCU',
          winProb: evalProb.winProb,
          distance: evalProb.barrierDistance,
          sigmaPerSqrtSec: sigma,
          durationSec: durSec,
          growthRate: g,
          targetTicks,
        });
        const estEv = evalProb.winProb * (1 + predYield) - 1;
        scored.push({
          contractType: 'ACCU',
          barrier: `${(g * 100).toFixed(0)}%`,
          growthRate: g,
          duration: targetTicks,
          durationUnit: 't',
          direction: 'UPPER',
          sec: durSec,
          estEv,
        });
      }
      continue;
    }

    for (const hd of params.durations) {
      const scale = hd.sec > 300 ? Math.max(1, Math.min(8, Math.sqrt(hd.sec / 150))) : 1;

      if (isDualBarrierContract(ct)) {
        const dualBases =
          params.dualBarrierAbsList && params.dualBarrierAbsList.length > 0
            ? params.dualBarrierAbsList
            : Array.from(
                new Set(
                  params.barriers
                    .map((b) => Math.abs(Number(b)))
                    .filter((n) => Number.isFinite(n) && n > 0)
                )
              ).slice(0, 3);
        const widths = dualBases.length > 0 ? dualBases : [Number((sigma * Math.sqrt(hd.sec) * 1.35).toFixed(2))];
        for (const baseW of widths) {
          const dist = Math.max(0.05, baseW * scale * (ct === 'EXPIRYRANGE' || ct === 'EXPIRYMISS' ? 1.05 : 1.35));
          const dec = dist < 1 ? 3 : 2;
          const bHi = `+${dist.toFixed(dec)}`;
          const bLo = `-${dist.toFixed(dec)}`;
          const evalProb = evaluateContractProbability({
            contractType: ct,
            symbol: params.symbol,
            spot: params.spot,
            barrier: bHi,
            barrier2: bLo,
            durationSec: hd.sec,
            driftPerSec: params.driftPerSec,
            sigmaPerSqrtSec: sigma,
            hurstExponent: params.hurstExponent,
            micro: params.micro,
          });
          const predYield = predictContractShadowYield({
            contractType: ct,
            winProb: evalProb.winProb,
            distance: dist,
            sigmaPerSqrtSec: sigma,
            durationSec: hd.sec,
          });
          const estEv = evalProb.winProb * (1 + predYield) - 1;
          scored.push({
            contractType: ct,
            barrier: bHi,
            barrier2: bLo,
            duration: hd.duration,
            durationUnit: hd.durationUnit,
            direction: 'UPPER',
            sec: hd.sec,
            estEv,
          });
        }
        continue;
      }

      for (const bStr of params.barriers) {
        const direction: 'UPPER' | 'LOWER' = bStr.startsWith('+') ? 'UPPER' : 'LOWER';
        if (ct === 'NOTOUCH' && profile.blockedSpikeDirection === direction) continue;
        if (ct === 'CALLE' && direction === 'LOWER') continue;
        if (ct === 'PUTE' && direction === 'UPPER') continue;

        const decMatch = bStr.split('.')[1];
        const decimals = decMatch ? Math.min(4, decMatch.length) : 2;
        const rawAbs = Math.abs(Number(bStr));
        if (!Number.isFinite(rawAbs) || rawAbs <= 0) continue;
        const mult = ct === 'ONETOUCH' ? 0.65 : ct === 'CALLE' || ct === 'PUTE' ? 0.45 : 1;
        const dist = rawAbs * scale * mult;
        const finalBarrier = `${direction === 'UPPER' ? '+' : '-'}${dist.toFixed(decimals)}`;

        if (ct === 'NOTOUCH') {
          const driftAway = direction === 'UPPER' ? -params.driftPerSec : params.driftPerSec;
          const { adjustedProb } = adjustedSurvivalProb({
            symbol: params.symbol,
            direction,
            spot: params.spot,
            barrierDistance: dist,
            driftAwayPerSec: driftAway,
            sigmaPerSqrtSec: sigma,
            durationSec: hd.sec,
            hurstExponent: params.hurstExponent,
            micro: params.micro,
          });
          const predYield = params.predictYield({ distance: dist, sigmaPerSqrtSec: sigma, durationSec: hd.sec });
          const estEv = adjustedProb * (1 + predYield) - 1;
          scored.push({
            contractType: 'NOTOUCH',
            barrier: finalBarrier,
            duration: hd.duration,
            durationUnit: hd.durationUnit,
            direction,
            sec: hd.sec,
            estEv,
          });
        } else {
          const evalProb = evaluateContractProbability({
            contractType: ct,
            symbol: params.symbol,
            spot: params.spot,
            barrier: finalBarrier,
            durationSec: hd.sec,
            driftPerSec: params.driftPerSec,
            sigmaPerSqrtSec: sigma,
            hurstExponent: params.hurstExponent,
            micro: params.micro,
          });
          const predYield = predictContractShadowYield({
            contractType: ct,
            winProb: evalProb.winProb,
            distance: dist,
            sigmaPerSqrtSec: sigma,
            durationSec: hd.sec,
          });
          const estEv = evalProb.winProb * (1 + predYield) - 1;
          scored.push({
            contractType: ct,
            barrier: finalBarrier,
            duration: hd.duration,
            durationUnit: hd.durationUnit,
            direction,
            sec: hd.sec,
            estEv,
          });
        }
      }
    }
  }

  scored.sort((a, b) => b.estEv - a.estEv);
  // Keep top balanced pairs so each active contract type & direction gets quoted when competitive
  const out: RankedProposalPair[] = [];
  const seen = new Set<string>();

  for (const ct of enabledTypes) {
    const bestForCt = scored.find((s) => s.contractType === ct);
    if (bestForCt && out.length < maxPairs) {
      const k = `${bestForCt.contractType}|${bestForCt.barrier}|${bestForCt.barrier2 || ''}|${bestForCt.growthRate ?? ''}|${bestForCt.duration}${bestForCt.durationUnit}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push({
          contractType: bestForCt.contractType,
          barrier: bestForCt.barrier,
          barrier2: bestForCt.barrier2,
          growthRate: bestForCt.growthRate,
          duration: bestForCt.duration,
          durationUnit: bestForCt.durationUnit,
          estEv: bestForCt.estEv,
        });
      }
    }
  }

  if (enabledTypes.includes('NOTOUCH')) {
    const upperBest = scored.find((s) => s.contractType === 'NOTOUCH' && s.direction === 'UPPER');
    const lowerBest = scored.find((s) => s.contractType === 'NOTOUCH' && s.direction === 'LOWER');
    for (const seed of [upperBest, lowerBest]) {
      if (seed && out.length < maxPairs) {
        const k = `${seed.contractType}|${seed.barrier}|${seed.barrier2 || ''}|${seed.growthRate ?? ''}|${seed.duration}${seed.durationUnit}`;
        if (!seen.has(k)) {
          seen.add(k);
          out.push({
            contractType: seed.contractType,
            barrier: seed.barrier,
            barrier2: seed.barrier2,
            growthRate: seed.growthRate,
            duration: seed.duration,
            durationUnit: seed.durationUnit,
            estEv: seed.estEv,
          });
        }
      }
    }
  }

  for (const item of scored) {
    if (out.length >= maxPairs) break;
    const k = `${item.contractType}|${item.barrier}|${item.barrier2 || ''}|${item.growthRate ?? ''}|${item.duration}${item.durationUnit}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({
      contractType: item.contractType,
      barrier: item.barrier,
      barrier2: item.barrier2,
      growthRate: item.growthRate,
      duration: item.duration,
      durationUnit: item.durationUnit,
      estEv: item.estEv,
    });
  }
  return out;
}

export function evaluateDynamicExit(params: {
  contractId: number;
  contractType?: ContractTypeId | string;
  buyPrice: number;
  bidPrice: number;
  payout: number;
  profit: number;
  curDist: number;
  initDist: number;
  elapsedFraction: number;
  takeProfitRatio: number;
  rescueDistanceRatio: number;
  bidHistory: { ts: number; bid: number }[];
}): DynamicExitEvaluation {
  const {
    contractId,
    buyPrice,
    bidPrice,
    payout,
    profit,
    curDist,
    initDist,
    elapsedFraction,
    takeProfitRatio,
    rescueDistanceRatio,
    bidHistory,
  } = params;
  const ct = normalizeContractType(params.contractType ?? 'NOTOUCH');

  const profitRatio = buyPrice > 0 ? profit / buyPrice : 0;
  const payoutCapture = payout > 0 ? bidPrice / payout : 0;
  const proximityRatio = initDist > 0 ? curDist / initDist : 1;

  let bidVelocityPerSec = 0;
  if (bidHistory.length >= 3) {
    const first = bidHistory[Math.max(0, bidHistory.length - 4)];
    const last = bidHistory[bidHistory.length - 1];
    const dt = Math.max(1, (last.ts - first.ts) / 1000);
    bidVelocityPerSec = (last.bid - first.bid) / dt;
  }

  // 1. Standard take-profit & near-max payout capture (applies across all contracts)
  if (profitRatio >= takeProfitRatio || (payout > 0 && payoutCapture >= 0.93)) {
    return {
      shouldSell: true,
      action: profitRatio >= takeProfitRatio ? 'TAKE_PROFIT' : 'PAYOUT_CAPTURE',
      reason: `BEST WAY OUT TAKE-PROFIT [${ct}]: Contract #${contractId} profit ${(profitRatio * 100).toFixed(1)}% (bid ${bidPrice.toFixed(2)}${payout > 0 ? ` / payout ${payout.toFixed(2)}` : ''}).`,
      bidVelocityPerSec,
    };
  }

  // 2. Accumulator (ACCU) compounded profit lock on momentum stall
  if (ct === 'ACCU') {
    if (
      profitRatio >= Math.max(0.08, takeProfitRatio * 0.5) &&
      bidHistory.length >= 4 &&
      bidVelocityPerSec <= 0
    ) {
      return {
        shouldSell: true,
        action: 'CONVEXITY_LOCK',
        reason: `ACCU COMPOUND PROFIT LOCK: Contract #${contractId} secured +${(profitRatio * 100).toFixed(1)}% accumulated gain before knockout risk.`,
        bidVelocityPerSec,
      };
    }
    return {
      shouldSell: false,
      action: 'NONE',
      reason: null,
      bidVelocityPerSec,
    };
  }

  // 3. Convexity / profit lock for all fixed-payout contracts
  const convexityThreshold = Math.max(0.06, takeProfitRatio * 0.65);
  if (
    elapsedFraction >= 0.48 &&
    profitRatio >= convexityThreshold &&
    payoutCapture >= 0.58 &&
    bidHistory.length >= 4 &&
    bidVelocityPerSec <= 0.002 * buyPrice
  ) {
    return {
      shouldSell: true,
      action: 'CONVEXITY_LOCK',
      reason: `CONVEXITY THETA LOCK [${ct}]: Contract #${contractId} captured ${(profitRatio * 100).toFixed(1)}% profit (${(payoutCapture * 100).toFixed(0)}% payout) at ${(elapsedFraction * 100).toFixed(0)}% duration with flattening bid slope.`,
      bidVelocityPerSec,
    };
  }

  // 4. Barrier-proximity rescue applies ONLY to stay-inside / avoid-touch barriers (NOTOUCH, RANGE, EXPIRYRANGE).
  //    For ONETOUCH / UPORDOWN / EXPIRYMISS / CALLE / PUTE, approaching the barrier is favorable!
  const avoidTouchFamily = ct === 'NOTOUCH' || ct === 'RANGE' || ct === 'EXPIRYRANGE';
  if (avoidTouchFamily && proximityRatio <= rescueDistanceRatio && profit > -0.75 * buyPrice) {
    return {
      shouldSell: true,
      action: 'BARRIER_RESCUE',
      reason: `BEST WAY OUT BARRIER RESCUE [${ct}]: Contract #${contractId} spot within ${(proximityRatio * 100).toFixed(1)}% of initial shield.`,
      bidVelocityPerSec,
    };
  }

  if (
    avoidTouchFamily &&
    proximityRatio <= Math.min(0.45, rescueDistanceRatio * 1.75) &&
    bidVelocityPerSec < -0.025 * buyPrice &&
    profit > -0.65 * buyPrice
  ) {
    return {
      shouldSell: true,
      action: 'VELOCITY_RESCUE',
      reason: `VELOCITY SHIELD RESCUE [${ct}]: Contract #${contractId} approaching barrier (${(proximityRatio * 100).toFixed(1)}% shield) with rapid bid decay.`,
      bidVelocityPerSec,
    };
  }

  return {
    shouldSell: false,
    action: 'NONE',
    reason: null,
    bidVelocityPerSec,
  };
}

/**
 * Strategy 9: UTC Session, Hour-Boundary (:00) & Rollover Calendar Guard.
 */
export function evaluateMacroCalendar(symbol: string, timestampSec = Date.now() / 1000): MacroCalendarState {
  const d = new Date(timestampSec * 1000);
  const utcDay = d.getUTCDay();
  const utcHour = d.getUTCHours();
  const utcMinute = d.getUTCMinutes();
  const profile = getDerivSubmarketProfile(symbol);
  const isFxMetal = profile.submarket === 'FX_METAL';
  const isWeekend = utcDay === 0 || utcDay === 6 || (utcDay === 5 && utcHour >= 21);

  const fxRolloverLock = isFxMetal && (utcHour === 21 || (utcHour === 20 && utcMinute >= 55) || (utcHour === 22 && utcMinute <= 5));
  const hourBoundaryCaution = (utcMinute === 59 || utcMinute <= 1) && isFxMetal;

  let session: MacroCalendarState['session'] = 'ASIA';
  if (isWeekend) session = 'WEEKEND';
  else if (fxRolloverLock) session = 'ROLLOVER';
  else if (utcHour >= 12 && utcHour < 16) session = 'LONDON_NY_OVERLAP';
  else if (utcHour >= 7 && utcHour < 16) session = 'LONDON';
  else if (utcHour >= 16 && utcHour < 21) session = 'NY';

  const macroShock = fxRolloverLock || (isWeekend && isFxMetal);
  const reason = fxRolloverLock
    ? `FX/Metal rollover spread window (${String(utcHour).padStart(2, '0')}:${String(utcMinute).padStart(2, '0')} UTC)`
    : isWeekend && isFxMetal
      ? 'Weekend FX/Metal market closure'
      : hourBoundaryCaution
        ? `UTC hour-boundary transition (${String(utcHour).padStart(2, '0')}:${String(utcMinute).padStart(2, '0')} UTC)`
        : `Session ${session} nominal`;

  return {
    utcHour,
    utcMinute,
    session,
    fxRolloverLock,
    hourBoundaryCaution,
    macroShock,
    reason,
  };
}

/**
 * Strategy 10: Brier-Calibrated & Streak-Adaptive Risk Governance.
 * Tightens EV requirements and scales recommended Kelly multiplier during
 * losing streaks or positive calibration error, without violating user's strict stake cap.
 */
export function computeAdaptiveKellyRisk(params: {
  recentOutcomes: { won: boolean; predictedProb: number }[];
  baseMinEv?: number;
}): CalibrationRiskState {
  const baseMinEv = params.baseMinEv ?? 0.03;
  const rows = params.recentOutcomes;
  const n = rows.length;
  if (n < 5) {
    return {
      status: 'NOMINAL',
      consecutiveLosses: 0,
      recentWinRate: n > 0 ? rows.filter((r) => r.won).length / n : 1,
      recentSamples: n,
      calibrationDrift: 0,
      kellyMultiplier: 1,
      minEvRequired: baseMinEv,
      reason: 'Insufficient recent closed trades for streak adjustment (nominal).',
    };
  }

  let consecutiveLosses = 0;
  for (let i = 0; i < rows.length; i++) {
    if (!rows[i].won) consecutiveLosses += 1;
    else break;
  }

  let wins = 0;
  let predSum = 0;
  for (const r of rows) {
    if (r.won) wins += 1;
    predSum += Number.isFinite(r.predictedProb) ? r.predictedProb : 0.7;
  }
  const recentWinRate = wins / n;
  const meanPred = predSum / n;
  // Positive calibrationDrift means model is overconfident vs realized wins
  const calibrationDrift = Math.max(-0.5, Math.min(0.5, meanPred - recentWinRate));

  let status: CalibrationRiskState['status'] = 'NOMINAL';
  let kellyMultiplier = 1.0;
  let minEvRequired = baseMinEv;

  if (consecutiveLosses >= 4 || (n >= 12 && calibrationDrift >= 0.14)) {
    status = 'PROBATION';
    kellyMultiplier = 0.25;
    minEvRequired = Number((baseMinEv + 0.035).toFixed(4));
  } else if (consecutiveLosses >= 2 || (n >= 10 && calibrationDrift >= 0.08)) {
    status = 'CAUTION';
    kellyMultiplier = 0.55;
    minEvRequired = Number((baseMinEv + 0.015).toFixed(4));
  }

  return {
    status,
    consecutiveLosses,
    recentWinRate: Number(recentWinRate.toFixed(4)),
    recentSamples: n,
    calibrationDrift: Number(calibrationDrift.toFixed(4)),
    kellyMultiplier,
    minEvRequired,
    reason:
      status === 'NOMINAL'
        ? `Calibration nominal (${(recentWinRate * 100).toFixed(1)}% win rate over n=${n}).`
        : `${status}: streak=${consecutiveLosses} losses, drift=${(calibrationDrift * 100).toFixed(1)}% -> Kelly x${kellyMultiplier}, minEV ${(minEvRequired * 100).toFixed(1)}%.`,
  };
}
