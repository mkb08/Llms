import { DerivSessionBridge } from './derivService.ts';
import { DATA_COLLECTOR } from './dataCollector.ts';
import { LEARNING_ENGINE } from './selfLearningEngine.ts';
import { evaluateAll20Agents, AgentVote } from './agentsNotouch.ts';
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
  stake: number;
  mode: WarRoomMode;
  maxTradesPerWindow: number;
  takeProfitRatio: number;
  rescueDistanceRatio: number;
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
  settings: WarRoomSettings;
  chrono: ChronometerState;
  recon: ReconSummary;
  latestMatrix: MatrixCellEvaluation[];
  latestVotes: AgentVote[];
  debateLog: DebateMessage[];
  tradesInCurrentWindow: number;
}

export class WarRoomController {
  private readonly bridge: DerivSessionBridge | null;
  private settings: WarRoomSettings = {
    symbol: 'R_100',
    stake: 10,
    mode: 'STANDBY',
    maxTradesPerWindow: 1,
    takeProfitRatio: 0.14,
    rescueDistanceRatio: 0.2,
  };
  private timer: NodeJS.Timeout | null = null;
  private cycleBusy = false;
  private latestMatrix: MatrixCellEvaluation[] = [];
  private latestVotes: AgentVote[] = [];
  private debateLog: DebateMessage[] = [];
  private tradesInWindow = new Map<number, number>();
  private initialDistances = new Map<number, number>();
  private sellingInFlight = new Set<number>();
  private lastReconBeatWindow = -1;
  private subscribers = new Set<(state: WarRoomStateSnapshot) => void>();

  constructor(bridge: DerivSessionBridge | null) {
    this.bridge = bridge;
    if (this.bridge) {
      this.bridge.subscribeListener((ev) => {
        if (ev.type === 'proposal_open_contract' && ev.data && typeof ev.data === 'object') {
          void this.handleOpenContractTick(ev.data as Record<string, unknown>);
        }
      });
    }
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

  public getSnapshot(): WarRoomStateSnapshot {
    const chrono = getChronometerState();
    const recon = RECON_TRACKER.summarize(this.settings.symbol, chrono.windowId);
    return {
      running: this.timer !== null,
      settings: { ...this.settings },
      chrono,
      recon,
      latestMatrix: this.latestMatrix,
      latestVotes: this.latestVotes,
      debateLog: this.debateLog.slice(0, 60),
      tradesInCurrentWindow: this.tradesInWindow.get(chrono.windowId) || 0,
    };
  }

  public updateSettings(next: Partial<WarRoomSettings>): WarRoomStateSnapshot {
    if (typeof next.symbol === 'string' && /^[A-Za-z0-9_.-]{2,32}$/.test(next.symbol.trim())) {
      this.settings.symbol = next.symbol.trim();
    }
    if (typeof next.stake === 'number' && !Number.isNaN(next.stake) && next.stake >= 0.35 && next.stake <= 50000) {
      this.settings.stake = next.stake;
    }
    if (next.mode === 'STANDBY' || next.mode === 'SHADOW' || next.mode === 'AUTONOMOUS') {
      this.settings.mode = next.mode;
    }
    if (typeof next.takeProfitRatio === 'number' && next.takeProfitRatio >= 0.03 && next.takeProfitRatio <= 0.95) {
      this.settings.takeProfitRatio = next.takeProfitRatio;
    }
    if (typeof next.rescueDistanceRatio === 'number' && next.rescueDistanceRatio >= 0.05 && next.rescueDistanceRatio <= 0.6) {
      this.settings.rescueDistanceRatio = next.rescueDistanceRatio;
    }

    if (this.settings.mode === 'STANDBY') {
      this.stopLoop();
    } else {
      this.startLoop();
      if (this.bridge) {
        void this.bridge.subscribeTicks(this.settings.symbol).catch(() => {});
      }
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
    }, 4000);
    void this.runSingleCycle(false);
  }

  public stopLoop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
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

