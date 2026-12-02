import { LEARNING_ENGINE } from './selfLearningEngine.ts';
import { evaluateMacroCalendar, getDerivSubmarketProfile } from './derivStrategies.ts';
import {
  type ContractToggleConfig,
  type ContractTypeId,
  isContractTypeEnabled,
  isDualBarrierContract,
  loadScopedContractToggles,
  normalizeContractToggles,
  normalizeContractType,
} from './contractTypes.ts';
import {
  type ChronometerState,
  isDurationAllowedByToggles,
  type MatrixCellEvaluation,
  normalizeWindowToggles,
  type ReconSummary,
  type WindowToggleConfig,
} from './windowMatrix.ts';

export interface AgentVote {
  agentId: number;
  name: string;
  specialty: string;
  verdict: 'APPROVE' | 'HOLD' | 'VETO';
  survivalProb: number;
  confidence: number;
  credibilityWeight: number;
  argument: string;
}

export function evaluateAll20Agents(params: {
  chrono: ChronometerState;
  recon: ReconSummary;
  cell: MatrixCellEvaluation;
  wsPingMs: number;
  oauthValid: boolean;
  accountBalance: number;
  stake: number;
  crossAssetShock?: boolean;
  minEvRequired?: number;
  allowFull5mWindow?: boolean;
  windowToggles?: Partial<WindowToggleConfig>;
  contractToggles?: Partial<ContractToggleConfig>;
}): {
  votes: AgentVote[];
  consensusVerdict: 'EXECUTE' | 'HOLD' | 'VETO';
  approvals: number;
  hardVetoes: number;
  weightedSurvivalProb: number;
} {
  const {
    chrono,
    recon,
    cell,
    wsPingMs,
    oauthValid,
    accountBalance,
    stake,
    crossAssetShock = false,
    minEvRequired,
    allowFull5mWindow = Boolean(chrono.full5mEnabled),
    windowToggles,
    contractToggles,
  } = params;
  const ct: ContractTypeId = normalizeContractType(cell.contractType ?? 'NOTOUCH');
  const cToggles = normalizeContractToggles(contractToggles ?? loadScopedContractToggles());
  const contractEnabled = isContractTypeEnabled(ct, cToggles);

  const w = LEARNING_ENGINE.getAgentWeights();
  const lessons = LEARNING_ENGINE.getStateSummary().recentLessons;
  const profile = getDerivSubmarketProfile(cell.symbol);
  const macro = evaluateMacroCalendar(cell.symbol, chrono.nowTs);

  const toggles = normalizeWindowToggles(
    windowToggles ?? chrono.windowToggles,
    Boolean(allowFull5mWindow || chrono.full5mEnabled)
  );
  const full5mActive = toggles.allowFull5mWindow;
  const early5mPhase = full5mActive && chrono.elapsedSec < 120;
  const multiWindowPhase = cell.durationSecEquiv > 300;
  // Accumulators trade continuously by tick count rather than 5m countdown expiration
  const durCheck =
    ct === 'ACCU'
      ? { allowed: toggles.allowLast3mWindow || toggles.allowFull5mWindow || true, windowTag: 'TICK_ACCU', reason: 'Tick-by-tick Accumulator continuous window' }
      : isDurationAllowedByToggles(cell.durationSecEquiv, chrono, toggles);
  const gateOk = ct === 'ACCU' ? contractEnabled : durCheck.allowed;
  const reconValid = recon.tickCount >= 4 && recon.reconRange >= 0;
  const er = recon.efficiencyRatio ?? 0;
  const jumpRatio = recon.jumpRatio ?? 0;
  const fptEdge = cell.fptSurvivalProb - cell.breakEvenWinProb;

  const behindExtreme =
    recon.reconRange === 0 ||
    (isDualBarrierContract(ct)
      ? cell.spot + cell.barrierDistance > recon.reconHigh &&
        cell.spot - cell.barrierDistance < recon.reconLow
      : (cell.direction === 'UPPER' && cell.spot + cell.barrierDistance > recon.reconHigh) ||
        (cell.direction === 'LOWER' && cell.spot - cell.barrierDistance < recon.reconLow));

  const velAway =
    (cell.direction === 'UPPER' && recon.tickVelocity <= 0) ||
    (cell.direction === 'LOWER' && recon.tickVelocity >= 0);
  const driftAwayOk =
    (cell.direction === 'UPPER' && recon.driftPerSec <= 0) ||
    (cell.direction === 'LOWER' && recon.driftPerSec >= 0);
  const velToward =
    (cell.direction === 'UPPER' && recon.tickVelocity >= 0) ||
    (cell.direction === 'LOWER' && recon.tickVelocity <= 0);
  const driftTowardOk =
    (cell.direction === 'UPPER' && recon.driftPerSec >= 0) ||
    (cell.direction === 'LOWER' && recon.driftPerSec <= 0);

  const isRangeStay = ct === 'RANGE' || ct === 'EXPIRYRANGE';
  const isBreakoutHit = ct === 'ONETOUCH' || ct === 'UPORDOWN' || ct === 'EXPIRYMISS';
  const isDirectional = ct === 'CALLE' || ct === 'PUTE';
  const isAccu = ct === 'ACCU';

  const rangeCalmOk = er <= 0.48 && jumpRatio <= 0.28;
  const exhausted =
    ct === 'NOTOUCH'
      ? velAway
      : isRangeStay || isAccu
        ? rangeCalmOk || Math.abs(recon.tickVelocity) <= Math.max(0.05, cell.barrierDistance * 0.15)
        : isDirectional || ct === 'ONETOUCH'
          ? velToward
          : Math.abs(recon.tickVelocity) > 0 || er >= 0.35;

  const driftFavorable =
    ct === 'NOTOUCH'
      ? driftAwayOk
      : isRangeStay || isAccu
        ? er <= 0.5
        : isDirectional || ct === 'ONETOUCH'
          ? driftTowardOk
          : er >= 0.38;

  const sweptShield =
    ct === 'NOTOUCH'
      ? (cell.direction === 'UPPER' && (recon.sweptHighExhaustion || behindExtreme)) ||
        (cell.direction === 'LOWER' && (recon.sweptLowExhaustion || behindExtreme))
      : isRangeStay
        ? behindExtreme || recon.sweptHighExhaustion || recon.sweptLowExhaustion
        : isAccu
          ? jumpRatio <= 0.25 && er <= 0.5
          : isBreakoutHit
            ? er >= 0.38 || fptEdge >= 0.025
            : driftTowardOk || er >= 0.32;

  const thetaFavorable =
    ct === 'NOTOUCH'
      ? chrono.phase === 'SNIPER_MID_180_240' ||
        chrono.phase === 'SNIPER_ULTRA_240_295' ||
        cell.durationSecEquiv <= 120 ||
        ((full5mActive || multiWindowPhase) && fptEdge >= 0.025 && recon.volRatio <= 1.22)
      : isAccu
        ? fptEdge >= 0.02 && jumpRatio <= 0.25
        : isBreakoutHit
          ? cell.durationSecEquiv >= 120 || fptEdge >= 0.02
          : fptEdge >= 0.015 || chrono.elapsedSec >= 120;

  const volOk =
    ct === 'NOTOUCH' || isRangeStay
      ? recon.volRatio <= profile.maxVolRatio
      : isAccu
        ? recon.volRatio <= Math.min(1.25, profile.maxVolRatio) && jumpRatio <= 0.28
        : isBreakoutHit
          ? recon.volRatio >= 0.85 && recon.volRatio <= 1.95
          : recon.volRatio <= 1.65;

  const adverseBreakout =
    ct === 'NOTOUCH'
      ? er > 0.62 && !driftFavorable && !exhausted
      : isRangeStay || isAccu
        ? er > 0.64
        : isDirectional
          ? er > 0.62 && !driftTowardOk
          : false;

  const spikeRiskVeto =
    ct === 'NOTOUCH'
      ? profile.blockedSpikeDirection !== null && profile.blockedSpikeDirection === cell.direction
      : isAccu
        ? profile.submarket === 'CRASH_BOOM' || (profile.submarket === 'JUMP' && jumpRatio > 0.24)
        : isDirectional
          ? profile.submarket === 'CRASH_BOOM' &&
            ((ct === 'CALLE' && profile.blockedSpikeDirection === 'LOWER') ||
              (ct === 'PUTE' && profile.blockedSpikeDirection === 'UPPER'))
          : false;

  const ivRatio = cell.ivRatio ?? 1.0;

  const rawBucket = LEARNING_ENGINE.buildBucketKey(
    cell.symbol,
    chrono.elapsedSec,
    cell.direction,
    recon.volRatio,
    cell.durationSecEquiv
  );
  const bucket = ct === 'NOTOUCH' ? rawBucket : `${ct}:${rawBucket}`;
  const post = LEARNING_ENGINE.getPosterior(bucket);
  const vetoesTriggered =
    isBreakoutHit && recon.volRatio <= 1.85
      ? []
      : LEARNING_ENGINE.evaluateVetoes(chrono.elapsedSec, recon.volRatio);
  const jumpStress = Math.max(0, cell.jumpPenalty ?? 0) * 0.5;
  const redTeamProb = Math.max(
    0.05,
    cell.fptSurvivalProb - (isBreakoutHit ? 0.03 : recon.volRatio > 1.1 ? 0.08 : 0.03) - jumpStress
  );
  const redVeto = vetoesTriggered.length > 0 || redTeamProb < cell.breakEvenWinProb;
  const evFloor = Math.max(0.03, minEvRequired ?? 0.03, profile.minEvFloor);
  const evOk = cell.expectedValuePerDollar >= evFloor && cell.kellyFraction > 0;
  const macroBlocked = crossAssetShock || macro.macroShock;
  const linucbKey =
    ct === 'NOTOUCH'
      ? `${cell.symbol}:${cell.durationVal}${cell.durationUnit}:${cell.direction}`
      : `${ct}:${cell.symbol}:${cell.durationVal}${cell.durationUnit}:${cell.direction}`;
  const linucbScore = LEARNING_ENGINE.scoreLinUCB(linucbKey, {
    elapsedSec: chrono.elapsedSec,
    volRatio: recon.volRatio,
    hurst: recon.hurstExponent,
    fptProb: cell.fptSurvivalProb,
    yieldNorm: cell.yieldPct / 100,
  });
  const infraOk = oauthValid && wsPingMs <= 1500 && accountBalance >= stake;

  const agent8Verdict: AgentVote['verdict'] = sweptShield
    ? 'APPROVE'
    : (early5mPhase || multiWindowPhase || ct !== 'NOTOUCH') && (fptEdge >= 0.02 || driftFavorable)
      ? 'HOLD'
      : 'VETO';

  const agent2Verdict: AgentVote['verdict'] =
    ct === 'NOTOUCH' || isRangeStay
      ? reconValid && behindExtreme
        ? 'APPROVE'
        : 'HOLD'
      : reconValid && (isAccu ? jumpRatio <= 0.25 : fptEdge >= 0.015)
        ? 'APPROVE'
        : 'HOLD';

  const agent3Verdict: AgentVote['verdict'] =
    contractEnabled && cell.payout > cell.askPrice && !spikeRiskVeto ? 'APPROVE' : 'VETO';

  const votes: AgentVote[] = [
    {
      agentId: 1,
      name: 'Window Chronometrist & Phase Controller',
      specialty: 'Multi-Window & Cycle Gatekeeper',
      verdict: gateOk ? 'APPROVE' : 'VETO',
      survivalProb: gateOk ? cell.fptSurvivalProb : 0.5,
      confidence: 0.98,
      credibilityWeight: w[1] ?? 0.05,
      argument: gateOk
        ? `Gate OPEN inside ${chrono.phase} [${durCheck.windowTag}] (${durCheck.reason}, t=${chrono.elapsedSec}s).`
        : `Gate LOCKED for ${ct} ${cell.durationVal}${cell.durationUnit} in ${chrono.phase}: ${durCheck.reason}.`,
    },
    {
      agentId: 2,
      name: 'First-2-Minutes Range & Trap Mapper',
      specialty: 'Min 0–2 Extremes & Sweep Shield',
      verdict: agent2Verdict,
      survivalProb: Math.min(0.98, cell.fptSurvivalProb + (agent2Verdict === 'APPROVE' ? 0.02 : -0.04)),
      confidence: 0.86,
      credibilityWeight: w[2] ?? 0.05,
      argument:
        ct === 'NOTOUCH'
          ? behindExtreme
            ? `Barrier sits outside ${multiWindowPhase ? 'horizon' : early5mPhase ? 'carryover/forming' : 'Min 0–2'} range [${recon.reconLow.toFixed(2)}, ${recon.reconHigh.toFixed(2)}].`
            : `Barrier lies inside ${multiWindowPhase ? 'rolling' : early5mPhase ? 'forming' : 'Min 0–2'} trap bounds.`
          : `[${ct}] Range structure checked against [${recon.reconLow.toFixed(2)}, ${recon.reconHigh.toFixed(2)}].`,
    },
    {
      agentId: 3,
      name: ct === 'NOTOUCH' ? 'Universe & NOTOUCH Contract Scanner' : 'Universe & Multi-Contract Scanner',
      specialty: 'contracts_for Eligibility',
      verdict: agent3Verdict,
      survivalProb: !contractEnabled || spikeRiskVeto ? 0.45 : cell.blendedSurvivalProb,
      confidence: 0.82,
      credibilityWeight: w[3] ?? 0.05,
      argument: !contractEnabled
        ? `VETO: Contract type ${ct} is turned OFF by user dashboard toggle (execution & learning paused).`
        : spikeRiskVeto
          ? `VETO: ${cell.symbol} (${profile.submarket}) structural spike hazard for ${ct}.`
          : `${cell.symbol} [${profile.submarket}] ${ct} contract verified at +${cell.yieldPct.toFixed(2)}% yield.`,
    },
    {
      agentId: 4,
      name: 'First-Passage Time Survival Mathematician',
      specialty: 'Wiener & Eigenfunction Probability Engine',
      verdict: fptEdge >= 0.025 ? 'APPROVE' : fptEdge >= 0 ? 'HOLD' : 'VETO',
      survivalProb: cell.fptSurvivalProb,
      confidence: 0.92,
      credibilityWeight: w[4] ?? 0.05,
      argument: `[${ct}] Model P_win=${(cell.fptSurvivalProb * 100).toFixed(2)}% vs break-even ${(cell.breakEvenWinProb * 100).toFixed(2)}%.`,
    },
    {
      agentId: 5,
      name: 'Barrier Offset & Payout Surface Optimizer',
      specialty: 'Implied-Vol Mispricing',
      verdict:
        (cell.yieldPct >= 8 && cell.expectedValuePerDollar > 0.02) ||
        (ivRatio >= 1.1 && cell.expectedValuePerDollar > 0.015) ||
        (isAccu && cell.expectedValuePerDollar > 0.025)
          ? 'APPROVE'
          : 'HOLD',
      survivalProb: cell.blendedSurvivalProb,
      confidence: 0.84,
      credibilityWeight: w[5] ?? 0.05,
      argument: `Barrier ${cell.barrier}${cell.barrier2 ? ` / ${cell.barrier2}` : ''} (${cell.durationVal}${cell.durationUnit}) pays +${cell.yieldPct.toFixed(2)}% (EV=${cell.expectedValuePerDollar >= 0 ? '+' : ''}${cell.expectedValuePerDollar.toFixed(4)}${cell.ivRatio !== undefined && ct === 'NOTOUCH' ? ` · IV/RV=${ivRatio.toFixed(2)}x` : ''}).`,
    },
    {
      agentId: 6,
      name: 'Tick-Velocity & Kinetic Exhaustion Physicist',
      specialty: 'Velocity & Deceleration',
      verdict: exhausted ? 'APPROVE' : 'HOLD',
      survivalProb: Math.min(0.98, cell.fptSurvivalProb + (exhausted ? 0.02 : -0.05)),
      confidence: 0.85,
      credibilityWeight: w[6] ?? 0.05,
      argument: exhausted
        ? `Tick velocity (${recon.tickVelocity.toFixed(4)}/s) confirms favorable regime for ${ct} (${cell.direction}).`
        : `Tick velocity (${recon.tickVelocity.toFixed(4)}/s) unfavorable for ${ct} (${cell.direction}).`,
    },
    {
      agentId: 7,
      name: 'Directional Drift & Asymmetry Strategist',
      specialty: 'Drift & Efficiency Ratio Alignment',
      verdict: adverseBreakout ? 'VETO' : driftFavorable ? 'APPROVE' : 'HOLD',
      survivalProb: adverseBreakout
        ? Math.max(0.35, cell.fptSurvivalProb - 0.14)
        : Math.min(0.98, cell.fptSurvivalProb + (driftFavorable ? 0.015 : -0.03)),
      confidence: 0.8,
      credibilityWeight: w[7] ?? 0.05,
      argument: adverseBreakout
        ? `VETO: Directional breakout (ER=${er.toFixed(2)}) opposes ${ct} (${cell.direction}).`
        : driftFavorable
          ? `Drift (${recon.driftPerSec.toFixed(5)}/s, ER=${er.toFixed(2)}) aligns with ${ct}.`
          : `Drift mildly unfavorable for ${ct} (ER=${er.toFixed(2)}).`,
    },
    {
      agentId: 8,
      name: 'Liquidity Magnet & Repulsion Cartographer',
      specialty: 'Structure & Magnet Positioning',
      verdict: agent8Verdict,
      survivalProb: sweptShield ? cell.blendedSurvivalProb : Math.max(0.4, cell.blendedSurvivalProb - (early5mPhase ? 0.05 : 0.12)),
      confidence: 0.88,
      credibilityWeight: w[8] ?? 0.05,
      argument: sweptShield
        ? `[${ct}] Structural barrier alignment verified.`
        : agent8Verdict === 'HOLD'
          ? `HOLD: [${ct}] structural position neutral (supported by model/drift edge).`
          : 'VETO: Barrier risks sitting inside an unswept liquidity pool.',
    },
    {
      agentId: 9,
      name: 'Theta Decay & Sub-Window Timing Sniper',
      specialty: 'Sub-Window Decay Slope',
      verdict: thetaFavorable ? 'APPROVE' : 'HOLD',
      survivalProb: cell.fptSurvivalProb,
      confidence: 0.87,
      credibilityWeight: w[9] ?? 0.05,
      argument: `Theta/time profile checked at t=${chrono.elapsedSec}s for ${ct} ${cell.durationVal}${cell.durationUnit}${full5mActive ? ' [Full-5m]' : ''}.`,
    },
    {
      agentId: 10,
      name: 'Volatility Compression & Regime Detector',
      specialty: 'Volatility Regime Alignment',
      verdict: volOk ? 'APPROVE' : 'VETO',
      survivalProb: volOk ? cell.fptSurvivalProb : Math.max(0.35, cell.fptSurvivalProb - 0.15),
      confidence: 0.89,
      credibilityWeight: w[10] ?? 0.05,
      argument: volOk
        ? `Vol ratio ${recon.volRatio.toFixed(2)}x fits ${ct} regime.`
        : `VETO: Volatility regime (${recon.volRatio.toFixed(2)}x) unsuitable for ${ct}.`,
    },
    {
      agentId: 11,
      name: 'Self-Collected Data & Historical Miner',
      specialty: 'SQLite Beta Prior Lookup',
      verdict: post.lowerCredibleBound >= cell.breakEvenWinProb ? 'APPROVE' : 'HOLD',
      survivalProb: post.mean,
      confidence: Math.min(0.95, 0.55 + post.samples * 0.02),
      credibilityWeight: w[11] ?? 0.05,
      argument: `${bucket}: posterior=${(post.mean * 100).toFixed(2)}% (LCB=${(post.lowerCredibleBound * 100).toFixed(2)}%, n=${post.samples}).`,
    },
    {
      agentId: 12,
      name: 'Cross-Asset & Macro Shock Sentinel',
      specialty: 'Macro & Hour-Boundary Guard',
      verdict: macroBlocked ? 'VETO' : 'APPROVE',
      survivalProb: macroBlocked ? 0.5 : cell.blendedSurvivalProb,
      confidence: 0.9,
      credibilityWeight: w[12] ?? 0.05,
      argument: macroBlocked
        ? `VETO: ${macro.macroShock ? macro.reason : 'Macro volatility spike detected.'}`
        : `Cross-asset macro state nominal (${macro.session}${macro.hourBoundaryCaution ? ', hour boundary caution' : ''}).`,
    },
    {
      agentId: 13,
      name: 'Adversarial Red-Team Critic',
      specialty: '3-Sigma Breach & Jump Stress Test',
      verdict: redVeto ? 'VETO' : 'APPROVE',
      survivalProb: redTeamProb,
      confidence: 0.91,
      credibilityWeight: w[13] ?? 0.05,
      argument: redVeto
        ? `RED-TEAM VETO: ${vetoesTriggered[0] || `Stressed ${ct} P_win below break-even.`}`
        : `Cleared 3-sigma + jump stress test (stressed P_win=${(redTeamProb * 100).toFixed(2)}%).`,
    },
    {
      agentId: 14,
      name: 'Real-Time Empirical Sandbox Back-Verifier',
      specialty: full5mActive ? 'Historical 5m Matrix Replay' : 'Historical Last-3m Replay',
      verdict: cell.posteriorSurvivalProb >= cell.breakEvenWinProb ? 'APPROVE' : 'HOLD',
      survivalProb: cell.posteriorSurvivalProb,
      confidence: 0.85,
      credibilityWeight: w[14] ?? 0.05,
      argument: `Empirical [${ct}] replay win rate = ${(cell.posteriorSurvivalProb * 100).toFixed(2)}%.`,
    },
    {
      agentId: 15,
      name: 'Asymmetric Payout & Fractional Kelly Actuary',
      specialty: 'EV & Adaptive Kelly Governance',
      verdict: evOk ? 'APPROVE' : 'VETO',
      survivalProb: cell.blendedSurvivalProb,
      confidence: 0.94,
      credibilityWeight: w[15] ?? 0.05,
      argument: evOk
        ? `Net EV=${(cell.expectedValuePerDollar * 100).toFixed(2)}% >= ${(evFloor * 100).toFixed(1)}% · Kelly=${(cell.kellyFraction * 100).toFixed(2)}%.`
        : `VETO: Net EV ${(cell.expectedValuePerDollar * 100).toFixed(2)}% below +${(evFloor * 100).toFixed(1)}% floor.`,
    },
    {
      agentId: 16,
      name: 'Live Contract Guardian',
      specialty: 'Best-Way-Out Early Sell Monitor',
      verdict: 'APPROVE',
      survivalProb: cell.blendedSurvivalProb,
      confidence: 0.88,
      credibilityWeight: w[16] ?? 0.05,
      argument: `Armed for [${ct}] tick-by-tick proposal_open_contract profit lock.`,
    },
    {
      agentId: 17,
      name: 'Forensic Post-Mortem Autopsy Surgeon',
      specialty: 'Window Close MAE Autopsy',
      verdict: 'APPROVE',
      survivalProb: cell.blendedSurvivalProb,
      confidence: 0.8,
      credibilityWeight: w[17] ?? 0.05,
      argument: lessons[0] || 'Awaiting first settled window counterfactual autopsy.',
    },
    {
      agentId: 18,
      name: 'Self-Learning & Strategy Evolution Engineer',
      specialty: 'LinUCB & Hedge Weight Evolution',
      verdict: linucbScore >= 0 ? 'APPROVE' : 'HOLD',
      survivalProb: cell.blendedSurvivalProb,
      confidence: 0.84,
      credibilityWeight: w[18] ?? 0.05,
      argument: `LinUCB [${ct}] arm score = ${linucbScore >= 0 ? '+' : ''}${linucbScore.toFixed(4)}.`,
    },
    {
      agentId: 19,
      name: 'OAuth Session, Account Sync & Latency Auditor',
      specialty: 'Deriv RTT & Balance Audit',
      verdict: infraOk ? 'APPROVE' : 'VETO',
      survivalProb: cell.blendedSurvivalProb,
      confidence: 0.99,
      credibilityWeight: w[19] ?? 0.05,
      argument: infraOk
        ? `Deriv WS RTT=${wsPingMs.toFixed(1)}ms · Balance ${accountBalance.toFixed(2)} >= Stake ${stake.toFixed(2)}.`
        : `VETO: Infra check failed (RTT=${wsPingMs.toFixed(1)}ms, OAuth=${oauthValid}, Bal=${accountBalance.toFixed(2)}).`,
    },
  ];

  const hardVetoes = votes.filter((v) => v.verdict === 'VETO').length;
  const approvals = votes.filter((v) => v.verdict === 'APPROVE').length;
  const totalW = votes.reduce((s, v) => s + v.credibilityWeight, 0) || 1;
  const weightedSurvivalProb = Number(
    (votes.reduce((s, v) => s + v.survivalProb * v.credibilityWeight, 0) / totalW).toFixed(4)
  );
  const consensusGo = hardVetoes === 0 && approvals >= 14 && weightedSurvivalProb > cell.breakEvenWinProb;

  votes.push({
    agentId: 20,
    name: 'Supreme Consensus Arbiter',
    specialty: 'Hedge-Weighted Final Decision',
    verdict: consensusGo ? 'APPROVE' : hardVetoes > 0 ? 'VETO' : 'HOLD',
    survivalProb: weightedSurvivalProb,
    confidence: 0.95,
    credibilityWeight: w[20] ?? 0.05,
    argument: consensusGo
      ? `CONSENSUS EXECUTE [${ct}]: ${approvals}/19 approvals, 0 hard vetoes, Hedge P_win=${(weightedSurvivalProb * 100).toFixed(2)}%.`
      : `CONSENSUS BLOCKED [${ct}]: ${hardVetoes} hard veto(es), ${approvals}/19 approvals, Hedge P_win=${(weightedSurvivalProb * 100).toFixed(2)}%.`,
  });

  return {
    votes,
    consensusVerdict: consensusGo ? 'EXECUTE' : hardVetoes > 0 ? 'VETO' : 'HOLD',
    approvals,
    hardVetoes,
    weightedSurvivalProb,
  };
}
