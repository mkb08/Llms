import { canAutoTradeMarket, getMarketPolicy, getMarketRankings, getSelectedMarketUniverse, shouldPreferLaterEntry } from './marketPolicy.ts';
import { DerivSessionBridge, SESSION_MANAGER } from './derivService.ts';
import { DATA_COLLECTOR } from './dataCollector.ts';
import { LEARNING_ENGINE } from './selfLearningEngine.ts';
import { evaluateAll20Agents, type AgentVote } from './agentsNotouch.ts';
import { type AgentDecision, LEARNING_AGENT } from './learningAgent.ts';
import { MATRIX_LAB, type ActiveShadowTarget } from './matrixLab.ts';
import { TRADE_LEDGER } from './tradeLedger.ts';
import { LEARNING_ORCHESTRATOR } from './learningOrchestrator.ts';
import { SYSTEM_SCOPE, currentAccount, runWithAccount, stickyScope } from './accountScope.ts';
import { PATTERN_LAB } from './patternLab.ts';
import {
  DEFAULT_MAX_OPEN_POSITIONS,
  STRICT_SETTINGS_KEY,
  computeExecutableSlots,
  parseMaxOpenPositions,
} from './positionLimits.ts';
import {
  type ChronometerState,
  evaluateMatrixCell,
  getChronometerState,
  type MatrixCellEvaluation,
  RECON_TRACKER,
  type ReconSummary,
} from './windowMatrix.ts';

export type WarRoomMode = 'STANDBY' | 'SHADOW' | 'AUTONOMOUS';

export interface WarRoomSettings {
  symbol: string;
  autoSelectMarket: boolean;
  stake: number;
  mode: WarRoomMode;
  /** Strict user-saved cap on concurrent open positions. */
  maxOpenPositions: number;
  /** Mirrors maxOpenPositions for backwards-compatible snapshots. */
  maxTradesPerWindow: number;
  takeProfitRatio: number;
  rescueDistanceRatio: number;
}

export const RUN_STATE_KEY = 'war_room_run_state';

export interface PersistedRunState {
  mode: WarRoomMode;
  symbol: string;
  autoSelectMarket: boolean;
  takeProfitRatio: number;
  rescueDistanceRatio: number;
  stoppedByUser: boolean;
  updatedAt: number;
}

export interface StrictSettingsSnapshot {
  stake: number;
  maxOpenPositions: number;
  savedAt: number | null;
}

export interface MarketCandidateRank {
  symbol: string;
  tickCount: number;
  volRatio: number;
  bestBarrier: string;
  bestDuration: string;
  bestEvPct: number;
  bestFptProb: number;
  score: number;
  councilVerdict: 'EXECUTE' | 'HOLD' | 'VETO' | 'RECON';
  approvals: number;
  selected: boolean;
}

export interface DebateMessage {
  id: string;
  timestamp: number;
  windowId: number;
  elapsedSec: number;
  agentId: number;
  speaker: string;
  verdict: string;
  message: string;
}

export type SystemLogLevel = 'INFO' | 'SIGNAL' | 'SKIP' | 'EXECUTION' | 'SETTLEMENT' | 'WARN' | 'ERROR';

export interface SystemLogEntry {
  id: string;
  timestamp: number;
  windowId: number;
  elapsedSec: number;
  level: SystemLogLevel;
  category: string;
  symbol?: string;
  summary: string;
  details?: string;
}

export interface WarRoomStateSnapshot {
  running: boolean;
  autoTradeMarkets: string[];
  settings: WarRoomSettings;
  strictSettings: StrictSettingsSnapshot;
  chrono: ChronometerState;
  recon: ReconSummary;
  latestMatrix: MatrixCellEvaluation[];
  latestVotes: AgentVote[];
  marketRankings: MarketCandidateRank[];
  debateLog: DebateMessage[];
  systemLogs: SystemLogEntry[];
  tradesInCurrentWindow: number;
  openPositions: number;
  learningAgent: {
    enabled: boolean;
    authority: string;
    samples: number;
    accuracy: number;
    lastDecision: {
      verdict: string;
      pWin: number;
      confidence: number;
      rationale: string;
      symbol: string;
      at: number;
    } | null;
  };
  serverTs?: number;
}

const wiredTickBridges = new WeakSet<DerivSessionBridge>();

export function ensureBridgeTickIngestion(bridge: DerivSessionBridge): void {
  if (wiredTickBridges.has(bridge)) return;
  wiredTickBridges.add(bridge);
  bridge.subscribeListener((ev) => {
    if (ev.type === 'tick' && ev.data && typeof ev.data === 'object') {
      const tick = ev.data as Record<string, unknown>;
      const sym = String(tick.symbol || tick.underlying_symbol || '');
      const quote = Number(tick.quote ?? 0);
      const epoch = Number(tick.epoch ?? Date.now() / 1000);
      if (sym && quote > 0) {
        const { chrono, summary, closedWindow } = RECON_TRACKER.ingestTick(sym, quote, epoch);
        DATA_COLLECTOR.recordTick(chrono.windowId, sym, epoch, quote, chrono.elapsedSec);
        DATA_COLLECTOR.upsertWindowSummary(summary);
        if (closedWindow) {
          LEARNING_ENGINE.runCounterfactualReplay(closedWindow.windowId, closedWindow.symbol);
          LEARNING_ORCHESTRATOR.onWindowClosed(closedWindow.windowId, closedWindow.symbol);
        }
      }
    }
  });
}

function formatBarrierOffset(val: number, decimals: number): string {
  const sign = val >= 0 ? '+' : '-';
  return `${sign}${Math.abs(val).toFixed(decimals)}`;
}

function scoreReconQuality(recon: ReconSummary): number {
  let score = 0;
  if (recon.tickCount >= 4) score += 20;
  else score += recon.tickCount * 2;
  if (recon.volRatio > 0 && recon.volRatio <= 1.25) {
    score += (1.25 - recon.volRatio) * 35;
  } else if (recon.volRatio > 1.25) {
    score -= (recon.volRatio - 1.25) * 40;
  }
  if (recon.sweptHighExhaustion || recon.sweptLowExhaustion) score += 12;
  if (recon.hurstExponent < 0.52) score += (0.52 - recon.hurstExponent) * 18;
  return Number(score.toFixed(2));
}

export interface ScoredProfitMetrics {
  pCalibrated: number;
  expectedNetProfit: number;
  expectedEv: number;
  probEdge: number;
  profitUtility: number;
}

export function scoreSignalProfitability(params: {
  cell: MatrixCellEvaluation;
  weightedSurvivalProb: number;
  approvals: number;
  agentPWin?: number;
  armWinRate?: number;
  armTrials?: number;
  armPnl?: number;
  patternScore?: number;
  linucbScore?: number;
  entryHistScore?: number;
  marketHistScore?: number;
}): ScoredProfitMetrics {
  const {
    cell,
    weightedSurvivalProb,
    approvals,
    agentPWin,
    armWinRate,
    armTrials = 0,
    armPnl = 0,
    patternScore = 0,
    linucbScore = 0,
    entryHistScore = 0,
    marketHistScore = 0,
  } = params;

  const armWeight = armWinRate !== undefined && armTrials >= 12 ? Math.min(0.16, armTrials / 90) : 0;
  const agentWeight = agentPWin !== undefined && Number.isFinite(agentPWin) ? 0.14 : 0;
  const baseScale = 1 - armWeight - agentWeight;

  const baseBlend =
    0.42 * cell.fptSurvivalProb +
    0.34 * weightedSurvivalProb +
    0.24 * cell.posteriorSurvivalProb;

  const rawCalibrated =
    baseScale * baseBlend +
    agentWeight * (agentPWin ?? cell.blendedSurvivalProb) +
    armWeight * (armWinRate ?? cell.blendedSurvivalProb);

  const pCalibrated = Number(Math.max(0.05, Math.min(0.995, rawCalibrated)).toFixed(6));
  const expectedNetProfit = Number((pCalibrated * cell.payout - cell.askPrice).toFixed(4));
  const expectedEv = cell.askPrice > 0 ? Number((expectedNetProfit / cell.askPrice).toFixed(5)) : 0;
  const probEdge = Number((pCalibrated - cell.breakEvenWinProb).toFixed(5));

  const capitalVelocity = expectedEv * (120 / Math.max(45, cell.durationSecEquiv));
  const riskAdjEdge = probEdge * 65 + cell.kellyFraction * 400;
  const consensusBoost = Math.max(0, approvals - 14) * 1.25;
  const histBoost = entryHistScore * 12 + marketHistScore * 6;
  const microBoost = Math.max(-3, Math.min(4, patternScore * 4 + linucbScore * 2));
  const realizedArmBoost = Math.max(-4, Math.min(8, armPnl * 0.4));

  const profitUtility = Number(
    (
      expectedEv * 100 +
      capitalVelocity * 45 +
      riskAdjEdge +
      consensusBoost +
      histBoost +
      microBoost +
      realizedArmBoost
    ).toFixed(4)
  );

  return {
    pCalibrated,
    expectedNetProfit,
    expectedEv,
    probEdge,
    profitUtility,
  };
}

export interface ExistingOpenContractRef {
  symbol: string;
  barrierLevel: number | null;
  direction?: 'UPPER' | 'LOWER' | null;
  durationSec?: number | null;
}

export interface PortfolioCandidate {
  symbol: string;
  cell: MatrixCellEvaluation;
  profitUtility: number;
  expectedEv: number;
  probEdge: number;
}

export function resolveBarrierLevel(barrier: string, spot: number): number | null {
  const offset = Number(barrier);
  if (!Number.isFinite(offset)) return null;
  const level = barrier.startsWith('+') || barrier.startsWith('-') ? spot + offset : offset;
  return Number.isFinite(level) ? level : null;
}

export function isDuplicateSignalForPortfolio(
  candidate: PortfolioCandidate,
  existingOpen: ExistingOpenContractRef[],
  selectedInCycle: PortfolioCandidate[]
): boolean {
  const candLevel = resolveBarrierLevel(candidate.cell.barrier, candidate.cell.spot);
  if (candLevel === null) return false;
  const candDur = candidate.cell.durationSecEquiv;
  const levelTolerance = Math.max(
    0.005,
    Math.abs(candLevel) * 1e-6,
    candidate.cell.barrierDistance * 0.12
  );

  for (const prev of selectedInCycle) {
    if (prev.symbol !== candidate.symbol) continue;
    if (prev.cell.direction !== candidate.cell.direction) continue;
    const prevLevel = resolveBarrierLevel(prev.cell.barrier, prev.cell.spot);
    if (prevLevel !== null && Math.abs(prevLevel - candLevel) <= levelTolerance && Math.abs(prev.cell.durationSecEquiv - candDur) <= 20) {
      return true;
    }
    if (
      prev.cell.barrier === candidate.cell.barrier &&
      Math.abs(prev.cell.durationSecEquiv - candDur) <= 20
    ) {
      return true;
    }
  }

  for (const ref of existingOpen) {
    if (ref.symbol !== candidate.symbol) continue;
    if (ref.direction && ref.direction !== candidate.cell.direction) continue;
    if (ref.barrierLevel === null || !Number.isFinite(ref.barrierLevel)) continue;
    const sameBarrier = Math.abs(ref.barrierLevel - candLevel) <= levelTolerance;
    if (!sameBarrier) continue;
    if (ref.durationSec && ref.durationSec > 0) {
      if (Math.abs(ref.durationSec - candDur) <= 20) return true;
    } else {
      return true;
    }
  }

  return false;
}

