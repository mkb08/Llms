import {
  adjustedSurvivalProb,
  getDerivSubmarketProfile,
  type MicrostructureMetrics,
} from './derivStrategies.ts';
import { DATA_COLLECTOR } from './dataCollector.ts';
import { STRICT_SETTINGS_KEY } from './positionLimits.ts';

export type ContractTypeId =
  | 'NOTOUCH'
  | 'ONETOUCH'
  | 'RANGE'
  | 'UPORDOWN'
  | 'EXPIRYRANGE'
  | 'EXPIRYMISS'
  | 'CALLE'
  | 'PUTE'
  | 'ACCU';

export const ALL_CONTRACT_TYPES: ContractTypeId[] = [
  'NOTOUCH',
  'ONETOUCH',
  'RANGE',
  'UPORDOWN',
  'EXPIRYRANGE',
  'EXPIRYMISS',
  'CALLE',
  'PUTE',
  'ACCU',
];

export interface ContractToggleConfig {
  allowNotouch: boolean;
  allowOnetouch: boolean;
  allowRangeDual: boolean;
  allowExpiryDual: boolean;
  allowCallPut: boolean;
  allowAccu: boolean;
}

export const DEFAULT_CONTRACT_TOGGLES: ContractToggleConfig = {
  allowNotouch: true,
  allowOnetouch: false,
  allowRangeDual: false,
  allowExpiryDual: false,
  allowCallPut: false,
  allowAccu: false,
};

export function normalizeContractToggles(
  input?: Partial<ContractToggleConfig> | null
): ContractToggleConfig {
  return {
    allowNotouch:
      typeof input?.allowNotouch === 'boolean' ? input.allowNotouch : DEFAULT_CONTRACT_TOGGLES.allowNotouch,
    allowOnetouch: Boolean(input?.allowOnetouch),
    allowRangeDual: Boolean(input?.allowRangeDual),
    allowExpiryDual: Boolean(input?.allowExpiryDual),
    allowCallPut: Boolean(input?.allowCallPut),
    allowAccu: Boolean(input?.allowAccu),
  };
}

export function extractContractTogglesFromSettings(
  saved?: Record<string, unknown> | null
): ContractToggleConfig {
  if (!saved || typeof saved !== 'object') return { ...DEFAULT_CONTRACT_TOGGLES };
  const nested =
    saved.contractToggles && typeof saved.contractToggles === 'object'
      ? (saved.contractToggles as Partial<ContractToggleConfig>)
      : {};
  return normalizeContractToggles({
    allowNotouch:
      typeof saved.allowNotouch === 'boolean'
        ? saved.allowNotouch
        : typeof nested.allowNotouch === 'boolean'
          ? nested.allowNotouch
          : DEFAULT_CONTRACT_TOGGLES.allowNotouch,
    allowOnetouch: Boolean(saved.allowOnetouch ?? nested.allowOnetouch),
    allowRangeDual: Boolean(saved.allowRangeDual ?? nested.allowRangeDual),
    allowExpiryDual: Boolean(saved.allowExpiryDual ?? nested.allowExpiryDual),
    allowCallPut: Boolean(saved.allowCallPut ?? nested.allowCallPut),
    allowAccu: Boolean(saved.allowAccu ?? nested.allowAccu),
  });
}

/** Read the current scoped account's contract toggles (falling back to inherited __system__ settings). */
export function loadScopedContractToggles(): ContractToggleConfig {
  try {
    const saved = DATA_COLLECTOR.loadSystemSetting<Record<string, unknown>>(STRICT_SETTINGS_KEY);
    return extractContractTogglesFromSettings(saved);
  } catch {
    return { ...DEFAULT_CONTRACT_TOGGLES };
  }
}

export function normalizeContractType(raw?: unknown): ContractTypeId {
  const upper = String(raw || 'NOTOUCH').trim().toUpperCase();
  if (ALL_CONTRACT_TYPES.includes(upper as ContractTypeId)) {
    return upper as ContractTypeId;
  }
  if (upper === 'CALL') return 'CALLE';
  if (upper === 'PUT') return 'PUTE';
  return 'NOTOUCH';
}