  public async runSingleCycle(forcePreview = false): Promise<WarRoomStateSnapshot> {
    if (this.cycleBusy) return this.getSnapshot();
    this.cycleBusy = true;
    try {
      const chrono = getChronometerState();
      const sym = this.settings.symbol;
      const recon = RECON_TRACKER.summarize(sym, chrono.windowId);

      if (!chrono.executionGateOpen && !forcePreview) {
        if (this.lastReconBeatWindow !== chrono.windowId) {
          this.lastReconBeatWindow = chrono.windowId;
          this.pushDebate(
            chrono.windowId,
            chrono.elapsedSec,
            1,
            'Agent 01 · Window Chronometrist',
            'RECON_LOCK',
            `Min 0–2 Reconnaissance active for ${sym}. Execution gate opens at t=120s (${Math.max(0, Math.round(120 - chrono.elapsedSec))}s remaining).`
          );
          this.emitState();
        }
        return this.getSnapshot();
      }

      const snap = this.bridge?.getSnapshot();
      let rawQuotes: {
        proposalId: string;
        barrier: string;
        duration: number;
        durationUnit: string;
        spot: number;
        askPrice: number;
        payout: number;
      }[] = [];

      if (this.bridge && snap?.connected && snap.activeLoginid) {
        const alignedSec = Math.max(30, Math.min(180, Math.floor(chrono.remainingSec)));
        const quotes = await this.bridge.priceProposalMatrix({
          symbol: sym,
          stake: this.settings.stake,
          barriers: ['+2.2', '-2.2', '+3.0', '-3.0'],
          durations: [
            { duration: 2, durationUnit: 'm' },
            { duration: alignedSec, durationUnit: 's' },
          ],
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
          }));
      }

      if (rawQuotes.length === 0 && forcePreview) {
        const spot = recon.currentPrice > 0 ? recon.currentPrice : 1500;
        const st = this.settings.stake;
        rawQuotes = [
          { proposalId: '', barrier: '+2.2', duration: 2, durationUnit: 'm', spot, askPrice: st, payout: st * 1.24 },
          { proposalId: '', barrier: '-2.2', duration: 2, durationUnit: 'm', spot, askPrice: st, payout: st * 1.23 },
          { proposalId: '', barrier: '+3.0', duration: 2, durationUnit: 'm', spot, askPrice: st, payout: st * 1.15 },
          { proposalId: '', barrier: '-3.0', duration: 2, durationUnit: 'm', spot, askPrice: st, payout: st * 1.15 },
        ];
      }

      if (rawQuotes.length === 0) {
        return this.getSnapshot();
      }

      const evaluated = rawQuotes
        .map((q) => {
          const direction = q.barrier.startsWith('+') ? 'UPPER' : 'LOWER';
          const bucket = LEARNING_ENGINE.buildBucketKey(sym, chrono.elapsedSec, direction, recon.volRatio);
          const post = LEARNING_ENGINE.getPosterior(bucket);
          const cell = evaluateMatrixCell({
            chrono,
            recon,
            symbol: sym,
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
              volRatio: recon.volRatio,
              hurst: recon.hurstExponent,
              fptProb: cell.fptSurvivalProb,
              yieldNorm: cell.yieldPct / 100,
            },
          });
          return { cell, quote: q };
        })
        .sort((a, b) => b.cell.score - a.cell.score);

      this.latestMatrix = evaluated.map((e) => e.cell);
      const top = evaluated[0];

      const council = evaluateAll20Agents({
        chrono,
        recon,
        cell: top.cell,
        wsPingMs: snap?.latencyMs ?? 45,
        oauthValid: Boolean(snap?.connected && snap.activeLoginid),
        accountBalance: snap?.activeAccount?.balance ?? 0,
        stake: this.settings.stake,
      });

      this.latestVotes = council.votes;
      const arbiter = council.votes[council.votes.length - 1];

      // Log key specialist voices + Arbiter in live debate stream
      for (const aid of [4, 8, 13, 15, 20]) {
        const v = council.votes.find((item) => item.agentId === aid);
        if (v) {
          this.pushDebate(
            chrono.windowId,
            chrono.elapsedSec,
            v.agentId,
            `Agent ${String(v.agentId).padStart(2, '0')} · ${v.name}`,
            v.verdict,
            v.argument
          );
        }
      }

      const tradedCount = this.tradesInWindow.get(chrono.windowId) || 0;
      if (
        this.settings.mode === 'AUTONOMOUS' &&
        this.bridge &&
        arbiter.verdict === 'APPROVE' &&
        top.quote.proposalId &&
        tradedCount < this.settings.maxTradesPerWindow
      ) {
        const bought = await this.bridge.buyContract(top.quote.proposalId, top.quote.askPrice);
        this.tradesInWindow.set(chrono.windowId, tradedCount + 1);
        this.pushDebate(
          chrono.windowId,
          chrono.elapsedSec,
          20,
          'Agent 20 · Live Deriv Execution',
          'EXECUTED',
          `Bought NOTOUCH #${String(bought.contract_id)} on ${top.cell.symbol} (${top.cell.barrier} ${top.cell.durationVal}${top.cell.durationUnit}) @ ${String(bought.buy_price)}.`
        );
      }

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
}

export const WAR_ROOM_MANAGER = new WarRoomManager();