export function selectOptimalProfitPortfolio<T extends PortfolioCandidate>(params: {
  executable: T[];
  slots: number;
  existingOpen: ExistingOpenContractRef[];
  allowMarket: (symbol: string) => boolean;
  shouldDeferMarginal?: (candidate: T) => boolean;
}): { selected: T[]; blockedDuplicates: number; deferred: T[]; disallowed: T[] } {
  const { executable, slots, existingOpen, allowMarket, shouldDeferMarginal } = params;
  const selected: T[] = [];
  const deferred: T[] = [];
  const disallowed: T[] = [];
  if (slots <= 0 || executable.length === 0) {
    return { selected, blockedDuplicates: 0, deferred, disallowed };
  }

  let pool: T[] = [];
  for (const c of executable) {
    if (c.expectedEv <= 0 || c.probEdge <= 0) continue;
    if (!allowMarket(c.symbol)) {
      disallowed.push(c);
      continue;
    }
    if (shouldDeferMarginal && shouldDeferMarginal(c)) {
      deferred.push(c);
      continue;
    }
    pool.push(c);
  }

  let blockedDuplicates = 0;
  const seenBlocked = new Set<T>();

  while (selected.length < slots && pool.length > 0) {
    let bestIdx = -1;
    let bestAdjustedUtility = -Infinity;
    const nextPool: T[] = [];

    for (let i = 0; i < pool.length; i++) {
      const c = pool[i];
      if (isDuplicateSignalForPortfolio(c, existingOpen, selected)) {
        if (!seenBlocked.has(c)) {
          seenBlocked.add(c);
          blockedDuplicates += 1;
        }
        continue;
      }
      nextPool.push(c);
    }

    if (nextPool.length === 0) break;

    for (let i = 0; i < nextPool.length; i++) {
      const c = nextPool[i];
      let sameDirCount = 0;
      let oppDirCount = 0;

      for (const ref of existingOpen) {
        if (ref.symbol !== c.symbol) continue;
        if (!ref.direction || ref.direction === c.cell.direction) sameDirCount += 1;
        else oppDirCount += 1;
      }
      for (const s of selected) {
        if (s.symbol !== c.symbol) continue;
        if (s.cell.direction === c.cell.direction) sameDirCount += 1;
        else oppDirCount += 1;
      }

      let multiplier = 1.0;
      if (sameDirCount > 0) {
        multiplier = Math.pow(0.76, sameDirCount);
      } else if (oppDirCount > 0) {
        multiplier = 1.08;
      }

      const adjusted = Math.max(0.0001, c.profitUtility) * multiplier;
      if (adjusted > bestAdjustedUtility) {
        bestAdjustedUtility = adjusted;
        bestIdx = i;
      }
    }

    if (bestIdx === -1) break;
    const chosen = nextPool.splice(bestIdx, 1)[0];
    selected.push(chosen);
    pool = nextPool;
  }

  return { selected, blockedDuplicates, deferred, disallowed };
}

export class WarRoomController {
  private readonly bridge: DerivSessionBridge | null;
  private settings: WarRoomSettings = {
    symbol: 'R_100',
    autoSelectMarket: true,
    stake: 10,
    mode: 'STANDBY',
    maxOpenPositions: DEFAULT_MAX_OPEN_POSITIONS,
    maxTradesPerWindow: DEFAULT_MAX_OPEN_POSITIONS,
    takeProfitRatio: 0.14,
    rescueDistanceRatio: 0.2,
  };
  private strictSettingsSavedAt: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private loopActive = false;
  private fastTriggerTimer: NodeJS.Timeout | null = null;
  private lastCycleCompletedAt = 0;
  private cycleBusy = false;
  private latestMatrix: MatrixCellEvaluation[] = [];
  private latestVotes: AgentVote[] = [];
  private marketRankings: MarketCandidateRank[] = [];
  private debateLog: DebateMessage[] = [];
  private systemLogs: SystemLogEntry[] = [];
  private logCooldowns = new Map<string, number>();
  private tradesInWindow = new Map<number, number>();
  private initialDistances = new Map<number, number>();
  private sellingInFlight = new Set<number>();
  private lastReconBeatWindow = -1;
  private scanCursor = 0;
  private lastRankBySymbol = new Map<string, MarketCandidateRank>();
  private cachedBarriers = new Map<string, { barriers: string[]; minSec: number; fetchedAt: number }>();
  private barrierInFlight = new Map<string, Promise<{ barriers: string[]; minSec: number }>>();
  private cachedRankings: { data: ReturnType<typeof getMarketRankings>; fetchedAt: number; scope: string } | null = null;
  private lastStreamedKey = '';
  private lastStreamSyncAt = 0;
  private subscribers = new Set<(state: WarRoomStateSnapshot) => void>();

  private lastLoadedScope: string | null = null;
  private onRunStarted?: () => void;
  private onStateChanged?: () => void;

  constructor(bridge: DerivSessionBridge | null, onRunStarted?: () => void, onStateChanged?: () => void) {
    this.bridge = bridge;
    this.onRunStarted = onRunStarted;
    this.onStateChanged = onStateChanged;
    if (this.bridge) {
      ensureBridgeTickIngestion(this.bridge);
      this.bridge.subscribeListener((ev) => {
        if (ev.type === 'tick') {
          if (this.settings.mode === 'AUTONOMOUS' && !this.cycleBusy && !this.fastTriggerTimer) {
            const chronoNow = getChronometerState();
            if (chronoNow.executionGateOpen && Date.now() - this.lastCycleCompletedAt >= 350) {
              const openNow = this.bridge?.getSnapshot().openContracts.length ?? 0;
              const slotsNow = computeExecutableSlots(this.settings.maxOpenPositions, openNow);
              if (slotsNow > 0) {
                this.fastTriggerTimer = setTimeout(() => {
                  this.fastTriggerTimer = null;
                  if (this.settings.mode === 'AUTONOMOUS' && !this.cycleBusy) {
                    void this.runSingleCycle(false);
                  }
                }, 10);
                this.fastTriggerTimer.unref();
              }
            }
          }
        } else if (ev.type === 'proposal_open_contract' && ev.data && typeof ev.data === 'object') {
          const poc = ev.data as Record<string, unknown>;
          const isSold = Number(poc.is_sold ?? 0) === 1 || (poc.status !== undefined && poc.status !== 'open');
          if (isSold) {
            void this.handleContractSettlement(poc);
            this.emitState();
            return;
          }
          void this.handleOpenContractTick(poc);
        } else if (
          ev.type === 'connection' &&
          ev.data &&
          typeof ev.data === 'object' &&
          (ev.data as { connected?: boolean }).connected === true
        ) {
          this.reloadStrictSettingsIfScopeChanged();
          this.lastStreamedKey = '';
          if (this.settings.mode !== 'STANDBY') {
            void this.ensureMarketStreams().catch(() => undefined);
            this.prewarmAllSelectedBarriers();
          }
          this.onStateChanged?.();
          this.emitState();
        } else if (ev.type === 'connection') {
          this.onStateChanged?.();
        } else if (ev.type === 'snapshot') {
          this.reloadStrictSettingsIfScopeChanged();
          this.emitState();
        }
      });
    }
    this.reloadStrictSettings();
  }

  public isBridgeConnected(): boolean {
    return Boolean(this.bridge && this.bridge.getSnapshot().connected && this.bridge.getActiveLoginid());
  }

  private reloadStrictSettingsIfScopeChanged(): void {
    const scope = this.scopeAccount();
    if (scope !== this.lastLoadedScope) {
      this.reloadStrictSettings();
    }
  }

  /** Restores the last saved strict inputs (stake + max open positions) from the database. */
  private loadPersistedStrictSettings(): void {
    const saved = DATA_COLLECTOR.loadSystemSetting<{ stake?: unknown; maxOpenPositions?: unknown; savedAt?: unknown }>(
      STRICT_SETTINGS_KEY
    );
    if (!saved) return;
    const savedStake = Number(saved.stake);
    if (Number.isFinite(savedStake) && savedStake >= 0.35 && savedStake <= 50000) {
      this.settings.stake = Number(savedStake.toFixed(2));
    }
    const savedMax = parseMaxOpenPositions(saved.maxOpenPositions);
    if (savedMax !== null) {
      this.settings.maxOpenPositions = savedMax;
      this.settings.maxTradesPerWindow = savedMax;
    }
    this.strictSettingsSavedAt = Number(saved.savedAt) > 0 ? Number(saved.savedAt) : null;
  }

  private persistStrictSettings(): void {
    const savedAt = Date.now();
    this.strictSettingsSavedAt = savedAt;
    DATA_COLLECTOR.saveSystemSetting(STRICT_SETTINGS_KEY, {
      stake: this.settings.stake,
      maxOpenPositions: this.settings.maxOpenPositions,
      savedAt,
    });
  }

  private persistRunState(stoppedByUser: boolean): void {
    const payload: PersistedRunState = {
      mode: this.settings.mode,
      symbol: this.settings.symbol,
      autoSelectMarket: this.settings.autoSelectMarket,
      takeProfitRatio: this.settings.takeProfitRatio,
      rescueDistanceRatio: this.settings.rescueDistanceRatio,
      stoppedByUser,
      updatedAt: Date.now(),
    };
    DATA_COLLECTOR.saveSystemSetting(RUN_STATE_KEY, payload);
  }

  /** Restores previously active War Room mode on boot/reconnect unless explicitly stopped by user. */
  public restorePersistedRunState(): boolean {
    return runWithAccount(this.scopeAccount(), () => {
      const saved = DATA_COLLECTOR.loadSystemSetting<Partial<PersistedRunState>>(RUN_STATE_KEY);
      if (!saved || saved.stoppedByUser === true || !saved.mode || saved.mode === 'STANDBY') {
        return false;
      }
      if (typeof saved.symbol === 'string' && /^[A-Za-z0-9_.-]{2,32}$/.test(saved.symbol.trim())) {
        this.settings.symbol = saved.symbol.trim();
      }
      if (typeof saved.autoSelectMarket === 'boolean') {
        this.settings.autoSelectMarket = saved.autoSelectMarket;
      }
      if (typeof saved.takeProfitRatio === 'number' && saved.takeProfitRatio >= 0.03 && saved.takeProfitRatio <= 0.95) {
        this.settings.takeProfitRatio = saved.takeProfitRatio;
      }
      if (typeof saved.rescueDistanceRatio === 'number' && saved.rescueDistanceRatio >= 0.05 && saved.rescueDistanceRatio <= 0.6) {
        this.settings.rescueDistanceRatio = saved.rescueDistanceRatio;
      }

      const targetMode: WarRoomMode = this.bridge
        ? saved.mode === 'AUTONOMOUS'
          ? 'AUTONOMOUS'
          : 'SHADOW'
        : 'SHADOW';
      this.settings.mode = targetMode;
      if (saved.mode === 'AUTONOMOUS' && !this.bridge) {
        this.pushLog(
          'WARN',
          'RESTORE',
          'Server restarted without an active Deriv session; restored in SHADOW mode instead of AUTONOMOUS.',
          {
            details: 'Connect your Deriv account in Deriv Bridge and start Auto-Trading to resume live order placement.',
            throttleKey: 'restore-downgrade',
            throttleMs: 30_000,
          }
        );
      } else {
        this.pushLog(
          'INFO',
          'RESTORE',
          `Restored War Room in ${targetMode} mode (${this.settings.symbol}, stake ${this.settings.stake.toFixed(2)}, max ${this.settings.maxOpenPositions} pos).`,
          { throttleKey: `restore:${targetMode}`, throttleMs: 10_000 }
        );
      }
      this.lastStreamedKey = '';
      if (this.bridge) {
        void this.ensureMarketStreams().catch(() => undefined);
        this.prewarmAllSelectedBarriers();
      }
      this.onRunStarted?.();
      this.startLoop();
      this.onStateChanged?.();
      this.emitState();
      return true;
    });
  }

  /** Re-reads saved strict settings (used after cloud DB hydration on server boot or account switch). */
  public reloadStrictSettings(): void {
    const scope = this.scopeAccount();
    this.lastLoadedScope = scope;
    runWithAccount(scope, () => this.loadPersistedStrictSettings());
  }

  /** The Deriv account this controller trades for (falls back to ALS / sticky scope). */
  private scopeAccount(): string {
    const bridgeAcct = this.bridge?.getActiveLoginid();
    if (bridgeAcct) return bridgeAcct;
    const ctx = currentAccount();
    if (ctx !== SYSTEM_SCOPE) return ctx;
    return stickyScope();
  }

  private getStrictSettingsSnapshot(): StrictSettingsSnapshot {
    return {
      stake: this.settings.stake,
      maxOpenPositions: this.settings.maxOpenPositions,
      savedAt: this.strictSettingsSavedAt,
    };
  }

  public subscribe(fn: (state: WarRoomStateSnapshot) => void): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  private emitState(): void {
    const snap = this.getSnapshot();
    for (const fn of this.subscribers) {
      try {
        fn(snap);
      } catch {
        // Ignore downstream listener error
      }
    }
  }

  private getLearningAgentSnapshot(): WarRoomStateSnapshot['learningAgent'] {
    const diag = LEARNING_AGENT.getDiagnostics();
    const last = diag.lastDecision;
    return {
      enabled: diag.config.enabled,
      authority: diag.config.authority,
      samples: diag.samples,
      accuracy: diag.accuracy,
      lastDecision: last
        ? {
            verdict: last.verdict,
            pWin: last.pWin,
            confidence: last.confidence,
            rationale: last.rationale,
            symbol: last.symbol,
            at: last.at,
          }
        : null,
    };
  }