export function isContractTypeEnabled(
  contractType: unknown,
  togglesInput?: Partial<ContractToggleConfig> | null
): boolean {
  const toggles = normalizeContractToggles(togglesInput);
  const ct = normalizeContractType(contractType);
  switch (ct) {
    case 'NOTOUCH':
      return toggles.allowNotouch;
    case 'ONETOUCH':
      return toggles.allowOnetouch;
    case 'RANGE':
    case 'UPORDOWN':
      return toggles.allowRangeDual;
    case 'EXPIRYRANGE':
    case 'EXPIRYMISS':
      return toggles.allowExpiryDual;
    case 'CALLE':
    case 'PUTE':
      return toggles.allowCallPut;
    case 'ACCU':
      return toggles.allowAccu;
  }
}

export function anyContractEnabled(togglesInput?: Partial<ContractToggleConfig> | null): boolean {
  const t = normalizeContractToggles(togglesInput);
  return Boolean(
    t.allowNotouch ||
      t.allowOnetouch ||
      t.allowRangeDual ||
      t.allowExpiryDual ||
      t.allowCallPut ||
      t.allowAccu
  );
}

export function getEnabledContractTypes(
  togglesInput?: Partial<ContractToggleConfig> | null
): ContractTypeId[] {
  const t = normalizeContractToggles(togglesInput);
  const out: ContractTypeId[] = [];
  if (t.allowNotouch) out.push('NOTOUCH');
  if (t.allowOnetouch) out.push('ONETOUCH');
  if (t.allowRangeDual) out.push('RANGE', 'UPORDOWN');
  if (t.allowExpiryDual) out.push('EXPIRYRANGE', 'EXPIRYMISS');
  if (t.allowCallPut) out.push('CALLE', 'PUTE');
  if (t.allowAccu) out.push('ACCU');
  return out;
}

export function activeContractLabels(togglesInput?: Partial<ContractToggleConfig> | null): string[] {
  const t = normalizeContractToggles(togglesInput);
  const labels: string[] = [];
  if (t.allowNotouch) labels.push('NOTOUCH');
  if (t.allowOnetouch) labels.push('ONETOUCH');
  if (t.allowRangeDual) labels.push('RANGE/UPORDOWN');
  if (t.allowExpiryDual) labels.push('EXPIRY DUAL');
  if (t.allowCallPut) labels.push('CALLE/PUTE');
  if (t.allowAccu) labels.push('ACCU');
  return labels;
}

export function isDualBarrierContract(ct: ContractTypeId): boolean {
  return ct === 'RANGE' || ct === 'UPORDOWN' || ct === 'EXPIRYRANGE' || ct === 'EXPIRYMISS';
}

export function isPathTouchContract(ct: ContractTypeId): boolean {
  return ct === 'NOTOUCH' || ct === 'ONETOUCH' || ct === 'RANGE' || ct === 'UPORDOWN';
}

