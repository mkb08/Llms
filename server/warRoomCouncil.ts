import { canAutoTradeMarket, getMarketPolicy, getMarketRankings, getSelectedMarketUniverse, shouldPreferLaterEntry } from './marketPolicy.ts';
import { DerivSessionBridge } from './derivService.ts';
import { DATA_COLLECTOR } from './dataCollector.ts';
import { LEARNING_ENGINE } from './selfLearningEngine.ts';
import { evaluateAll20Agents, AgentVote } from './agentsNotouch.ts';
import { AgentDecision, LEARNING_AGENT } from './learningAgent.ts';
import { MATRIX_LAB } from './matrixLab.ts';
import { TRADE_LEDGER } from './tradeLedger.ts';
import { LEARNING_ORCHESTRATOR } from './learningOrchestrator.ts';
import { runWithAccount } from './accountScope.ts';
import { PATTERN_LAB } from './patternLab.ts';
import {
  DEFAULT_MAX_OPEN_POSITIONS,
  STRICT_SETTINGS_KEY,
  computeExecutableSlots,
  parseMaxOpenPositions,
} from './positionLimits.ts';
import {
  ChronometerState,
  evaluateMatrixCell,
  getChronometerState,
  MatrixCellEvaluation,
  RECON_TRACKER,
  ReconSummary,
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
  private cycleBusy = false;
  private latestMatrix: MatrixCellEvaluation[] = [];
  private latestVotes: AgentVote[] = [];
  private marketRankings: MarketCandidateRank[] = [];
  private debateLog: DebateMessage[] = [];
  private tradesInWindow = new Map<number, number>();
  private initialDistances = new Map<number, number>();
  private sellingInFlight = new Set<number>();
  private lastReconBeatWindow = -1;
  private scanCursor = 0;
  private lastRankBySymbol = new Map<string, MarketCandidateRank>();
  private cachedBarriers = new Map<string, { barriers: string[]; minSec: number; fetchedAt: number }>();
  private subscribers = new Set<(state: WarRoomStateSnapshot) => void>();

  constructor(bridge: DerivSessionBridge | null) {
    this.bridge = bridge;
    if (this.bridge) {
      ensureBridgeTickIngestion(this.bridge);
      this.bridge.subscribeListener((ev) => {
        if (ev.type === 'proposal_open_contract' && ev.data && typeof ev.data === 'object') {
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
          if (this.settings.mode !== 'STANDBY') {
            void this.ensureMarketStreams().catch(() => undefined);
          }
          this.emitState();
        } else if (ev.type === 'snapshot') {
          this.emitState();
        }
      });
    }
    this.loadPersistedStrictSettings();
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

  /** Re-reads saved strict settings (used after cloud DB hydration on server boot). */
  public reloadStrictSettings(): void {
    runWithAccount(this.scopeAccount(), () => this.loadPersistedStrictSettings());
  }

  /** The Deriv account this controller trades for (null → shared system scope). */
  private scopeAccount(): string | null {
    return this.bridge?.getActiveLoginid() ?? null;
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
      // This also forgets every old stream when the saved selection changes or becomes empty.
      await this.bridge.subscribeMultipleTicks(selectedMarkets, 70).catch(() => undefined);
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
    if (this.settings.mode !== 'STANDBY') {
      void this.ensureMarketStreams().catch(() => undefined);
    }
    this.emitState();
  }

  public updateSettings(next: Partial<WarRoomSettings>): WarRoomStateSnapshot {
    return runWithAccount(this.scopeAccount(), () => this.updateSettingsScoped(next));
  }

  private updateSettingsScoped(next: Partial<WarRoomSettings>): WarRoomStateSnapshot {
    const prevSymbol = this.settings.symbol;
    const prevAuto = this.settings.autoSelectMarket;
    const prevMode = this.settings.mode;
    let strictInputsChanged = false;

    if (typeof next.symbol === 'string' && /^[A-Za-z0-9_.-]{2,32}$/.test(next.symbol.trim())) {
      this.settings.symbol = next.symbol.trim();
    }
    if (typeof next.autoSelectMarket === 'boolean') {
      this.settings.autoSelectMarket = next.autoSelectMarket;
    }
    if (typeof next.stake === 'number' && !Number.isNaN(next.stake) && next.stake >= 0.35 && next.stake <= 50000) {
      const normalizedStake = Number(next.stake.toFixed(2));
      if (normalizedStake !== this.settings.stake) strictInputsChanged = true;
      this.settings.stake = normalizedStake;
    }
    if (next.maxOpenPositions !== undefined) {
      const parsedMax = parseMaxOpenPositions(next.maxOpenPositions);
      if (parsedMax === null) {
        throw new Error(`Max open positions must be a whole number between 1 and 20 (received: ${String(next.maxOpenPositions)}).`);
      }
      if (parsedMax !== this.settings.maxOpenPositions) strictInputsChanged = true;
      this.settings.maxOpenPositions = parsedMax;
      this.settings.maxTradesPerWindow = parsedMax;
    }
    if (next.mode === 'STANDBY' || next.mode === 'SHADOW' || next.mode === 'AUTONOMOUS') {
      this.settings.mode = next.mode;
    }
    if (strictInputsChanged) {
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
      }
    } else {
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

      if (prevMode === 'STANDBY') {
        const chrono = getChronometerState();
        this.pushDebate(
          chrono.windowId,
          chrono.elapsedSec,
          1,
          'System Controller',
          'STARTED',
          `${this.settings.mode === 'AUTONOMOUS' ? 'Live Auto-Trading' : 'Shadow Research'} started on ${accountLabel} · ${marketLabel} · Fixed stake $${this.settings.stake.toFixed(2)}.`
        );
      }
      if (
        this.bridge &&
        (prevMode === 'STANDBY' || prevSymbol !== this.settings.symbol || prevAuto !== this.settings.autoSelectMarket)
      ) {
        ensureBridgeTickIngestion(this.bridge);
        void this.ensureMarketStreams().catch(() => undefined);
      }
      this.startLoop();
    }
    this.emitState();
    return this.getSnapshot();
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

  public startLoop(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runSingleCycle(false);
    }, 5000);
    void this.runSingleCycle(false);
  }

  public stopLoop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async resolveAdaptiveBarriers(symbol: string): Promise<{ barriers: string[]; minSec: number }> {
    const cached = this.cachedBarriers.get(symbol);
    if (cached && Date.now() - cached.fetchedAt < 5 * 60 * 1000) {
      return { barriers: cached.barriers, minSec: cached.minSec };
    }

    let barriers = ['+0.60', '-0.60', '+1.10', '-1.10'];
    let minSec = 120;

    if (this.bridge) {
      try {
        const cfRes = await this.bridge.request({ contracts_for: symbol }, 7000);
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
            const b2 = Number((num * 1.45).toFixed(decimals));
            barriers = [
              formatBarrierOffset(b1, decimals),
              formatBarrierOffset(-b1, decimals),
              formatBarrierOffset(b2, decimals),
              formatBarrierOffset(-b2, decimals),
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
      existing = TRADE_LEDGER.findByContract('live', cid);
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
      this.pushDebate(
        chrono.windowId,
        chrono.elapsedSec,
        17,
        'Agent 17 · Settlement Ledger',
        profit >= 0 ? 'WON' : 'LOST',
        `Contract #${cid} on ${String(closed.symbol)} settled ${profit >= 0 ? '+' : ''}${profit.toFixed(2)}. Trade stored in the learning ledger.`
      );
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
      this.pushDebate(
        chrono.windowId,
        chrono.elapsedSec,
        16,
        'Agent 16 · Live Contract Guardian',
        'RESCUE_SELL',
        `${reason} Sold @ ${String(sold.sold_for ?? bidPrice.toFixed(2))}.`
      );
      this.emitState();
    } catch {
      // Contract may have settled between tick and sell request
    } finally {
      this.sellingInFlight.delete(cid);
    }
  }

  /** True when this market/barrier level is already held, so a slot is never wasted on a duplicate. */
  private hasOpenPositionFor(symbol: string, barrier: string, spot: number): boolean {
    if (!this.bridge) return false;
    const offset = Number(barrier);
    if (!Number.isFinite(offset)) return false;
    const level = barrier.startsWith('+') || barrier.startsWith('-') ? spot + offset : offset;
    if (!Number.isFinite(level)) return false;
    const tolerance = Math.max(0.005, Math.abs(level) * 1e-6);
    return this.bridge.getSnapshot().openContracts.some((c) => {
      if (String(c.underlying_symbol || c.underlying || c.symbol || '') !== symbol) return false;
      const rawBarrier = c.barrier;
      if (rawBarrier === undefined || rawBarrier === null || rawBarrier === '') return false;
      const openLevel = Number(rawBarrier);
      return Number.isFinite(openLevel) && Math.abs(openLevel - level) <= tolerance;
    });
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
        // Non-blocking portfolio sync so it never delays signal-to-execution
        void this.bridge.syncPortfolioAndHistory(false).catch(() => undefined);
        await this.ensureMarketStreams();
        // The selection may have changed while Deriv subscriptions were updating.
        activeUniverse = this.getActiveMarketUniverse();
      }

      const autonomous = this.settings.mode === 'AUTONOMOUS';
      const autoRank = autonomous || this.settings.autoSelectMarket;
      if (activeUniverse.length === 0) {
        this.marketRankings = [];
        this.latestMatrix = [];
        this.latestVotes = [];
        this.emitState();
        return this.getSnapshot();
      }
      const history = autonomous && activeUniverse.length ? getMarketRankings() : null;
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
          this.pushDebate(
            chrono.windowId,
            chrono.elapsedSec,
            1,
            'Agent 01 · Window Chronometrist',
            'RECON_LOCK',
            `Min 0–2 Reconnaissance active across ${activeUniverse.length} selected Deriv NOTOUCH market${activeUniverse.length === 1 ? '' : 's'}. Execution gate opens at t=120s (${Math.max(0, Math.round(120 - chrono.elapsedSec))}s remaining).`
          );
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

      type MarketEvalResult = {
        symbol: string;
        recon: ReconSummary;
        evaluated: {
          cell: MatrixCellEvaluation;
          quote: {
            proposalId: string;
            barrier: string;
            duration: number;
            durationUnit: string;
            spot: number;
            askPrice: number;
            payout: number;
          };
        }[];
        topCell: MatrixCellEvaluation;
        topQuote: {
          proposalId: string;
          barrier: string;
          duration: number;
          durationUnit: string;
          spot: number;
          askPrice: number;
          payout: number;
          quotedAt?: number;
        };
        council: ReturnType<typeof evaluateAll20Agents>;
      };

      const evalResults = await Promise.allSettled(
        symbolsToQuote.map(async (candSym): Promise<MarketEvalResult | null> => {
          const candRecon = RECON_TRACKER.summarize(candSym, chrono.windowId);
          let rawQuotes: {
            proposalId: string;
            barrier: string;
            duration: number;
            durationUnit: string;
            spot: number;
            askPrice: number;
            payout: number;
            quotedAt?: number;
          }[] = [];

          if (this.bridge && connectedReady) {
            const { barriers, minSec } = await this.resolveAdaptiveBarriers(candSym);
            const alignedSec = Math.max(minSec, Math.min(180, Math.floor(chrono.remainingSec)));
            const isTopCore = symbolsToQuote.indexOf(candSym) < 4;
            const barriersSubset = isTopCore ? barriers : barriers.slice(0, 2);
            const durations =
              !autoRank && alignedSec > 125
                ? [
                    { duration: 2, durationUnit: 'm' },
                    { duration: alignedSec, durationUnit: 's' },
                  ]
                : [{ duration: Math.max(2, Math.ceil(minSec / 60)), durationUnit: 'm' }];

            const quotes = await this.bridge.priceProposalMatrix({
              symbol: candSym,
              stake: this.settings.stake,
              barriers: barriersSubset,
              durations,
            });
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

          const evaluated = rawQuotes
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
              DATA_COLLECTOR.recordMatrixSnapshot({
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
              return { cell, quote: q };
            })
            .sort((a, b) => b.cell.score - a.cell.score);

          const top = evaluated[0];
          const council = evaluateAll20Agents({
            chrono,
            recon: candRecon,
            cell: top.cell,
            wsPingMs: snap?.latencyMs ?? 45,
            oauthValid: connectedReady,
            accountBalance: activeAccount?.balance ?? 0,
            stake: this.settings.stake,
          });

          return {
            symbol: candSym,
            recon: candRecon,
            evaluated,
            topCell: top.cell,
            topQuote: top.quote,
            council,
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
        this.emitState();
        return this.getSnapshot();
      }

      const verdictPriority = { EXECUTE: 3, HOLD: 2, VETO: 1 };
      marketEvaluations.sort((a, b) => {
        const pa = verdictPriority[a.council.consensusVerdict];
        const pb = verdictPriority[b.council.consensusVerdict];
        if (pa !== pb) return pb - pa;
        return historicalOrder(a.symbol, b.symbol) || b.topCell.score - a.topCell.score;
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

      for (const aid of [4, 8, 13, 15, 20]) {
        const v = winner.council.votes.find((item) => item.agentId === aid);
        if (v) {
          this.pushDebate(
            chrono.windowId,
            chrono.elapsedSec,
            v.agentId,
            `Agent ${String(v.agentId).padStart(2, '0')} · ${v.name}`,
            v.verdict,
            `[${winner.symbol}] ${v.argument}`
          );
        }
      }

      let tradedCount = this.tradesInWindow.get(chrono.windowId) || 0;

      // Strict max-open-positions fill: every council-approved executable market is
      // opened at the saved fixed stake until the saved open-position cap is reached.
      const bridge = this.bridge;
      const entryClock = getChronometerState();
      if (this.settings.mode === 'AUTONOMOUS' && bridge && activeAccount &&
          entryClock.executionGateOpen && entryClock.windowId === chrono.windowId) {
        const openPositionsNow = bridge.getSnapshot().openContracts.length;
        const strictCap = this.settings.maxOpenPositions;
        const slots = computeExecutableSlots(strictCap, openPositionsNow);
        const acctTag = `${activeAccount.isVirtual ? 'Demo' : 'Real'} ${activeAccount.loginid}`;
        const isFreshQuote = (quotedAt?: number) =>
          Boolean(quotedAt) && Date.now() - Number(quotedAt) <= 8000;

        // The universal learning agent is the FINAL arbiter for every live signal
        // whenever its guard toggle is ON. When OFF it is bypassed entirely.
        type Candidate = MarketEvalResult & {
          agentDecision: AgentDecision | null;
          patternScore: number;
          digitEdge: number;
          armWinRate?: number;
          armTrials?: number;
          linucbScore: number;
        };
        const agentEnabled = LEARNING_AGENT.isEnabled();
        const executable: Candidate[] = [];
        for (const m of marketEvaluations) {
          const arbiter = m.council.votes[m.council.votes.length - 1];
          if (
            m.council.consensusVerdict !== 'EXECUTE' ||
            arbiter?.verdict !== 'APPROVE' ||
            !m.topQuote.proposalId ||
            !isFreshQuote(m.topQuote.quotedAt)
          ) {
            continue;
          }
          const patternScore = PATTERN_LAB.getPatternScore(m.symbol, m.topCell.direction);
          const digitEdge = PATTERN_LAB.getDigitEdge(m.symbol);
          const armBucket = Math.floor(chrono.elapsedSec / 10) * 10;
          let topArm: ReturnType<typeof MATRIX_LAB.selectArms>[number] | undefined;
          try {
            topArm = MATRIX_LAB.selectArms(m.symbol, armBucket, 1)[0];
          } catch {
            topArm = undefined;
          }
          const linucbScore = LEARNING_ENGINE.scoreLinUCB(
            `${m.symbol}:${m.topCell.durationVal}${m.topCell.durationUnit}:${m.topCell.direction}`,
            {
              elapsedSec: chrono.elapsedSec,
              volRatio: m.recon.volRatio,
              hurst: m.recon.hurstExponent,
              fptProb: m.topCell.fptSurvivalProb,
              yieldNorm: m.topCell.yieldPct / 100,
            }
          );
          let agentDecision: AgentDecision | null = null;
          if (agentEnabled) {
            agentDecision = LEARNING_AGENT.decide({
              symbol: m.symbol,
              direction: m.topCell.direction,
              barrier: m.topCell.barrier,
              durationSec: m.topCell.durationSecEquiv,
              stake: this.settings.stake,
              ask: m.topCell.askPrice,
              payout: m.topCell.payout,
              breakEven: m.topCell.breakEvenWinProb,
              fptProb: m.topCell.fptSurvivalProb,
              posteriorProb: m.topCell.posteriorSurvivalProb,
              blendedProb: m.topCell.blendedSurvivalProb,
              ev: m.topCell.expectedValuePerDollar,
              kelly: m.topCell.kellyFraction,
              elapsedSec: chrono.elapsedSec,
              volRatio: m.recon.volRatio,
              hurst: m.recon.hurstExponent,
              driftPerSec: m.recon.driftPerSec,
              tickVelocity: m.recon.tickVelocity,
              approvals: m.council.approvals,
              hardVetoes: m.council.hardVetoes,
              weightedSurvivalProb: m.council.weightedSurvivalProb,
              linucbScore,
              councilVerdict: m.council.consensusVerdict,
              armWinRate: topArm?.meanWinRate,
              armTrials: topArm ? topArm.cfTrials + topArm.ptTrials : 0,
              patternScore,
              digitEdge,
            });
            if (!agentDecision.approve) {
              this.pushDebate(
                chrono.windowId,
                chrono.elapsedSec,
                21,
                'Universal Learning Agent · Final Arbiter',
                'VETO',
                `[${m.symbol} ${m.topCell.barrier}] ${agentDecision.rationale}`
              );
              continue;
            }
          }
          executable.push({
            ...m,
            agentDecision,
            patternScore,
            digitEdge,
            armWinRate: topArm?.meanWinRate,
            armTrials: topArm ? topArm.cfTrials + topArm.ptTrials : 0,
            linucbScore,
          });
        }

        if (executable.length > 0 && slots === 0) {
          this.pushDebate(
            chrono.windowId,
            chrono.elapsedSec,
            20,
            'Agent 20 · Position Limit Guard',
            'HOLD',
            `[${acctTag}] ${executable.length} executable position(s) blocked: ${openPositionsNow}/${strictCap} open positions already at the saved strict cap.`
          );
        }

        // Fill every free slot in parallel so each candidate is bought on its own fresh quote.
        const candidates: Candidate[] = [];
        let blockedDuplicates = 0;
        // Quotes are asynchronous: check the latest saved list, not the scan-start list.
        const livePolicy = getMarketPolicy();
        executable.sort((a, b) => historicalOrder(a.symbol, b.symbol, entryClock.elapsedSec) || b.topCell.score - a.topCell.score);
        for (const candidate of executable) {
          if (!canAutoTradeMarket(candidate.topCell.symbol, livePolicy)) continue;
          if (shouldPreferLaterEntry(entriesByMarket.get(candidate.symbol) ?? [], entryClock.elapsedSec,
            (sec) => getChronometerState(entryClock.windowId + sec).executionGateOpen)) continue;
          if (candidates.length >= slots) break;
          if (this.hasOpenPositionFor(candidate.topCell.symbol, candidate.topCell.barrier, candidate.topCell.spot)) {
            blockedDuplicates += 1;
            continue;
          }
          candidates.push(candidate);
        }

        let executed = 0;
        const settlements = await Promise.allSettled(
          candidates.map((candidate) => bridge.buyContract(candidate.topQuote.proposalId, candidate.topQuote.askPrice))
        );
        settlements.forEach((settlement, idx) => {
          const candidate = candidates[idx];
          if (settlement.status === 'fulfilled') {
            const bought = settlement.value;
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
                symbol: candidate.topCell.symbol,
                direction: candidate.topCell.direction,
                barrier: candidate.topCell.barrier,
                barrierLevel:
                  candidate.topCell.direction === 'UPPER'
                    ? candidate.topCell.spot + candidate.topCell.barrierDistance
                    : candidate.topCell.spot - candidate.topCell.barrierDistance,
                durationSec: candidate.topCell.durationSecEquiv,
                stake: this.settings.stake,
                ask: candidate.topCell.askPrice,
                payout: candidate.topCell.payout,
                yieldPct: candidate.topCell.yieldPct,
                breakEven: candidate.topCell.breakEvenWinProb,
                fptProb: candidate.topCell.fptSurvivalProb,
                posteriorProb: candidate.topCell.posteriorSurvivalProb,
                blendedProb: candidate.topCell.blendedSurvivalProb,
                ev: candidate.topCell.expectedValuePerDollar,
                kelly: candidate.topCell.kellyFraction,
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
            this.pushDebate(
              chrono.windowId,
              chrono.elapsedSec,
              20,
              'Agent 20 · Live Deriv Execution',
              'EXECUTED',
              `[${acctTag}] Bought NOTOUCH #${String(bought.contract_id)} on ${candidate.topCell.symbol} (${candidate.topCell.barrier} ${candidate.topCell.durationVal}${candidate.topCell.durationUnit}) with fixed stake ${this.settings.stake.toFixed(2)} ${activeAccount.currency} (buy @ ${String(bought.buy_price)}) · position ${Math.min(openPositionsNow + executed, strictCap)}/${strictCap}.`
            );
          } else {
            this.pushDebate(
              chrono.windowId,
              chrono.elapsedSec,
              20,
              'Agent 20 · Execution Rejected',
              'VETO',
              `[${acctTag}] Deriv rejected buy for ${candidate.topCell.symbol} (${candidate.topCell.barrier}): ${
                settlement.reason instanceof Error ? settlement.reason.message : 'Unknown execution error'
              }`
            );
          }
        });

        if (executed > 0) {
          this.pushDebate(
            chrono.windowId,
            chrono.elapsedSec,
            20,
            'Agent 20 · Position Fill Summary',
            'EXECUTED',
            `[${acctTag}] Opened ${executed} position(s) at ${this.settings.stake.toFixed(2)} ${activeAccount.currency} each (strict cap ${this.settings.maxOpenPositions})${blockedDuplicates > 0 ? ` · ${blockedDuplicates} duplicate market/barrier entr${blockedDuplicates === 1 ? 'y' : 'ies'} skipped` : ''}.`
          );
        }
      }

      this.emitState();
      return this.getSnapshot();
    } catch (err) {
      const chrono = getChronometerState();
      this.pushDebate(
        chrono.windowId,
        chrono.elapsedSec,
        19,
        'System Watchdog',
        'HOLD',
        `Transient scan error (${err instanceof Error ? err.message : 'Network hiccup'}). Loop stays active and retries automatically.`
      );
      this.emitState();
      return this.getSnapshot();
    } finally {
      this.cycleBusy = false;
    }
  }
}

class WarRoomManager {
  private controllers = new Map<string, WarRoomController>();
  private previewController = new WarRoomController(null);

  public getController(sessionId?: string | null, bridge?: DerivSessionBridge): WarRoomController {
    if (!sessionId || !bridge) {
      return this.previewController;
    }
    let ctrl = this.controllers.get(sessionId);
    if (!ctrl) {
      ctrl = new WarRoomController(bridge);
      this.controllers.set(sessionId, ctrl);
    }
    return ctrl;
  }

  public reloadPersistedStrictSettings(): void {
    this.previewController.reloadStrictSettings();
    for (const ctrl of this.controllers.values()) {
      ctrl.reloadStrictSettings();
    }
  }
}

export const WAR_ROOM_MANAGER = new WarRoomManager();