  public getSnapshot(): WarRoomStateSnapshot {
    return runWithAccount(this.scopeAccount(), () => this.snapshotScoped());
  }

  private snapshotScoped(): WarRoomStateSnapshot {
    if (this.settings.mode !== 'STANDBY' && !this.timer) {
      this.startLoop();
    }
    const chrono = getChronometerState();
    const activeUniverse = this.getActiveMarketUniverse();
    const reconSymbol = activeUniverse.includes(this.settings.symbol)
      ? this.settings.symbol
      : activeUniverse[0] ?? '';
    const recon = RECON_TRACKER.summarize(reconSymbol, chrono.windowId);
    const openPositions = this.bridge ? this.bridge.getSnapshot().openContracts.length : 0;
    return {
      running: this.settings.mode !== 'STANDBY',
      autoTradeMarkets: [...getMarketPolicy().autoTradeMarkets],
      settings: {
        ...this.settings,
        maxTradesPerWindow: this.settings.maxOpenPositions,
      },
      strictSettings: this.getStrictSettingsSnapshot(),
      chrono,
      recon,
      latestMatrix: this.latestMatrix,
      latestVotes: this.latestVotes,
      marketRankings: this.marketRankings,
      debateLog: this.debateLog.slice(0, 60),
      systemLogs: this.systemLogs.slice(0, 150),
      tradesInCurrentWindow: this.tradesInWindow.get(chrono.windowId) || 0,
      openPositions,
      learningAgent: this.getLearningAgentSnapshot(),
      serverTs: Date.now(),
    };
  }

  private getActiveMarketUniverse(): string[] {
    return getSelectedMarketUniverse(
      this.settings.symbol,
      this.settings.mode === 'AUTONOMOUS' || this.settings.autoSelectMarket
    );
  }

  private async ensureMarketStreams(): Promise<string[]> {
    const selectedMarkets = this.getActiveMarketUniverse();
    if (this.bridge) {
      // Keep every War Room selected market streaming while running so background
      // shadow matrix learning always has live ticks across chosen markets.
      const streamMarkets =
        this.settings.mode !== 'STANDBY'
          ? Array.from(new Set([...selectedMarkets, ...getMarketPolicy().autoTradeMarkets]))
          : selectedMarkets;
      const key = streamMarkets.join(',');
      if (key === this.lastStreamedKey && Date.now() - this.lastStreamSyncAt < 45_000) {
        return selectedMarkets;
      }
      this.lastStreamedKey = key;
      this.lastStreamSyncAt = Date.now();
      // Also forgets old streams when the saved selection changes or becomes empty.
      await this.bridge.subscribeMultipleTicks(streamMarkets, 70).catch(() => {
        this.lastStreamedKey = '';
      });
    }
    return selectedMarkets;
  }

  /** Apply a newly saved allowlist immediately instead of waiting for the next scan. */
  public reloadMarketPolicy(): void {
    const selectedMarkets = getMarketPolicy().autoTradeMarkets;
    if (!selectedMarkets.includes(this.settings.symbol)) {
      this.settings.symbol = selectedMarkets[0] ?? '';
    }
    this.marketRankings = [];
    this.latestMatrix = [];
    this.latestVotes = [];
    this.lastStreamedKey = '';
    this.cachedRankings = null;
    this.pushLog(
      'INFO',
      'POLICY',
      `Market allowlist updated (${selectedMarkets.length} market${selectedMarkets.length === 1 ? '' : 's'}: ${selectedMarkets.join(', ') || 'none'}).`
    );
    if (this.settings.mode !== 'STANDBY') {
      void this.ensureMarketStreams().catch(() => undefined);
      this.prewarmAllSelectedBarriers();
    }
    this.onStateChanged?.();
    this.emitState();
  }

  public updateSettings(next: Partial<WarRoomSettings>): WarRoomStateSnapshot {
    return runWithAccount(this.scopeAccount(), () => this.updateSettingsScoped(next));
  }

  private updateSettingsScoped(next: Partial<WarRoomSettings>): WarRoomStateSnapshot {
    const prevSymbol = this.settings.symbol;
    const prevAuto = this.settings.autoSelectMarket;
    const prevMode = this.settings.mode;
    let strictInputsTouched = false;

    if (typeof next.symbol === 'string' && /^[A-Za-z0-9_.-]{2,32}$/.test(next.symbol.trim())) {
      this.settings.symbol = next.symbol.trim();
    }
    if (typeof next.autoSelectMarket === 'boolean') {
      this.settings.autoSelectMarket = next.autoSelectMarket;
    }
    if (typeof next.stake === 'number' && !Number.isNaN(next.stake) && next.stake >= 0.35 && next.stake <= 50000) {
      const normalizedStake = Number(next.stake.toFixed(2));
      this.settings.stake = normalizedStake;
      strictInputsTouched = true;
    }
    if (next.maxOpenPositions !== undefined) {
      const parsedMax = parseMaxOpenPositions(next.maxOpenPositions);
      if (parsedMax === null) {
        throw new Error(`Max open positions must be a whole number between 1 and 20 (received: ${String(next.maxOpenPositions)}).`);
      }
      this.settings.maxOpenPositions = parsedMax;
      this.settings.maxTradesPerWindow = parsedMax;
      strictInputsTouched = true;
    }
    if (next.mode === 'STANDBY' || next.mode === 'SHADOW' || next.mode === 'AUTONOMOUS') {
      this.settings.mode = next.mode;
    }
    if (strictInputsTouched || (this.settings.mode !== 'STANDBY' && this.strictSettingsSavedAt === null)) {
      this.persistStrictSettings();
    }
    if (typeof next.takeProfitRatio === 'number' && next.takeProfitRatio >= 0.03 && next.takeProfitRatio <= 0.95) {
      this.settings.takeProfitRatio = next.takeProfitRatio;
    }
    if (typeof next.rescueDistanceRatio === 'number' && next.rescueDistanceRatio >= 0.05 && next.rescueDistanceRatio <= 0.6) {
      this.settings.rescueDistanceRatio = next.rescueDistanceRatio;
    }

    if (this.settings.mode === 'STANDBY') {
      this.stopLoop();
      if (next.mode === 'STANDBY') {
        this.persistRunState(true);
      }
      if (prevMode !== 'STANDBY') {
        const chrono = getChronometerState();
        this.pushDebate(
          chrono.windowId,
          chrono.elapsedSec,
          1,
          'System Controller',
          'STOPPED',
          'Auto-Trading stopped by user. Any open positions remain monitored on Deriv.'
        );
        this.pushLog('INFO', 'MODE', 'War Room switched to STANDBY (stopped by user).', {
          windowId: chrono.windowId,
          elapsedSec: chrono.elapsedSec,
        });
      }
    } else {
      this.persistRunState(false);
      const snap = this.bridge?.getSnapshot();
      const acc = snap?.activeAccount;
      const accountLabel = acc
        ? `${acc.isVirtual ? 'Demo' : 'Real'} (${acc.loginid})`
        : 'Preview';
      const marketLabel = this.settings.mode === 'AUTONOMOUS'
        ? 'Saved market allowlist'
        : this.settings.autoSelectMarket
        ? 'Auto-Select Best Market'
        : `Manual (${this.settings.symbol})`;

      if (prevMode !== this.settings.mode) {
        const chrono = getChronometerState();
        const startSummary = `${this.settings.mode === 'AUTONOMOUS' ? 'Live Auto-Trading' : 'Shadow Research'} started on ${accountLabel} · ${marketLabel} · Fixed stake $${this.settings.stake.toFixed(2)} · Max ${this.settings.maxOpenPositions} pos.`;
        this.pushDebate(
          chrono.windowId,
          chrono.elapsedSec,
          1,
          'System Controller',
          'STARTED',
          startSummary
        );
        this.pushLog('INFO', 'MODE', startSummary, {
          windowId: chrono.windowId,
          elapsedSec: chrono.elapsedSec,
        });
      } else if (strictInputsTouched) {
        this.pushLog(
          'INFO',
          'CONFIG',
          `Updated strict limits: Stake ${this.settings.stake.toFixed(2)} · Max ${this.settings.maxOpenPositions} open positions.`
        );
      }
      if (
        this.bridge &&
        (prevMode === 'STANDBY' || prevSymbol !== this.settings.symbol || prevAuto !== this.settings.autoSelectMarket)
      ) {
        this.lastStreamedKey = '';
        ensureBridgeTickIngestion(this.bridge);
        void this.ensureMarketStreams().catch(() => undefined);
      }
      this.prewarmAllSelectedBarriers();
      this.onRunStarted?.();
      this.startLoop();
      if (prevMode === 'STANDBY') {
        const acct = this.scopeAccount();
        const kickoff = setTimeout(() => {
          runWithAccount(acct, () => MATRIX_LAB.runShadowCycle());
        }, 50);
        kickoff.unref();
      }
    }
    this.onStateChanged?.();
    this.emitState();
    return this.getSnapshot();
  }

  public getSystemLogs(limit = 150): SystemLogEntry[] {
    return this.systemLogs.slice(0, Math.max(1, Math.min(250, limit)));
  }

  public clearSystemLogs(): void {
    this.systemLogs = [];
    this.logCooldowns.clear();
    this.emitState();
  }