export function inferContractTypeFromTrade(trade: Record<string, unknown>): ContractTypeId {
  if (typeof trade.context_json === 'string' && trade.context_json) {
    try {
      const parsed = JSON.parse(trade.context_json) as Record<string, unknown>;
      if (parsed.contractType) return normalizeContractType(parsed.contractType);
      const extra = parsed.extra as Record<string, unknown> | undefined;
      if (extra?.contractType) return normalizeContractType(extra.contractType);
      if (typeof parsed.shortcode === 'string') {
        const prefix = parsed.shortcode.split('_')[0];
        if (ALL_CONTRACT_TYPES.includes(prefix as ContractTypeId)) return prefix as ContractTypeId;
      }
    } catch {
      // Ignore malformed JSON
    }
  }
  if (typeof trade.arm_key === 'string' && trade.arm_key) {
    const first = trade.arm_key.split('|')[0];
    if (ALL_CONTRACT_TYPES.includes(first as ContractTypeId)) return first as ContractTypeId;
  }
  if (typeof trade.direction === 'string') {
    const first = trade.direction.split(':')[0];
    if (ALL_CONTRACT_TYPES.includes(first as ContractTypeId)) return first as ContractTypeId;
  }
  return 'NOTOUCH';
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

/**
 * Exact eigenfunction expansion of double-barrier Brownian first-passage survival probability:
 * P(min_t X_t > -lowDist AND max_t X_t < +highDist) over [0, T], adjusted for OU / jumps.
 */
export function dualBarrierSurvivalProb(params: {
  symbol: string;
  spot: number;
  highDistance: number;
  lowDistance: number;
  driftUpPerSec: number;
  sigmaPerSqrtSec: number;
  durationSec: number;
  hurstExponent: number;
  micro?: MicrostructureMetrics;
}): { survivalProb: number; ouBonus: number; jumpPenalty: number } {
  const dH = Math.max(1e-6, Math.abs(params.highDistance));
  const dL = Math.max(1e-6, Math.abs(params.lowDistance));
  const L = dH + dL;
  const x0 = dL;
  const t = Math.max(1, params.durationSec);
  const sigma = Math.max(1e-7, params.sigmaPerSqrtSec);
  const profile = getDerivSubmarketProfile(params.symbol);
  const micro = params.micro;

  let mu = params.driftUpPerSec;
  let ouBonus = 0;
  if (micro && micro.equilibriumPrice > 0 && params.hurstExponent < 0.46 && micro.meanReversionTheta > 0) {
    const displacement = params.spot - micro.equilibriumPrice;
    const restoringDrift = -micro.meanReversionTheta * displacement;
    mu += restoringDrift * profile.ouWeight;
    ouBonus = Number((Math.abs(restoringDrift) * profile.ouWeight).toFixed(6));
  }

  const varT = sigma * sigma * t;
  const beta = Math.max(-25 / L, Math.min(25 / L, mu / (sigma * sigma)));
  const expDriftArg = -beta * x0 - 0.5 * beta * beta * varT;

  let sum = 0;
  for (let k = 1; k <= 24; k++) {
    const kPi = k * Math.PI;
    const lambda = kPi / L;
    const expTime = Math.exp(-0.5 * lambda * lambda * varT + expDriftArg);
    if (expTime < 1e-10) break;
    const signAlt = k % 2 === 1 ? -1 : 1;
    const integralY = (lambda * (1 - signAlt * Math.exp(beta * L))) / (beta * beta + lambda * lambda);
    sum += expTime * Math.sin(lambda * x0) * integralY;
  }

  const baseSurv = Math.max(0.0001, Math.min(0.9999, (2 / L) * sum));

  let jumpPenalty = 0;
  if (micro && (profile.jumpSensitive || micro.jumpRatio > 0.22)) {
    const jumpScale = profile.submarket === 'JUMP' ? 0.6 : profile.submarket === 'CRASH_BOOM' ? 0.7 : 0.38;
    const rawLambda = Math.max(micro.jumpIntensityPerSec, micro.jumpRatio * 0.0085);
    const minBarrier = Math.min(dH, dL);
    const zSafety = minBarrier / Math.max(1e-6, sigma * Math.sqrt(t));
    const tailAtten = Math.exp(-0.5 * Math.max(0, zSafety));
    jumpPenalty = Math.max(0, Math.min(0.5, 1 - Math.exp(-rawLambda * t * jumpScale * tailAtten)));
  }

  const survivalProb = Number(Math.max(0.0001, Math.min(0.9999, baseSurv * (1 - jumpPenalty))).toFixed(6));
  return { survivalProb, ouBonus, jumpPenalty: Number(jumpPenalty.toFixed(5)) };
}

/**
 * Terminal distribution probabilities for Expiry Dual (EXPIRYRANGE/EXPIRYMISS) &
 * Higher/Lower offset barrier (CALLE/PUTE).
 */
export function terminalBarrierWinProb(params: {
  contractType: 'EXPIRYRANGE' | 'EXPIRYMISS' | 'CALLE' | 'PUTE';
  symbol: string;
  spot: number;
  signedBarrierHigh: number;
  signedBarrierLow?: number;
  driftUpPerSec: number;
  sigmaPerSqrtSec: number;
  durationSec: number;
  hurstExponent: number;
  micro?: MicrostructureMetrics;
}): { winProb: number; ouBonus: number; jumpPenalty: number } {
  const { contractType, symbol, spot, signedBarrierHigh, signedBarrierLow, driftUpPerSec, sigmaPerSqrtSec, durationSec, hurstExponent, micro } = params;
  const profile = getDerivSubmarketProfile(symbol);
  const t = Math.max(1, durationSec);
  const sigmaBase = Math.max(1e-7, sigmaPerSqrtSec);

  let muEff = driftUpPerSec;
  let ouBonus = 0;
  if (micro && micro.equilibriumPrice > 0 && hurstExponent < 0.48 && micro.meanReversionTheta > 0) {
    const displacement = spot - micro.equilibriumPrice;
    const restoringDrift = -micro.meanReversionTheta * displacement;
    muEff += restoringDrift * profile.ouWeight;
    ouBonus = Number((Math.abs(restoringDrift) * profile.ouWeight).toFixed(6));
  }

  // Jumps widen terminal distribution tails
  const jumpRatio = micro?.jumpRatio ?? 0;
  const fatTailScale = Math.sqrt(1 + (profile.jumpSensitive ? 0.55 : 0.3) * jumpRatio);
  const denom = sigmaBase * fatTailScale * Math.sqrt(t);

  if (contractType === 'EXPIRYRANGE' || contractType === 'EXPIRYMISS') {
    const hiOffset = Math.abs(signedBarrierHigh);
    const loOffset = -Math.abs(signedBarrierLow ?? signedBarrierHigh);
    const zHi = (hiOffset - muEff * t) / denom;
    const zLo = (loOffset - muEff * t) / denom;
    const pInside = Math.max(0.001, Math.min(0.999, normCdf(zHi) - normCdf(zLo)));
    const pOut = Math.max(0.001, Math.min(0.999, 1 - pInside));
    const winProb = contractType === 'EXPIRYRANGE' ? pInside : pOut;
    return {
      winProb: Number(winProb.toFixed(6)),
      ouBonus,
      jumpPenalty: Number((jumpRatio * 0.1).toFixed(5)),
    };
  }

  // CALLE (Spot_T > Spot_0 + signedOffset) or PUTE (Spot_T < Spot_0 + signedOffset)
  const thresholdOffset = signedBarrierHigh;
  const z = (thresholdOffset - muEff * t) / denom;
  const rawWin = contractType === 'CALLE' ? 1 - normCdf(z) : normCdf(z);
  const winProb = Math.max(0.001, Math.min(0.999, rawWin));
  return {
    winProb: Number(winProb.toFixed(6)),
    ouBonus,
    jumpPenalty: 0,
  };
}

export const ACCU_GROWTH_RATES = [0.01, 0.02, 0.03, 0.04, 0.05] as const;

export function accuKnockoutSigmaMultiple(growthRate: number): number {
  const g = Math.max(0.01, Math.min(0.05, growthRate));
  // Higher growth rate tightens Deriv's dynamic tick knock-out band symmetrically
  return Number((2.82 - (g - 0.01) * 28.5).toFixed(4));
}

/**
 * Exact survival & compounded yield estimator for Deriv Accumulators (ACCU).
 * A trade held for `targetTicks` wins (1 + growthRate)^targetTicks - 1 iff every
 * tick delta stays inside Deriv's calibrated per-tick barrier.
 */
export function accumulatorMetrics(params: {
  symbol: string;
  spot: number;
  growthRate: number;
  targetTicks: number;
  sigmaPerSqrtSec: number;
  hurstExponent: number;
  micro?: MicrostructureMetrics;
}): {
  winProb: number;
  perTickStayProb: number;
  yieldPct: number;
  breakEvenProb: number;
  knockOutBandPrice: number;
  jumpPenalty: number;
  durationSecEquiv: number;
} {
  const profile = getDerivSubmarketProfile(params.symbol);
  const g = Math.max(0.01, Math.min(0.05, params.growthRate));
  const ticks = Math.max(2, Math.min(40, Math.round(params.targetTicks)));
  const tickSec = Math.max(1, profile.tickIntervalSec);
  const sigmaTick = Math.max(1e-7, params.sigmaPerSqrtSec * Math.sqrt(tickSec));

  // Unsuitable submarkets (CRASH_BOOM spikes or pure JUMP) have higher per-tick tail knockout risk
  const jumpRatio = params.micro?.jumpRatio ?? 0;
  const er = params.micro?.efficiencyRatio ?? 0;
  const sigmaMult = accuKnockoutSigmaMultiple(g);
  const knockOutBandPrice = sigmaMult * sigmaTick;

  // Normal per-tick stay probability minus jump/trending tail attrition
  const normalStay = Math.max(0.5, Math.min(0.9995, 2 * normCdf(sigmaMult) - 1));
  const jumpDrag =
    (profile.submarket === 'CRASH_BOOM' ? 0.08 : profile.submarket === 'JUMP' ? 0.055 : 0.018) *
    (0.35 + jumpRatio);
  const trendDrag = er > 0.55 ? (er - 0.55) * 0.04 : 0;
  const perTickStayProb = Math.max(0.45, Math.min(0.998, normalStay - jumpDrag - trendDrag));

  const winProb = Math.max(0.005, Math.min(0.99, Math.pow(perTickStayProb, ticks)));
  const compoundedYieldRatio = Math.pow(1 + g, ticks) - 1;
  const yieldPct = Number((compoundedYieldRatio * 100).toFixed(2));
  const breakEvenProb = Number((1 / (1 + compoundedYieldRatio)).toFixed(4));

  return {
    winProb: Number(winProb.toFixed(6)),
    perTickStayProb: Number(perTickStayProb.toFixed(5)),
    yieldPct,
    breakEvenProb,
    knockOutBandPrice: Number(knockOutBandPrice.toFixed(6)),
    jumpPenalty: Number((jumpDrag * ticks * 0.25).toFixed(5)),
    durationSecEquiv: Math.round(ticks * tickSec),
  };
}

/**
 * Calibrated shadow/counterfactual yield estimator for any contract type.
 * For NOTOUCH uses online-fitted PAYOUT_MODEL surface; for all new types uses
 * calibrated theoretical probability minus realistic Deriv house margin (~4.5%).
 */
export function predictContractShadowYield(params: {
  contractType: ContractTypeId;
  winProb: number;
  distance: number;
  sigmaPerSqrtSec: number;
  durationSec: number;
  growthRate?: number;
  targetTicks?: number;
  predictNotouchYield?: (args: { distance: number; sigmaPerSqrtSec: number; durationSec: number }) => number;
}): number {
  const { contractType, winProb, distance, sigmaPerSqrtSec, durationSec, predictNotouchYield } = params;
  if (contractType === 'NOTOUCH') {
    if (predictNotouchYield) {
      return predictNotouchYield({ distance, sigmaPerSqrtSec, durationSec });
    }
    const z = Math.max(1e-6, Math.abs(distance)) / (Math.max(1e-6, sigmaPerSqrtSec) * Math.sqrt(Math.max(1, durationSec)));
    const logYield = Math.log(1.45) - 0.5 * Math.log(z);
    const yieldPct = Math.exp(Math.max(Math.log(1.03), Math.min(Math.log(5), logYield))) - 1;
    return Number(Math.max(0.03, Math.min(4, yieldPct)).toFixed(4));
  }
  if (contractType === 'ACCU') {
    const g = Math.max(0.01, Math.min(0.05, params.growthRate ?? 0.02));
    const ticks = Math.max(2, Math.min(30, params.targetTicks ?? 8));
    return Number((Math.pow(1 + g, ticks) - 1).toFixed(4));
  }
  // Fair decimal odds = 1/P - 1; apply realistic ~4.8% Deriv margin
  const clampedP = Math.max(0.08, Math.min(0.95, winProb));
  const fairGrossPayoutMult = (1 / clampedP) * 0.952;
  const netYield = fairGrossPayoutMult - 1;
  return Number(Math.max(0.03, Math.min(6.5, netYield)).toFixed(4));
}

export function evaluateContractProbability(params: {
  contractType: ContractTypeId;
  symbol: string;
  spot: number;
  barrier: string;
  barrier2?: string;
  durationSec: number;
  driftPerSec: number;
  sigmaPerSqrtSec: number;
  hurstExponent: number;
  micro?: MicrostructureMetrics;
  growthRate?: number;
}): {
  winProb: number;
  direction: 'UPPER' | 'LOWER';
  barrierDistance: number;
  barrier2Distance?: number;
  ouBonus: number;
  jumpPenalty: number;
  impliedDual?: boolean;
} {
  const {
    contractType,
    symbol,
    spot,
    barrier,
    barrier2,
    durationSec,
    driftPerSec,
    sigmaPerSqrtSec,
    hurstExponent,
    micro,
    growthRate,
  } = params;

  const parseOffset = (b: string | undefined, fallbackSign = 1): number => {
    if (!b) return 0;
    const raw = Number(b);
    if (!Number.isFinite(raw)) return 0;
    if (b.startsWith('+') || b.startsWith('-')) return raw;
    return spot > 0 ? raw - spot : Math.abs(raw) * fallbackSign;
  };

  if (contractType === 'ACCU') {
    const g = Math.max(0.01, Math.min(0.05, growthRate ?? (Number(barrier) > 0 && Number(barrier) <= 0.1 ? Number(barrier) : 0.02)));
    const targetTicks = Math.max(3, Math.min(30, Math.round(durationSec / Math.max(1, getDerivSubmarketProfile(symbol).tickIntervalSec))));
    const m = accumulatorMetrics({
      symbol,
      spot,
      growthRate: g,
      targetTicks,
      sigmaPerSqrtSec,
      hurstExponent,
      micro,
    });
    return {
      winProb: m.winProb,
      direction: 'UPPER',
      barrierDistance: m.knockOutBandPrice,
      ouBonus: 0,
      jumpPenalty: m.jumpPenalty,
    };
  }

  const offset1 = parseOffset(barrier, 1);
  const direction: 'UPPER' | 'LOWER' =
    contractType === 'PUTE' || (offset1 < 0 && !isDualBarrierContract(contractType)) ? 'LOWER' : 'UPPER';
  const dist1 = Math.max(1e-6, Math.abs(offset1));

  if (contractType === 'RANGE' || contractType === 'UPORDOWN') {
    const offset2 = barrier2 ? parseOffset(barrier2, -1) : -dist1;
    const highDist = Math.max(1e-6, Math.max(Math.abs(offset1), offset1 > 0 ? offset1 : Math.abs(offset2)));
    const lowDist = Math.max(1e-6, barrier2 ? Math.abs(offset2) : dist1);
    const dual = dualBarrierSurvivalProb({
      symbol,
      spot,
      highDistance: highDist,
      lowDistance: lowDist,
      driftUpPerSec: driftPerSec,
      sigmaPerSqrtSec,
      durationSec,
      hurstExponent,
      micro,
    });
    const winProb =
      contractType === 'RANGE'
        ? dual.survivalProb
        : Number(Math.max(0.0001, Math.min(0.9999, 1 - dual.survivalProb)).toFixed(6));
    return {
      winProb,
      direction: 'UPPER',
      barrierDistance: highDist,
      barrier2Distance: lowDist,
      ouBonus: dual.ouBonus,
      jumpPenalty: dual.jumpPenalty,
      impliedDual: true,
    };
  }

  if (contractType === 'EXPIRYRANGE' || contractType === 'EXPIRYMISS') {
    const offset2 = barrier2 ? parseOffset(barrier2, -1) : -dist1;
    const highDist = Math.max(1e-6, Math.abs(offset1));
    const lowDist = Math.max(1e-6, Math.abs(offset2));
    const term = terminalBarrierWinProb({
      contractType,
      symbol,
      spot,
      signedBarrierHigh: highDist,
      signedBarrierLow: lowDist,
      driftUpPerSec: driftPerSec,
      sigmaPerSqrtSec,
      durationSec,
      hurstExponent,
      micro,
    });
    return {
      winProb: term.winProb,
      direction: 'UPPER',
      barrierDistance: highDist,
      barrier2Distance: lowDist,
      ouBonus: term.ouBonus,
      jumpPenalty: term.jumpPenalty,
      impliedDual: true,
    };
  }

  if (contractType === 'CALLE' || contractType === 'PUTE') {
    const signedOffset = offset1;
    const term = terminalBarrierWinProb({
      contractType,
      symbol,
      spot,
      signedBarrierHigh: signedOffset,
      driftUpPerSec: driftPerSec,
      sigmaPerSqrtSec,
      durationSec,
      hurstExponent,
      micro,
    });
    return {
      winProb: term.winProb,
      direction: contractType === 'CALLE' ? 'UPPER' : 'LOWER',
      barrierDistance: dist1,
      ouBonus: term.ouBonus,
      jumpPenalty: term.jumpPenalty,
    };
  }

  // NOTOUCH / ONETOUCH: single barrier first-passage time
  const driftAway = direction === 'UPPER' ? -driftPerSec : driftPerSec;
  const fpt = adjustedSurvivalProb({
    symbol,
    direction,
    spot,
    barrierDistance: dist1,
    driftAwayPerSec: driftAway,
    sigmaPerSqrtSec,
    durationSec,
    hurstExponent,
    micro,
  });
  const winProb =
    contractType === 'ONETOUCH'
      ? Number(Math.max(0.0001, Math.min(0.9999, 1 - fpt.adjustedProb)).toFixed(6))
      : fpt.adjustedProb;

  return {
    winProb,
    direction,
    barrierDistance: dist1,
    ouBonus: contractType === 'ONETOUCH' ? -fpt.ouBonus : fpt.ouBonus,
    jumpPenalty: contractType === 'ONETOUCH' ? -fpt.jumpPenalty : fpt.jumpPenalty,
  };
}