  private pushLog(
    level: SystemLogLevel,
    category: string,
    summary: string,
    opts?: {
      symbol?: string;
      details?: string;
      windowId?: number;
      elapsedSec?: number;
      throttleKey?: string;
      throttleMs?: number;
    }
  ): void {
    const now = Date.now();
    if (opts?.throttleKey) {
      const prev = this.logCooldowns.get(opts.throttleKey) ?? 0;
      const ttl = opts.throttleMs ?? 10_000;
      if (now - prev < ttl) return;
      this.logCooldowns.set(opts.throttleKey, now);
      if (this.logCooldowns.size > 300) {
        const cutoff = now - 120_000;
        for (const [k, t] of this.logCooldowns.entries()) {
          if (t < cutoff) this.logCooldowns.delete(k);
        }
      }
    }
    const chrono = opts?.windowId !== undefined && opts?.elapsedSec !== undefined
      ? { windowId: opts.windowId, elapsedSec: opts.elapsedSec }
      : getChronometerState();
    this.systemLogs.unshift({
      id: `${now}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: now,
      windowId: chrono.windowId,
      elapsedSec: Number(chrono.elapsedSec.toFixed(1)),
      level,
      category,
      symbol: opts?.symbol,
      summary,
      details: opts?.details,
    });
    if (this.systemLogs.length > 250) {
      this.systemLogs = this.systemLogs.slice(0, 250);
    }
  }

  private pushDebate(
    windowId: number,
    elapsedSec: number,
    agentId: number,
    speaker: string,
    verdict: string,
    message: string
  ): void {
    this.debateLog.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: Date.now(),
      windowId,
      elapsedSec,
      agentId,
      speaker,
      verdict,
      message,
    });
    this.debateLog = this.debateLog.slice(0, 80);
  }

  private scheduleNextLoop(): void {
    if (!this.loopActive) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const chrono = getChronometerState();
    const fastCadence = this.settings.mode === 'AUTONOMOUS' && chrono.executionGateOpen;
    const delayMs = fastCadence ? 1500 : 3000;
    this.timer = setTimeout(() => {
      if (!this.loopActive) return;
      void this.runSingleCycle(false).finally(() => {
        this.scheduleNextLoop();
      });
    }, delayMs);
    this.timer.unref();
  }

  public startLoop(): void {
    if (this.loopActive) return;
    this.loopActive = true;
    void this.runSingleCycle(false).finally(() => {
      this.scheduleNextLoop();
    });
  }

  public stopLoop(): void {
    this.loopActive = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.fastTriggerTimer) {
      clearTimeout(this.fastTriggerTimer);
      this.fastTriggerTimer = null;
    }
  }

  private prewarmAllSelectedBarriers(): void {
    if (!this.bridge || !this.isBridgeConnected()) return;
    const markets = getMarketPolicy().autoTradeMarkets;
    for (const sym of markets) {
      const cached = this.cachedBarriers.get(sym);
      if (!cached || Date.now() - cached.fetchedAt >= 5 * 60 * 1000) {
        void this.refreshAdaptiveBarriers(sym);
      }
    }
  }

  private refreshAdaptiveBarriers(symbol: string): Promise<{ barriers: string[]; minSec: number }> {
    const existing = this.barrierInFlight.get(symbol);
    if (existing) return existing;

    const promise = (async () => {
      let barriers = ['+0.60', '-0.60', '+0.90', '-0.90', '+1.25', '-1.25'];
      let minSec = 120;
      if (this.bridge) {
        try {
          const cfRes = await this.bridge.request({ contracts_for: symbol }, 4000);
          const cf = (cfRes.contracts_for as Record<string, unknown>) || {};
          const avail = Array.isArray(cf.available) ? (cf.available as Record<string, unknown>[]) : [];
          const intradayNotouch = avail.find(
            (c) => c.contract_type === 'NOTOUCH' && String(c.expiry_type || '') === 'intraday'
          );
          if (intradayNotouch && typeof intradayNotouch.barrier === 'string') {
            const rawStr = intradayNotouch.barrier.trim();
            const num = Math.abs(Number(rawStr));
            if (!Number.isNaN(num) && num > 0) {
              const decMatch = rawStr.split('.')[1];
              const decimals = decMatch ? Math.min(4, decMatch.length) : 2;
              const b1 = num;
              const b2 = Number((num * 1.4).toFixed(decimals));
              const b3 = Number((num * 1.9).toFixed(decimals));
              barriers = [
                formatBarrierOffset(b1, decimals),
                formatBarrierOffset(-b1, decimals),
                formatBarrierOffset(b2, decimals),
                formatBarrierOffset(-b2, decimals),
                formatBarrierOffset(b3, decimals),
                formatBarrierOffset(-b3, decimals),
              ];
            }
            const minDur = String(intradayNotouch.min_contract_duration || '2m');
            if (minDur.endsWith('m')) minSec = Math.max(60, Number(minDur.slice(0, -1)) * 60);
            else if (minDur.endsWith('s')) minSec = Math.max(15, Number(minDur.slice(0, -1)));
          }
        } catch {
          // Use fallback barriers
        }
      }
      this.cachedBarriers.set(symbol, { barriers, minSec, fetchedAt: Date.now() });
      return { barriers, minSec };
    })().finally(() => {
      this.barrierInFlight.delete(symbol);
    });

    this.barrierInFlight.set(symbol, promise);
    return promise;
  }

  private async resolveAdaptiveBarriers(symbol: string): Promise<{ barriers: string[]; minSec: number }> {
    const cached = this.cachedBarriers.get(symbol);
    if (cached) {
      if (Date.now() - cached.fetchedAt >= 5 * 60 * 1000) {
        void this.refreshAdaptiveBarriers(symbol);
      }
      return { barriers: cached.barriers, minSec: cached.minSec };
    }
    const fallback = { barriers: ['+0.60', '-0.60', '+0.90', '-0.90', '+1.25', '-1.25'], minSec: 120 };
    if (!this.bridge) return fallback;
    // Cap first-time contracts_for wait to 700ms so execution is never stalled
    return await Promise.race([
      this.refreshAdaptiveBarriers(symbol),
      new Promise<{ barriers: string[]; minSec: number }>((resolve) => setTimeout(() => resolve(fallback), 700)),
    ]);
  }

  /** Persist a settlement (live or manual) exactly once, then trigger learning. */
  private async handleContractSettlement(poc: Record<string, unknown>): Promise<void> {
    const cid = String(poc.contract_id ?? '');
    if (!cid || cid === 'NaN' || cid === '0') return;
    const buy = Number(poc.buy_price ?? 0);
    const sell = Number(poc.sell_price ?? poc.bid_price ?? 0);
    const rawProfit = Number(poc.profit);
    const profit = Number.isFinite(rawProfit) ? rawProfit : Number((sell - buy).toFixed(2));
    if (!Number.isFinite(profit)) return;

    const account = this.bridge?.getActiveLoginid() ?? null;
    let existing = TRADE_LEDGER.findByContract('live', cid, account);
    if (!existing) {
      const symbol = String(poc.underlying_symbol || poc.underlying || 'UNKNOWN');
      TRADE_LEDGER.recordDecision({
        mode: 'live',
        account,
        contractId: cid,
        symbol,
        direction: null,
        barrier: poc.barrier !== undefined ? String(poc.barrier) : null,
        stake: buy > 0 ? buy : Math.max(0.35, sell - profit),
        ask: buy > 0 ? buy : null,
        payout: Number(poc.payout ?? 0) || null,
        councilVerdict: 'DERIV_MANUAL_OR_EXTERNAL',
        context: {
          extra: { source: 'deriv-poc-settlement', longcode: poc.longcode ?? null },
        },
      });
      existing = TRADE_LEDGER.findByContract('live', cid, account);
    }
    if (!existing || existing.status === 'closed') return;
    const closed = TRADE_LEDGER.close({
      mode: 'live',
      contractId: cid,
      account,
      symbol: String(poc.underlying_symbol || poc.underlying || existing.symbol || null),
      buyPrice: buy > 0 ? buy : null,
      sellPrice: sell,
      profit,
      source: 'deriv-poc',
    });
    if (closed) {
      LEARNING_ORCHESTRATOR.onTradeClosed(closed);
      const chrono = getChronometerState();
      const settledMsg = `Contract #${cid} on ${String(closed.symbol)} settled ${profit >= 0 ? '+' : ''}${profit.toFixed(2)}. Trade stored in the learning ledger.`;
      this.pushDebate(
        chrono.windowId,
        chrono.elapsedSec,
        17,
        'Agent 17 · Settlement Ledger',
        profit >= 0 ? 'WON' : 'LOST',
        settledMsg
      );
      this.pushLog('SETTLEMENT', profit >= 0 ? 'WON' : 'LOST', settledMsg, {
        symbol: String(closed.symbol || ''),
        windowId: chrono.windowId,
        elapsedSec: chrono.elapsedSec,
      });
    }
  }

  /**
   * Safety net for settlements missed by the POC stream (profit_table sync).
   * Contracts the ledger has never seen (manual trades placed on Deriv) are
   * imported for this account so they are saved and learned from as well.
   */
  private reconcileClosedContracts(): void {
    if (!this.bridge) return;
    const account = this.bridge.getActiveLoginid();
    const snap = this.bridge.getSnapshot();
    for (const c of snap.closedContracts) {
      const cid = String(c.contract_id ?? '');
      if (!cid) continue;
      const buy = Number(c.buy_price ?? 0);
      const sell = Number(c.sell_price ?? 0);
      const rawProfit = Number(c.profit);
      const profit = Number.isFinite(rawProfit) ? rawProfit : Number((sell - buy).toFixed(2));
      const closed = TRADE_LEDGER.close({
        mode: 'live',
        contractId: cid,
        account,
        symbol: typeof c.underlying_symbol === 'string' ? c.underlying_symbol : null,
        buyPrice: buy > 0 ? buy : null,
        sellPrice: sell,
        profit,
        source: 'profit-table',
      });
      if (closed) LEARNING_ORCHESTRATOR.onTradeClosed(closed);
    }
  }

  private async handleOpenContractTick(poc: Record<string, unknown>): Promise<void> {
    if (!this.bridge || this.settings.mode === 'STANDBY') return;
    if (Number(poc.is_sold ?? 0) === 1 || poc.status !== 'open') return;
    const cid = Number(poc.contract_id ?? 0);
    if (!cid || this.sellingInFlight.has(cid) || Number(poc.is_valid_to_sell ?? 0) !== 1) return;

    const buyPrice = Number(poc.buy_price ?? 0);
    const bidPrice = Number(poc.bid_price ?? 0);
    const payout = Number(poc.payout ?? 0);
    const profit = Number(poc.profit ?? 0);
    const spot = Number(poc.current_spot ?? 0);
    const barrierVal = poc.barrier ? Number(poc.barrier) : 0;

    let curDist = 1;
    let initDist = 1;
    if (barrierVal > 0 && spot > 0 && !Number.isNaN(barrierVal)) {
      curDist = Math.abs(barrierVal - spot);
      if (!this.initialDistances.has(cid)) {
        this.initialDistances.set(cid, curDist);
      }
      initDist = this.initialDistances.get(cid) || curDist;
    }

    const profitRatio = buyPrice > 0 ? profit / buyPrice : 0;
    const payoutCapture = payout > 0 ? bidPrice / payout : 0;
    const proximityRatio = initDist > 0 ? curDist / initDist : 1;

    let reason: string | null = null;
    if (profitRatio >= this.settings.takeProfitRatio || payoutCapture >= 0.93) {
      reason = `BEST WAY OUT TAKE-PROFIT: Contract #${cid} profit ${(profitRatio * 100).toFixed(1)}% (bid ${bidPrice.toFixed(2)} / payout ${payout.toFixed(2)}).`;
    } else if (proximityRatio <= this.settings.rescueDistanceRatio && profit > -0.75 * buyPrice) {
      reason = `BEST WAY OUT BARRIER RESCUE: Contract #${cid} spot within ${(proximityRatio * 100).toFixed(1)}% of initial shield.`;
    }

    if (!reason) return;
    this.sellingInFlight.add(cid);
    try {
      const sold = await this.bridge.sellContractEarly(cid, 0);
      const chrono = getChronometerState();
      const sellMsg = `${reason} Sold @ ${String(sold.sold_for ?? bidPrice.toFixed(2))}.`;
      this.pushDebate(
        chrono.windowId,
        chrono.elapsedSec,
        16,
        'Agent 16 · Live Contract Guardian',
        'RESCUE_SELL',
        sellMsg
      );
      this.pushLog('EXECUTION', 'RESCUE_SELL', sellMsg, {
        symbol: String(poc.underlying_symbol || poc.underlying || ''),
        windowId: chrono.windowId,
        elapsedSec: chrono.elapsedSec,
      });
      this.emitState();
    } catch (sellErr) {
      this.pushLog(
        'WARN',
        'GUARD_SELL',
        `Early sell skipped/failed for #${cid}: ${sellErr instanceof Error ? sellErr.message : 'Contract already settled'}`,
        {
          symbol: String(poc.underlying_symbol || poc.underlying || ''),
          throttleKey: `guard-err:${cid}`,
          throttleMs: 5000,
        }
      );
    } finally {
      this.sellingInFlight.delete(cid);
    }
  }

  private getOpenContractRefs(): ExistingOpenContractRef[] {
    if (!this.bridge) return [];
    return this.bridge.getSnapshot().openContracts.map((c) => {
      const symbol = String(c.underlying_symbol || c.underlying || c.symbol || '');
      const rawBarrier = c.barrier;
      const barrierLevel =
        rawBarrier !== undefined && rawBarrier !== null && rawBarrier !== '' && Number.isFinite(Number(rawBarrier))
          ? Number(rawBarrier)
          : null;
      const spot = Number(c.entry_spot ?? c.current_spot ?? 0);
      let direction: 'UPPER' | 'LOWER' | null = null;
      if (barrierLevel !== null && spot > 0) {
        direction = barrierLevel >= spot ? 'UPPER' : 'LOWER';
      } else if (typeof c.longcode === 'string') {
        const lc = c.longcode.toLowerCase();
        if (lc.includes('higher') || lc.includes('above')) direction = 'UPPER';
        else if (lc.includes('lower') || lc.includes('below')) direction = 'LOWER';
      }
      const startSec = Number(c.date_start ?? c.purchase_time ?? 0);
      const endSec = Number(c.date_expiry ?? c.expiry_time ?? 0);
      const durationSec = startSec > 0 && endSec > startSec ? Math.round(endSec - startSec) : null;
      return { symbol, barrierLevel, direction, durationSec };
    });
  }

  public getShadowTarget(): ActiveShadowTarget {
    return runWithAccount(this.scopeAccount(), () => {
      const saved = DATA_COLLECTOR.loadSystemSetting<{ stake?: unknown; savedAt?: unknown }>(STRICT_SETTINGS_KEY);
      const savedAt = Number(saved?.savedAt ?? 0);
      const savedStake = Number(saved?.stake);
      if (
        Number.isFinite(savedStake) &&
        savedStake >= 0.35 &&
        savedStake <= 50000 &&
        savedAt > (this.strictSettingsSavedAt ?? 0)
      ) {
        this.settings.stake = Number(savedStake.toFixed(2));
        this.strictSettingsSavedAt = savedAt;
      }
      return {
        account: this.scopeAccount(),
        stake: this.settings.stake,
        savedAt: this.strictSettingsSavedAt,
        maxOpenPositions: this.settings.maxOpenPositions,
        selectedMarkets: [...getMarketPolicy().autoTradeMarkets],
        running: this.settings.mode !== 'STANDBY',
      };
    });
  }

  public stopFromManager(): void {
    if (this.settings.mode !== 'STANDBY') {
      this.settings.mode = 'STANDBY';
      this.stopLoop();
      this.emitState();
    }
  }

  public broadcastState(): void {
    this.emitState();
  }

  public isScopeMatch(account: string): boolean {
    return (this.scopeAccount() ?? '__system__') === account;
  }

  public async runSingleCycle(forcePreview = false): Promise<WarRoomStateSnapshot> {
    // The whole cycle (quotes → council → execution → ledger) runs in the
    // connected account's scope so every row it writes belongs to that account.
    return runWithAccount(this.scopeAccount(), () => this.runSingleCycleScoped(forcePreview));
  }

  private async runSingleCycleScoped(forcePreview = false): Promise<WarRoomStateSnapshot> {
    if (this.cycleBusy) return this.getSnapshot();
    this.cycleBusy = true;
    try {
      this.reconcileClosedContracts();
      const chrono = getChronometerState();
      const snap = this.bridge?.getSnapshot();
      const activeAccount = snap?.activeAccount;
      const connectedReady = Boolean(this.bridge && snap?.connected && snap.activeLoginid);

      let activeUniverse = this.getActiveMarketUniverse();
      if (this.bridge && connectedReady) {
        // Non-blocking portfolio & tick stream sync so live execution never waits on house-keeping
        void this.bridge.syncPortfolioAndHistory(false).catch(() => undefined);
        const targetStreamKey = (
          this.settings.mode !== 'STANDBY'
            ? Array.from(new Set([...activeUniverse, ...getMarketPolicy().autoTradeMarkets]))
            : activeUniverse
        ).join(',');
        if (targetStreamKey !== this.lastStreamedKey) {
          void this.ensureMarketStreams().catch(() => undefined);
        }
      }

      if (this.settings.mode === 'AUTONOMOUS' && !connectedReady) {
        this.pushLog(
          'WARN',
          'BRIDGE',
          'AUTONOMOUS mode active while Deriv WebSocket/account bridge is disconnected or unauthorized — awaiting reconnect.',
          {
            details: `bridge=${Boolean(this.bridge)} wsConnected=${Boolean(snap?.connected)} loginid=${snap?.activeLoginid ?? 'none'}`,
            windowId: chrono.windowId,
            elapsedSec: chrono.elapsedSec,
            throttleKey: 'bridge-not-ready',
            throttleMs: 12_000,
          }
        );
        if (this.bridge && !snap?.connected) {
          void this.bridge.connect().catch(() => undefined);
        }
      }

      const autonomous = this.settings.mode === 'AUTONOMOUS';
      const autoRank = autonomous || this.settings.autoSelectMarket;
      if (activeUniverse.length === 0) {
        this.marketRankings = [];
        this.latestMatrix = [];
        this.latestVotes = [];
        this.pushLog(
          'SKIP',
          'UNIVERSE',
          'No markets in allowlist — scanning and execution paused.',
          {
            windowId: chrono.windowId,
            elapsedSec: chrono.elapsedSec,
            throttleKey: 'empty-universe',
            throttleMs: 25_000,
          }
        );
        this.emitState();
        return this.getSnapshot();
      }
      const scopeNow = this.scopeAccount();
      let history: ReturnType<typeof getMarketRankings> | null = null;
      if (autonomous && activeUniverse.length) {
        if (
          this.cachedRankings &&
          this.cachedRankings.scope === scopeNow &&
          Date.now() - this.cachedRankings.fetchedAt < 15_000
        ) {
          history = this.cachedRankings.data;
        } else {
          history = getMarketRankings();
          this.cachedRankings = { data: history, fetchedAt: Date.now(), scope: scopeNow };
        }
      }
      const marketScores = new Map(history?.markets.map((row) => [row.symbol, row.score]));
      const entriesByMarket = new Map<string, NonNullable<typeof history>['entries']>();
      for (const row of history?.entries ?? []) {
        if (!entriesByMarket.has(row.symbol)) entriesByMarket.set(row.symbol, []);
        entriesByMarket.get(row.symbol)!.push(row);
      }
      const entryScore = (symbol: string, elapsed: number) => entriesByMarket.get(symbol)
        ?.find((row) => row.entrySec === Math.floor(elapsed / 10) * 10)?.score ?? 0;
      const historicalOrder = (a: string, b: string, elapsed = chrono.elapsedSec) =>
        entryScore(b, elapsed) - entryScore(a, elapsed) ||
        (marketScores.get(b) ?? 0) - (marketScores.get(a) ?? 0);

      if (!chrono.executionGateOpen && !forcePreview) {
        const reconRanks = activeUniverse
          .map((sym) => {
            const r = RECON_TRACKER.summarize(sym, chrono.windowId);
            const rScore = scoreReconQuality(r);
            return {
              symbol: sym,
              tickCount: r.tickCount,
              volRatio: r.volRatio,
              bestBarrier: '-',
              bestDuration: '2m',
              bestEvPct: 0,
              bestFptProb: 0,
              score: rScore,
              councilVerdict: 'RECON' as const,
              approvals: 0,
              selected: false,
            };
          })
          .sort((a, b) => b.score - a.score);

        if (autoRank && reconRanks.length > 0) {
          this.settings.symbol = reconRanks[0].symbol;
          reconRanks[0].selected = true;
        } else {
          const match = reconRanks.find((r) => r.symbol === this.settings.symbol);
          if (match) match.selected = true;
        }
        this.marketRankings = reconRanks;

        if (this.lastReconBeatWindow !== chrono.windowId) {
          this.lastReconBeatWindow = chrono.windowId;
          const lockLabel = chrono.elapsedSec >= 295 ? 'SETTLEMENT_LOCK' : 'RECON_LOCK';
          const lockMsg =
            chrono.elapsedSec >= 295
              ? `Settlement buffer active (t=${chrono.elapsedSec.toFixed(0)}s >= 295s). New entries locked until next 5-min window.`
              : `Min 0–2 Reconnaissance active across ${activeUniverse.length} selected Deriv NOTOUCH market${activeUniverse.length === 1 ? '' : 's'}. Execution gate opens at t=120s (${Math.max(0, Math.round(120 - chrono.elapsedSec))}s remaining).`;
          this.pushDebate(
            chrono.windowId,
            chrono.elapsedSec,
            1,
            'Agent 01 · Window Chronometrist',
            lockLabel,
            lockMsg
          );
          this.pushLog('INFO', lockLabel, lockMsg, {
            windowId: chrono.windowId,
            elapsedSec: chrono.elapsedSec,
            throttleKey: `gate-lock:${chrono.windowId}:${lockLabel}`,
            throttleMs: 30_000,
          });
        }
        if (this.settings.mode !== 'STANDBY') {
          MATRIX_LAB.runShadowCycle();
        }
        this.emitState();
        return this.getSnapshot();
      }

      // Quote top recon markets plus a rotating slice of the remaining SELECTED markets.
      let symbolsToQuote: string[];
      if (!autoRank) {
        symbolsToQuote = [this.settings.symbol];
      } else {
        const byRecon = [...activeUniverse].sort((a, b) => {
          const ra = RECON_TRACKER.summarize(a, chrono.windowId);
          const rb = RECON_TRACKER.summarize(b, chrono.windowId);
          return historicalOrder(a, b) || scoreReconQuality(rb) - scoreReconQuality(ra);
        });
        const topCore = byRecon.slice(0, 4);
        const remainder = byRecon.slice(4);
        const rotating: string[] = [];
        if (remainder.length > 0) {
          const batchSize = Math.min(4, remainder.length);
          for (let i = 0; i < batchSize; i++) {
            rotating.push(remainder[(this.scanCursor + i) % remainder.length]);
          }
          this.scanCursor = (this.scanCursor + batchSize) % remainder.length;
        }
        symbolsToQuote = Array.from(new Set([...topCore, ...rotating]));
      }

      type QuotedCell = {
        proposalId: string;
        barrier: string;
        duration: number;
        durationUnit: string;
        spot: number;
        askPrice: number;
        payout: number;
        quotedAt?: number;
      };

      type CellEvalEntry = {
        cell: MatrixCellEvaluation;
        quote: QuotedCell;
        council: ReturnType<typeof evaluateAll20Agents>;
        utilityHint: number;
      };

      type MarketEvalResult = {
        symbol: string;
        recon: ReconSummary;
        evaluated: CellEvalEntry[];
        topCell: MatrixCellEvaluation;
        topQuote: QuotedCell;
        council: ReturnType<typeof evaluateAll20Agents>;
      };

      const deferredSnapshots: Parameters<typeof DATA_COLLECTOR.recordMatrixSnapshot>[0][] = [];
      const quoteFailureNotes: string[] = [];
      const evalResults = await Promise.allSettled(
        symbolsToQuote.map(async (candSym): Promise<MarketEvalResult | null> => {
          const candRecon = RECON_TRACKER.summarize(candSym, chrono.windowId);
          let rawQuotes: QuotedCell[] = [];

          if (this.bridge && connectedReady) {
            const { barriers, minSec } = await this.resolveAdaptiveBarriers(candSym);
            const alignedSec = Math.max(minSec, Math.min(240, Math.floor(chrono.remainingSec)));
            const isTopCore = symbolsToQuote.indexOf(candSym) < 4;
            const barriersSubset = isTopCore ? barriers : barriers.slice(0, 4);

            const baseMinDur = Math.max(2, Math.ceil(minSec / 60));
            const durations: { duration: number; durationUnit: string }[] = [
              { duration: baseMinDur, durationUnit: 'm' },
            ];
            if (alignedSec >= minSec + 8 && Math.abs(alignedSec - baseMinDur * 60) >= 12) {
              durations.push({ duration: alignedSec, durationUnit: 's' });
            } else if (isTopCore && chrono.remainingSec >= 180 && baseMinDur < 3) {
              durations.push({ duration: 3, durationUnit: 'm' });
            }

            let timedOut = false;
            const quotes = await Promise.race([
              this.bridge.priceProposalMatrix({
                symbol: candSym,
                stake: this.settings.stake,
                barriers: barriersSubset,
                durations,
              }),
              new Promise<never[]>((resolve) =>
                setTimeout(() => {
                  timedOut = true;
                  resolve([]);
                }, 4200)
              ),
            ]);
            rawQuotes = quotes
              .filter((q) => !q.error && q.askPrice > 0 && q.proposalId)
              .map((q) => ({
                proposalId: q.proposalId,
                barrier: q.barrier,
                duration: q.duration,
                durationUnit: q.durationUnit,
                spot: q.spot,
                askPrice: q.askPrice,
                payout: q.payout,
                quotedAt: q.quotedAt,
              }));
            if (rawQuotes.length === 0) {
              const firstErr = quotes.find((q) => q.error)?.error;
              quoteFailureNotes.push(
                `${candSym}: ${timedOut ? 'proposal matrix timeout (>4.2s)' : firstErr || '0 valid quotes'}`
              );
            }
          }

          if (rawQuotes.length === 0 && forcePreview && candSym === symbolsToQuote[0]) {
            const spot = candRecon.currentPrice > 0 ? candRecon.currentPrice : 360;
            const st = this.settings.stake;
            rawQuotes = [
              { proposalId: '', barrier: '+0.60', duration: 2, durationUnit: 'm', spot, askPrice: st, payout: st * 1.48 },
              { proposalId: '', barrier: '-0.60', duration: 2, durationUnit: 'm', spot, askPrice: st, payout: st * 1.46 },
              { proposalId: '', barrier: '+0.90', duration: 2, durationUnit: 'm', spot, askPrice: st, payout: st * 1.24 },
              { proposalId: '', barrier: '-0.90', duration: 2, durationUnit: 'm', spot, askPrice: st, payout: st * 1.24 },
            ];
          }

          if (rawQuotes.length === 0) return null;

          const cellEvaluations: CellEvalEntry[] = rawQuotes
            .map((q) => {
              const direction = q.barrier.startsWith('+') ? 'UPPER' : 'LOWER';
              const bucket = LEARNING_ENGINE.buildBucketKey(candSym, chrono.elapsedSec, direction, candRecon.volRatio);
              const post = LEARNING_ENGINE.getPosterior(bucket);
              const cell = evaluateMatrixCell({
                chrono,
                recon: candRecon,
                symbol: candSym,
                barrier: q.barrier,
                durationVal: q.duration,
                durationUnit: q.durationUnit,
                spot: q.spot,
                askPrice: q.askPrice,
                payout: q.payout,
                posteriorProb: post.mean,
              });
              deferredSnapshots.push({
                windowId: cell.windowId,
                symbol: cell.symbol,
                elapsedSec: cell.elapsedSec,
                durationStr: `${cell.durationVal}${cell.durationUnit}`,
                durationSec: cell.durationSecEquiv,
                barrier: cell.barrier,
                direction: cell.direction,
                spot: cell.spot,
                askPrice: cell.askPrice,
                payout: cell.payout,
                yieldPct: cell.yieldPct,
                fptProb: cell.fptSurvivalProb,
                posteriorProb: cell.posteriorSurvivalProb,
                evPct: cell.expectedValuePerDollar,
                context: {
                  elapsedSec: cell.elapsedSec,
                  volRatio: candRecon.volRatio,
                  hurst: candRecon.hurstExponent,
                  fptProb: cell.fptSurvivalProb,
                  yieldNorm: cell.yieldPct / 100,
                },
              });
              const council = evaluateAll20Agents({
                chrono,
                recon: candRecon,
                cell,
                wsPingMs: snap?.latencyMs ?? 45,
                oauthValid: connectedReady,
                accountBalance: activeAccount?.balance ?? 0,
                stake: this.settings.stake,
              });
              const scored = scoreSignalProfitability({
                cell,
                weightedSurvivalProb: council.weightedSurvivalProb,
                approvals: council.approvals,
                entryHistScore: entryScore(candSym, chrono.elapsedSec),
                marketHistScore: marketScores.get(candSym) ?? 0,
              });
              return { cell, quote: q, council, utilityHint: scored.profitUtility };
            })
            .sort((a, b) => {
              const aExec = a.council.consensusVerdict === 'EXECUTE' ? 1 : 0;
              const bExec = b.council.consensusVerdict === 'EXECUTE' ? 1 : 0;
              if (aExec !== bExec) return bExec - aExec;
              return b.utilityHint - a.utilityHint || b.cell.score - a.cell.score;
            });

          const top = cellEvaluations[0];
          return {
            symbol: candSym,
            recon: candRecon,
            evaluated: cellEvaluations,
            topCell: top.cell,
            topQuote: top.quote,
            council: top.council,
          };
        })
      );

      const marketEvaluations: MarketEvalResult[] = [];
      const latestUniverse = this.getActiveMarketUniverse();
      for (const res of evalResults) {
        if (res.status === 'fulfilled' && res.value && latestUniverse.includes(res.value.symbol)) {
          marketEvaluations.push(res.value);
        }
      }

      if (marketEvaluations.length === 0) {
        this.pushLog(
          connectedReady ? 'WARN' : 'INFO',
          'QUOTES',
          connectedReady
            ? `No executable quotes returned across ${symbolsToQuote.length} scanned market(s).`
            : `Waiting for Deriv connection to price proposals across ${symbolsToQuote.join(', ')}.`,
          {
            details: quoteFailureNotes.slice(0, 4).join(' | ') || undefined,
            windowId: chrono.windowId,
            elapsedSec: chrono.elapsedSec,
            throttleKey: `empty-quotes:${chrono.windowId}`,
            throttleMs: 8000,
          }
        );
        if (this.settings.mode !== 'STANDBY') {
          MATRIX_LAB.runShadowCycle();
        }
        this.emitState();
        return this.getSnapshot();
      }

      const verdictPriority = { EXECUTE: 3, HOLD: 2, VETO: 1 };
      marketEvaluations.sort((a, b) => {
        const pa = verdictPriority[a.council.consensusVerdict];
        const pb = verdictPriority[b.council.consensusVerdict];
        if (pa !== pb) return pb - pa;
        return (b.evaluated[0]?.utilityHint ?? b.topCell.score) - (a.evaluated[0]?.utilityHint ?? a.topCell.score) ||
          historicalOrder(a.symbol, b.symbol);
      });

      const winner = marketEvaluations[0];
      const prevSymbol = this.settings.symbol;
      if (autoRank && winner.symbol !== prevSymbol) {
        this.settings.symbol = winner.symbol;
        this.pushDebate(
          chrono.windowId,
          chrono.elapsedSec,
          3,
          'Agent 03 · Auto-Market Scanner',
          'MARKET_SWITCH',
          `Auto-selected best market ${winner.symbol} (EV ${(winner.topCell.expectedValuePerDollar * 100).toFixed(2)}%, FPT ${(winner.topCell.fptSurvivalProb * 100).toFixed(1)}%, ${winner.council.approvals}/19 approvals) across ${activeUniverse.length} selected Deriv NOTOUCH markets.`
        );
      }

      for (const m of marketEvaluations) {
        this.lastRankBySymbol.set(m.symbol, {
          symbol: m.symbol,
          tickCount: m.recon.tickCount,
          volRatio: m.recon.volRatio,
          bestBarrier: m.topCell.barrier,
          bestDuration: `${m.topCell.durationVal}${m.topCell.durationUnit}`,
          bestEvPct: Number((m.topCell.expectedValuePerDollar * 100).toFixed(2)),
          bestFptProb: m.topCell.fptSurvivalProb,
          score: m.topCell.score,
          councilVerdict: m.council.consensusVerdict,
          approvals: m.council.approvals,
          selected: m.symbol === winner.symbol,
        });
      }

      this.marketRankings = activeUniverse
        .map((sym) => {
          const existing = this.lastRankBySymbol.get(sym);
          if (existing) {
            return { ...existing, selected: sym === winner.symbol };
          }
          const r = RECON_TRACKER.summarize(sym, chrono.windowId);
          return {
            symbol: sym,
            tickCount: r.tickCount,
            volRatio: r.volRatio,
            bestBarrier: '-',
            bestDuration: '2m',
            bestEvPct: 0,
            bestFptProb: 0,
            score: scoreReconQuality(r),
            councilVerdict: 'RECON' as const,
            approvals: 0,
            selected: sym === winner.symbol,
          };
        })
        .sort((a, b) => {
          if (a.selected !== b.selected) return a.selected ? -1 : 1;
          return b.score - a.score;
        });

      this.latestMatrix = winner.evaluated.map((e) => e.cell);
      this.latestVotes = winner.council.votes;

      const winnerVetoAgents = winner.council.votes
        .filter((v) => v.agentId !== 20 && v.verdict === 'VETO')
        .map((v) => `A${String(v.agentId).padStart(2, '0')}`)
        .join(',');
      this.pushLog(
        'SIGNAL',
        'SCAN',
        `Top scan ${winner.symbol} ${winner.topCell.barrier} (${winner.topCell.durationVal}${winner.topCell.durationUnit}): ${winner.council.consensusVerdict} · EV ${(winner.topCell.expectedValuePerDollar * 100).toFixed(1)}% · FPT ${(winner.topCell.fptSurvivalProb * 100).toFixed(1)}% · ${winner.council.approvals}/19 approvals${winnerVetoAgents ? ` · Vetoes: ${winnerVetoAgents}` : ''}`,
        {
          symbol: winner.symbol,
          details: `Scanned ${marketEvaluations.length}/${symbolsToQuote.length} market(s) · Mode=${this.settings.mode}${quoteFailureNotes.length ? ` · Quote misses: ${quoteFailureNotes.slice(0, 2).join('; ')}` : ''}`,
          windowId: chrono.windowId,
          elapsedSec: chrono.elapsedSec,
          throttleKey: `scan:${winner.symbol}:${winner.council.consensusVerdict}`,
          throttleMs: winner.council.consensusVerdict === 'EXECUTE' ? 4000 : 12_000,
        }
      );

      let tradedCount = this.tradesInWindow.get(chrono.windowId) || 0;
      const bridge = this.bridge;
      const entryClock = getChronometerState();
      const agentEnabled = LEARNING_AGENT.isEnabled();
      const isFreshQuote = (quotedAt?: number) =>
        Boolean(quotedAt) && Date.now() - Number(quotedAt) <= 12_000;

      // Build all distinct executable signals across EVERY quoted cell of EVERY market
      // so a single market with multiple profitable barrier/duration/direction/entry signals
      // can fill multiple slots as long as open-position allowance remains.
      type Candidate = {
        symbol: string;
        recon: ReconSummary;
        cell: MatrixCellEvaluation;
        quote: QuotedCell;
        council: ReturnType<typeof evaluateAll20Agents>;
        agentDecision: AgentDecision | null;
        patternScore: number;
        digitEdge: number;
        armWinRate?: number;
        armTrials?: number;
        armPnl?: number;
        linucbScore: number;
        pCalibrated: number;
        expectedNetProfit: number;
        expectedEv: number;
        probEdge: number;
        profitUtility: number;
      };

      const executable: Candidate[] = [];
      const armBucket = Math.floor(chrono.elapsedSec / 10) * 10;
      let latestAgentEval: { decision: AgentDecision; symbol: string } | null = null;

      for (const m of marketEvaluations) {
        let symbolArms: ReturnType<typeof MATRIX_LAB.getArmStats> = [];
        try {
          symbolArms = MATRIX_LAB.getArmStats(m.symbol, 60);
        } catch {
          symbolArms = [];
        }
        const symbolPrior = TRADE_LEDGER.getSymbolPrior(m.symbol, 'shadow');
        const patternUpper = PATTERN_LAB.getPatternScore(m.symbol, 'UPPER');
        const patternLower = PATTERN_LAB.getPatternScore(m.symbol, 'LOWER');
        const digitEdge = PATTERN_LAB.getDigitEdge(m.symbol);

        for (const entry of m.evaluated) {
          const arbiter = entry.council.votes[entry.council.votes.length - 1];
          const quoteAgeMs = entry.quote.quotedAt ? Date.now() - entry.quote.quotedAt : null;
          const hasLiveQuote = Boolean(entry.quote.proposalId) && isFreshQuote(entry.quote.quotedAt);
          if (entry.council.consensusVerdict !== 'EXECUTE' || arbiter?.verdict !== 'APPROVE') {
            continue;
          }
          if (this.settings.mode === 'AUTONOMOUS' && !hasLiveQuote) {
            this.pushLog(
              'SKIP',
              'STALE_QUOTE',
              `Skipped ${m.symbol} ${entry.cell.barrier} ${entry.cell.durationVal}${entry.cell.durationUnit}: ${entry.quote.proposalId ? `quote age ${quoteAgeMs}ms > 12000ms` : 'missing live proposalId'}.`,
              {
                symbol: m.symbol,
                windowId: chrono.windowId,
                elapsedSec: chrono.elapsedSec,
                throttleKey: `stale:${m.symbol}:${entry.cell.barrier}`,
                throttleMs: 6000,
              }
            );
            continue;
          }

          const patternScore = entry.cell.direction === 'UPPER' ? patternUpper : patternLower;
          const matchedArm =
            symbolArms.find(
              (a) =>
                a.entryBucket === armBucket &&
                a.direction === entry.cell.direction &&
                Math.abs(a.durationSec - entry.cell.durationSecEquiv) <= 15
            ) ??
            symbolArms.find(
              (a) =>
                a.direction === entry.cell.direction &&
                Math.abs(a.durationSec - entry.cell.durationSecEquiv) <= 15
            );

          const linucbScore = LEARNING_ENGINE.scoreLinUCB(
            `${m.symbol}:${entry.cell.durationVal}${entry.cell.durationUnit}:${entry.cell.direction}`,
            {
              elapsedSec: chrono.elapsedSec,
              volRatio: m.recon.volRatio,
              hurst: m.recon.hurstExponent,
              fptProb: entry.cell.fptSurvivalProb,
              yieldNorm: entry.cell.yieldPct / 100,
            }
          );

          // Zero-DB-write evaluation during signal scan; persisted once post-buy.
          const agentDecision = LEARNING_AGENT.decide(
            {
              symbol: m.symbol,
              direction: entry.cell.direction,
              barrier: entry.cell.barrier,
              durationSec: entry.cell.durationSecEquiv,
              stake: this.settings.stake,
              ask: entry.cell.askPrice,
              payout: entry.cell.payout,
              breakEven: entry.cell.breakEvenWinProb,
              fptProb: entry.cell.fptSurvivalProb,
              posteriorProb: entry.cell.posteriorSurvivalProb,
              blendedProb: entry.cell.blendedSurvivalProb,
              ev: entry.cell.expectedValuePerDollar,
              kelly: entry.cell.kellyFraction,
              elapsedSec: chrono.elapsedSec,
              volRatio: m.recon.volRatio,
              hurst: m.recon.hurstExponent,
              driftPerSec: m.recon.driftPerSec,
              tickVelocity: m.recon.tickVelocity,
              approvals: entry.council.approvals,
              hardVetoes: entry.council.hardVetoes,
              weightedSurvivalProb: entry.council.weightedSurvivalProb,
              linucbScore,
              councilVerdict: entry.council.consensusVerdict,
              armWinRate: matchedArm?.meanWinRate,
              armTrials: matchedArm ? matchedArm.cfTrials + matchedArm.ptTrials : 0,
              patternScore,
              digitEdge,
            },
            { persistLastDecision: false, symbolPrior }
          );
          if (!latestAgentEval) {
            latestAgentEval = { decision: agentDecision, symbol: m.symbol };
          }

          if (agentEnabled && !agentDecision.approve) {
            const vetoMsg = `[${m.symbol} ${entry.cell.barrier} ${entry.cell.durationVal}${entry.cell.durationUnit}] ${agentDecision.rationale}`;
            this.pushDebate(
              chrono.windowId,
              chrono.elapsedSec,
              21,
              'Universal Learning Agent · Final Arbiter',
              'VETO',
              vetoMsg
            );
            this.pushLog(
              'SKIP',
              'AGENT_VETO',
              `Learning Agent vetoed ${m.symbol} ${entry.cell.barrier} (${entry.cell.durationVal}${entry.cell.durationUnit})`,
              {
                symbol: m.symbol,
                details: agentDecision.rationale,
                windowId: chrono.windowId,
                elapsedSec: chrono.elapsedSec,
                throttleKey: `agent-veto:${m.symbol}:${entry.cell.barrier}`,
                throttleMs: 6000,
              }
            );
            continue;
          }

          const scored = scoreSignalProfitability({
            cell: entry.cell,
            weightedSurvivalProb: entry.council.weightedSurvivalProb,
            approvals: entry.council.approvals,
            agentPWin: agentDecision.pWin,
            armWinRate: matchedArm?.meanWinRate,
            armTrials: matchedArm ? matchedArm.cfTrials + matchedArm.ptTrials : 0,
            armPnl: matchedArm?.pnl ?? 0,
            patternScore,
            linucbScore,
            entryHistScore: entryScore(m.symbol, entryClock.elapsedSec),
            marketHistScore: marketScores.get(m.symbol) ?? 0,
          });

          if (scored.expectedNetProfit <= 0 || scored.probEdge <= 0) {
            this.pushLog(
              'SKIP',
              'CALIBRATED_EDGE',
              `Skipped ${m.symbol} ${entry.cell.barrier} (${entry.cell.durationVal}${entry.cell.durationUnit}): calibrated P(win) ${(scored.pCalibrated * 100).toFixed(2)}% <= break-even ${(entry.cell.breakEvenWinProb * 100).toFixed(2)}% (EV ${(scored.expectedEv * 100).toFixed(2)}%).`,
              {
                symbol: m.symbol,
                details: `FPT=${(entry.cell.fptSurvivalProb * 100).toFixed(1)}% · Agent=${(agentDecision.pWin * 100).toFixed(1)}% · Arm=${matchedArm ? `${(matchedArm.meanWinRate * 100).toFixed(1)}% (n=${matchedArm.cfTrials + matchedArm.ptTrials})` : 'none'}`,
                windowId: chrono.windowId,
                elapsedSec: chrono.elapsedSec,
                throttleKey: `edge-skip:${m.symbol}:${entry.cell.barrier}`,
                throttleMs: 6000,
              }
            );
            continue;
          }

          executable.push({
            symbol: m.symbol,
            recon: m.recon,
            cell: entry.cell,
            quote: entry.quote,
            council: entry.council,
            agentDecision,
            patternScore,
            digitEdge,
            armWinRate: matchedArm?.meanWinRate,
            armTrials: matchedArm ? matchedArm.cfTrials + matchedArm.ptTrials : 0,
            armPnl: matchedArm?.pnl ?? 0,
            linucbScore,
            pCalibrated: scored.pCalibrated,
            expectedNetProfit: scored.expectedNetProfit,
            expectedEv: scored.expectedEv,
            probEdge: scored.probEdge,
            profitUtility: scored.profitUtility,
          });
        }
      }

      if (executable.length > 0 && this.settings.mode !== 'AUTONOMOUS') {
        const topExec = executable[0];
        this.pushLog(
          'SKIP',
          `MODE_${this.settings.mode}`,
          `${executable.length} EXECUTE signal(s) found (top ${topExec.symbol} ${topExec.cell.barrier} EV +${(topExec.expectedEv * 100).toFixed(1)}%), skipped live order because mode is ${this.settings.mode}.`,
          {
            symbol: topExec.symbol,
            details: 'Tap "Start Auto-Trading" in War Room to enable live Deriv execution.',
            windowId: chrono.windowId,
            elapsedSec: chrono.elapsedSec,
            throttleKey: `mode-skip:${this.settings.mode}:${topExec.symbol}`,
            throttleMs: 8000,
          }
        );
      } else if (executable.length > 0 && (!bridge || !activeAccount)) {
        this.pushLog(
          'SKIP',
          'NO_ACCOUNT',
          `${executable.length} EXECUTE signal(s) found, skipped live order because no Deriv account is connected.`,
          {
            symbol: executable[0].symbol,
            windowId: chrono.windowId,
            elapsedSec: chrono.elapsedSec,
            throttleKey: 'no-acct-skip',
            throttleMs: 8000,
          }
        );
      } else if (executable.length > 0 && (!entryClock.executionGateOpen || entryClock.windowId !== chrono.windowId)) {
        this.pushLog(
          'SKIP',
          'GATE_CLOSED',
          `${executable.length} EXECUTE signal(s) skipped: gate closed or window rolled during quoting (t=${entryClock.elapsedSec.toFixed(1)}s).`,
          {
            symbol: executable[0].symbol,
            windowId: chrono.windowId,
            elapsedSec: entryClock.elapsedSec,
          }
        );
      }

      if (
        this.settings.mode === 'AUTONOMOUS' &&
        bridge &&
        activeAccount &&
        entryClock.executionGateOpen &&
        entryClock.windowId === chrono.windowId
      ) {
        const openPositionsNow = bridge.getSnapshot().openContracts.length;
        const strictCap = this.settings.maxOpenPositions;
        const slots = computeExecutableSlots(strictCap, openPositionsNow);
        const acctTag = `${activeAccount.isVirtual ? 'Demo' : 'Real'} ${activeAccount.loginid}`;

        if (executable.length > 0 && slots === 0) {
          const capMsg = `[${acctTag}] ${executable.length} executable signal(s) queued: ${openPositionsNow}/${strictCap} open positions already at the saved strict cap.`;
          this.pushDebate(
            chrono.windowId,
            chrono.elapsedSec,
            20,
            'Agent 20 · Position Limit Guard',
            'HOLD',
            capMsg
          );
          this.pushLog('SKIP', 'MAX_POSITIONS', capMsg, {
            symbol: executable[0].symbol,
            windowId: chrono.windowId,
            elapsedSec: chrono.elapsedSec,
            throttleKey: `cap-full:${openPositionsNow}:${strictCap}`,
            throttleMs: 8000,
          });
        }

        const livePolicy = getMarketPolicy();
        const existingOpenRefs = this.getOpenContractRefs();
        const { selected: candidates, blockedDuplicates, deferred, disallowed } = selectOptimalProfitPortfolio({
          executable,
          slots,
          existingOpen: existingOpenRefs,
          allowMarket: (sym) => canAutoTradeMarket(sym, livePolicy),
          shouldDeferMarginal: (c) =>
            c.expectedEv < 0.05 &&
            chrono.remainingSec >= 95 &&
            shouldPreferLaterEntry(
              entriesByMarket.get(c.symbol) ?? [],
              entryClock.elapsedSec,
              (sec) => getChronometerState(entryClock.windowId + sec).executionGateOpen
            ),
        });

        if (disallowed.length > 0 && slots > 0) {
          this.pushLog(
            'SKIP',
            'ALLOWLIST',
            `${disallowed.length} signal(s) skipped: market not in saved allowlist (${disallowed.map((d) => d.symbol).join(', ')}).`,
            {
              symbol: disallowed[0].symbol,
              windowId: chrono.windowId,
              elapsedSec: chrono.elapsedSec,
              throttleKey: `allowlist-skip:${disallowed[0].symbol}`,
              throttleMs: 8000,
            }
          );
        }
        if (deferred.length > 0 && slots > 0) {
          this.pushLog(
            'SKIP',
            'DEFERRED_BUCKET',
            `${deferred.length} marginal signal(s) (<5% EV) deferred in favor of stronger later 10s bucket: ${deferred
              .slice(0, 3)
              .map((d) => `${d.symbol} ${d.cell.barrier} (+${(d.expectedEv * 100).toFixed(1)}%)`)
              .join(', ')}.`,
            {
              symbol: deferred[0].symbol,
              windowId: chrono.windowId,
              elapsedSec: chrono.elapsedSec,
              throttleKey: `defer:${Math.floor(entryClock.elapsedSec / 10)}`,
              throttleMs: 6000,
            }
          );
        }
        if (blockedDuplicates > 0 && candidates.length === 0 && slots > 0) {
          this.pushLog(
            'SKIP',
            'DUPLICATE_OPEN',
            `Skipped ${blockedDuplicates} executable signal(s): matching open position already exists on ${acctTag}.`,
            {
              symbol: executable[0]?.symbol,
              windowId: chrono.windowId,
              elapsedSec: chrono.elapsedSec,
              throttleKey: `dup-open:${openPositionsNow}`,
              throttleMs: 8000,
            }
          );
        }

        if (candidates[0]?.agentDecision) {
          latestAgentEval = { decision: candidates[0].agentDecision, symbol: candidates[0].symbol };
        }

        let executed = 0;
        const settlements = await Promise.allSettled(
          candidates.map(async (candidate) => {
            this.pushLog(
              'SIGNAL',
              'ORDER_SUBMIT',
              `[${acctTag}] Submitting NOTOUCH buy on ${candidate.cell.symbol} (${candidate.cell.barrier} ${candidate.cell.durationVal}${candidate.cell.durationUnit}, stake ${this.settings.stake.toFixed(2)}, ask ${candidate.quote.askPrice.toFixed(2)}, EV +${(candidate.expectedEv * 100).toFixed(1)}%).`,
              {
                symbol: candidate.cell.symbol,
                windowId: chrono.windowId,
                elapsedSec: chrono.elapsedSec,
              }
            );
            try {
              return await bridge.buyContract(candidate.quote.proposalId, candidate.quote.askPrice, {
                symbol: candidate.cell.symbol,
                barrier: candidate.cell.barrier,
                durationSec: candidate.cell.durationSecEquiv,
                spot: candidate.cell.spot,
              });
            } catch (err) {
              const msg = err instanceof Error ? err.message : '';
              // 1 instant re-quote + buy retry if micro-tick price shifted between proposal & buy
              if (/price|offer|expired|moved|ask/i.test(msg)) {
                this.pushLog(
                  'WARN',
                  'ORDER_RETRY',
                  `Re-quoting ${candidate.cell.symbol} ${candidate.cell.barrier} after Deriv price/offer move: ${msg}`,
                  {
                    symbol: candidate.cell.symbol,
                    windowId: chrono.windowId,
                    elapsedSec: chrono.elapsedSec,
                  }
                );
                const fresh = await bridge.priceProposalMatrix({
                  symbol: candidate.cell.symbol,
                  stake: this.settings.stake,
                  barriers: [candidate.cell.barrier],
                  durations: [{ duration: candidate.quote.duration, durationUnit: candidate.quote.durationUnit }],
                });
                const q = fresh.find((x) => !x.error && x.proposalId && x.askPrice > 0 && x.payout > x.askPrice);
                if (q) {
                  return await bridge.buyContract(q.proposalId, q.askPrice, {
                    symbol: candidate.cell.symbol,
                    barrier: candidate.cell.barrier,
                    durationSec: candidate.cell.durationSecEquiv,
                    spot: q.spot,
                  });
                }
                const requoteErr = fresh.find((x) => x.error)?.error;
                if (requoteErr) {
                  throw new Error(`Re-quote failed: ${requoteErr}`);
                }
              }
              throw err;
            }
          })
        );

        settlements.forEach((settlement, idx) => {
          const candidate = candidates[idx];
          if (settlement.status === 'fulfilled') {
            const bought = settlement.value;
            const buyLatencyMs = candidate.quote.quotedAt ? Math.max(0, Date.now() - candidate.quote.quotedAt) : null;
            executed += 1;
            tradedCount += 1;
            this.tradesInWindow.set(chrono.windowId, tradedCount);
            try {
              const contractId = String(bought.contract_id ?? '');
              const agentVotes: Record<number, number> = {};
              for (const vote of candidate.council.votes) {
                agentVotes[vote.agentId] = vote.survivalProb;
              }
              TRADE_LEDGER.recordDecision({
                mode: 'live',
                account: activeAccount.loginid,
                contractId: contractId || null,
                symbol: candidate.cell.symbol,
                direction: candidate.cell.direction,
                barrier: candidate.cell.barrier,
                barrierLevel:
                  candidate.cell.direction === 'UPPER'
                    ? candidate.cell.spot + candidate.cell.barrierDistance
                    : candidate.cell.spot - candidate.cell.barrierDistance,
                durationSec: candidate.cell.durationSecEquiv,
                stake: this.settings.stake,
                ask: candidate.cell.askPrice,
                payout: candidate.cell.payout,
                yieldPct: candidate.cell.yieldPct,
                breakEven: candidate.cell.breakEvenWinProb,
                fptProb: candidate.cell.fptSurvivalProb,
                posteriorProb: candidate.cell.posteriorSurvivalProb,
                blendedProb: candidate.pCalibrated,
                ev: candidate.expectedEv,
                kelly: candidate.cell.kellyFraction,
                councilVerdict: candidate.council.consensusVerdict,
                councilApprovals: candidate.council.approvals,
                councilVetoes: candidate.council.hardVetoes,
                windowId: chrono.windowId,
                entryElapsedSec: entryClock.elapsedSec,
                context: {
                  windowId: chrono.windowId,
                  entryElapsedSec: entryClock.elapsedSec,
                  volRatio: candidate.recon.volRatio,
                  hurst: candidate.recon.hurstExponent,
                  driftPerSec: candidate.recon.driftPerSec,
                  tickVelocity: candidate.recon.tickVelocity,
                  reconHigh: candidate.recon.reconHigh,
                  reconLow: candidate.recon.reconLow,
                  approvals: candidate.council.approvals,
                  hardVetoes: candidate.council.hardVetoes,
                  weightedSurvivalProb: candidate.council.weightedSurvivalProb,
                  linucbScore: candidate.linucbScore,
                  armWinRate: candidate.armWinRate,
                  armTrials: candidate.armTrials,
                  patternScore: candidate.patternScore,
                  digitEdge: candidate.digitEdge,
                  agentVotes,
                  extra: {
                    profitUtility: candidate.profitUtility,
                    expectedNetProfit: candidate.expectedNetProfit,
                    quoteToBuyMs: buyLatencyMs,
                  },
                  agent: candidate.agentDecision
                    ? {
                        verdict: candidate.agentDecision.verdict,
                        pWin: candidate.agentDecision.pWin,
                        confidence: candidate.agentDecision.confidence,
                        modelVersion: candidate.agentDecision.modelVersion,
                        rationale: candidate.agentDecision.rationale,
                        experts: candidate.agentDecision.experts,
                      }
                    : undefined,
                },
              });
            } catch (ledgerErr) {
              console.error(
                '[TradeLedger] Failed to record live execution:',
                ledgerErr instanceof Error ? ledgerErr.message : ledgerErr
              );
            }
            const fillSummary = `[${acctTag}] Bought NOTOUCH #${String(bought.contract_id)} on ${candidate.cell.symbol} (${candidate.cell.barrier} ${candidate.cell.durationVal}${candidate.cell.durationUnit}, E[Profit]=+${candidate.expectedNetProfit.toFixed(2)} ${activeAccount.currency} / +${(candidate.expectedEv * 100).toFixed(1)}%, P_win=${(candidate.pCalibrated * 100).toFixed(1)}%${buyLatencyMs !== null ? `, fill=${buyLatencyMs}ms` : ''}) with fixed stake ${this.settings.stake.toFixed(2)} ${activeAccount.currency} · position ${Math.min(openPositionsNow + executed, strictCap)}/${strictCap}.`;
            this.pushDebate(
              chrono.windowId,
              chrono.elapsedSec,
              20,
              'Agent 20 · Live Deriv Execution',
              'EXECUTED',
              fillSummary
            );
            this.pushLog('EXECUTION', 'EXECUTED', fillSummary, {
              symbol: candidate.cell.symbol,
              windowId: chrono.windowId,
              elapsedSec: chrono.elapsedSec,
            });
          } else {
            const rejectReason = settlement.reason instanceof Error ? settlement.reason.message : 'Unknown execution error';
            const rejectSummary = `[${acctTag}] Deriv rejected buy for ${candidate.cell.symbol} (${candidate.cell.barrier} ${candidate.cell.durationVal}${candidate.cell.durationUnit}): ${rejectReason}`;
            this.pushDebate(
              chrono.windowId,
              chrono.elapsedSec,
              20,
              'Agent 20 · Execution Rejected',
              'VETO',
              rejectSummary
            );
            this.pushLog('ERROR', 'BUY_REJECTED', rejectSummary, {
              symbol: candidate.cell.symbol,
              windowId: chrono.windowId,
              elapsedSec: chrono.elapsedSec,
            });
          }
        });

        if (executed > 0) {
          this.pushDebate(
            chrono.windowId,
            chrono.elapsedSec,
            20,
            'Agent 20 · Position Fill Summary',
            'EXECUTED',
            `[${acctTag}] Opened ${executed} profit-prioritized position(s) at ${this.settings.stake.toFixed(2)} ${activeAccount.currency} each (strict cap ${this.settings.maxOpenPositions})${blockedDuplicates > 0 ? ` · ${blockedDuplicates} redundant position(s) skipped` : ''}.`
          );
        }
      }

      // Defer non-critical persistence & shadow-swarm sweeps until AFTER live buyContract() finishes
      const evalScope = this.scopeAccount();
      const shouldRunShadow = this.settings.mode !== 'STANDBY';
      const topAgentToSave = latestAgentEval;
      setImmediate(() => {
        runWithAccount(evalScope, () => {
          for (const snapRow of deferredSnapshots) {
            try {
              DATA_COLLECTOR.recordMatrixSnapshot(snapRow);
            } catch {
              // Ignore non-fatal archive write failure
            }
          }
          if (topAgentToSave) {
            try {
              LEARNING_AGENT.persistDecision(topAgentToSave.decision, topAgentToSave.symbol);
            } catch {
              // Ignore
            }
          }
          if (shouldRunShadow) {
            try {
              MATRIX_LAB.runShadowCycle();
            } catch {
              // Ignore
            }
          }
        });
      });

      this.emitState();
      return this.getSnapshot();
    } catch (err) {
      const chrono = getChronometerState();
      const errMsg = `Transient scan error (${err instanceof Error ? err.message : 'Network hiccup'}). Loop stays active and retries automatically.`;
      this.pushDebate(
        chrono.windowId,
        chrono.elapsedSec,
        19,
        'System Watchdog',
        'HOLD',
        errMsg
      );
      this.pushLog('ERROR', 'CYCLE_ERROR', errMsg, {
        windowId: chrono.windowId,
        elapsedSec: chrono.elapsedSec,
      });
      this.emitState();
      return this.getSnapshot();
    } finally {
      this.lastCycleCompletedAt = Date.now();
      this.cycleBusy = false;
    }
  }
}

class WarRoomManager {
  private controllers = new Map<string, WarRoomController>();
  private previewController: WarRoomController;
  private publicFeedBridge: DerivSessionBridge | null = null;
  private publicFeedKey = '';
  private publicFeedSyncing = false;
  private publicFeedResync = false;

  constructor() {
    this.previewController = new WarRoomController(null, undefined, () => {
      void this.syncPublicFeed();
    });
    MATRIX_LAB.setActiveTargetsProvider(() => this.getActiveShadowTargets());
    SESSION_MANAGER.setActiveSessionCheck((sid) => this.isSessionRunning(sid));
  }

  public isSessionRunning(sessionId: string): boolean {
    const ctrl = this.controllers.get(sessionId);
    return Boolean(ctrl && ctrl.getShadowTarget().running);
  }

  public getController(sessionId?: string | null, bridge?: DerivSessionBridge): WarRoomController {
    if (!sessionId || !bridge) {
      return this.previewController;
    }
    let ctrl = this.controllers.get(sessionId);
    if (!ctrl) {
      ctrl = new WarRoomController(
        bridge,
        () => {
          // Once an authenticated session starts running, halt any leftover preview loop.
          this.previewController.stopFromManager();
        },
        () => {
          void this.syncPublicFeed();
        }
      );
      this.controllers.set(sessionId, ctrl);
    }
    return ctrl;
  }

  public getActiveShadowTargets(): ActiveShadowTarget[] {
    const byAccount = new Map<string, ActiveShadowTarget>();
    for (const ctrl of this.controllers.values()) {
      const t = ctrl.getShadowTarget();
      if (!t.running) continue;
      const key = t.account ?? '__system__';
      const existing = byAccount.get(key);
      if (!existing || (t.savedAt ?? 0) >= (existing.savedAt ?? 0)) {
        byAccount.set(key, t);
      }
    }
    if (byAccount.size > 0) {
      return Array.from(byAccount.values());
    }
    const previewTarget = this.previewController.getShadowTarget();
    return previewTarget.running ? [previewTarget] : [];
  }

  public reloadPersistedStrictSettings(): void {
    this.previewController.reloadStrictSettings();
    for (const ctrl of this.controllers.values()) {
      ctrl.reloadStrictSettings();
    }
  }

  public restorePersistedRunStates(): void {
    runWithAccount(stickyScope(), () => {
      this.previewController.restorePersistedRunState();
    });
    void this.syncPublicFeed();
  }

  /** Keep public Deriv ticks flowing across all selected markets when running without a live authenticated stream. */
  public async syncPublicFeed(): Promise<void> {
    if (this.publicFeedSyncing) {
      this.publicFeedResync = true;
      return;
    }
    this.publicFeedSyncing = true;
    try {
      const hasConnectedLiveController = Array.from(this.controllers.values()).some(
        (c) => c.getShadowTarget().running && c.isBridgeConnected()
      );
      const anyRunning =
        this.previewController.getShadowTarget().running ||
        Array.from(this.controllers.values()).some((c) => c.getShadowTarget().running);

      if (!anyRunning || hasConnectedLiveController) {
        await this.shutdownPublicFeed();
        return;
      }

      const markets = runWithAccount(stickyScope(), () => getMarketPolicy().autoTradeMarkets);
      if (markets.length === 0) {
        await this.shutdownPublicFeed();
        return;
      }

      const key = markets.join(',');
      if (!this.publicFeedBridge) {
        const feed = new DerivSessionBridge('__public_ticks__');
        feed.setAutoReconnect(true);
        ensureBridgeTickIngestion(feed);
        feed.subscribeListener((ev) => {
          if (ev.type === 'connection' && (ev.data as { connected?: boolean })?.connected === true) {
            this.publicFeedKey = '';
            void this.syncPublicFeed();
          }
        });
        this.publicFeedBridge = feed;
        await feed.connect().catch(() => undefined);
      }

      // Re-check after async connect in case STANDBY was requested mid-handshake
      const stillRunning =
        this.previewController.getShadowTarget().running ||
        Array.from(this.controllers.values()).some((c) => c.getShadowTarget().running);
      if (!stillRunning) {
        await this.shutdownPublicFeed();
        return;
      }

      if (key !== this.publicFeedKey && this.publicFeedBridge) {
        this.publicFeedKey = key;
        await this.publicFeedBridge.subscribeMultipleTicks(markets, 70).catch(() => {
          this.publicFeedKey = '';
        });
      }
    } finally {
      this.publicFeedSyncing = false;
      if (this.publicFeedResync) {
        this.publicFeedResync = false;
        void this.syncPublicFeed();
      }
    }
  }

  public async shutdownPublicFeed(): Promise<void> {
    if (this.publicFeedBridge) {
      this.publicFeedKey = '';
      const old = this.publicFeedBridge;
      this.publicFeedBridge = null;
      await old.close().catch(() => undefined);
    }
  }

  public notifyAccountState(account: string): void {
    if (account === '__system__') {
      this.previewController.broadcastState();
    }
    for (const ctrl of this.controllers.values()) {
      if (ctrl.isScopeMatch(account)) {
        ctrl.broadcastState();
      }
    }
  }
}

export const WAR_ROOM_MANAGER = new WarRoomManager();
