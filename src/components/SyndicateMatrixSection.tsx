import { useEffect, useState } from 'react';
import { Activity, Cpu, Play, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import {
  AgentVote,
  ChronometerState,
  DEFAULT_WINDOW_TOGGLES,
  LearningStateSummary,
  MatrixCellEvaluation,
  ReconSummary,
  WindowToggleConfig,
} from '../types/syndicate';
import { WindowTogglesBar, extractWindowToggles } from './WindowTogglesBar';

interface SyndicateMatrixSectionProps {
  sessionId: string | null;
  windowToggles?: WindowToggleConfig;
  onUpdateWindowToggles?: (patch: Partial<WindowToggleConfig>) => Promise<void> | void;
}

export function SyndicateMatrixSection({
  sessionId,
  windowToggles = DEFAULT_WINDOW_TOGGLES,
  onUpdateWindowToggles,
}: SyndicateMatrixSectionProps) {
  const [symbol, setSymbol] = useState('R_100');
  const [stake, setStake] = useState('10');
  const [toggleBusy, setToggleBusy] = useState(false);
  const [chrono, setChrono] = useState<ChronometerState | null>(null);
  const [recon, setRecon] = useState<ReconSummary | null>(null);
  const [cells, setCells] = useState<MatrixCellEvaluation[]>([]);
  const [selectedCell, setSelectedCell] = useState<MatrixCellEvaluation | null>(null);
  const [votes, setVotes] = useState<AgentVote[]>([]);
  const [consensus, setConsensus] = useState<{
    verdict: string;
    approvals: number;
    hardVetoes: number;
    weightedSurvivalProb: number;
  } | null>(null);
  const [learning, setLearning] = useState<LearningStateSummary | null>(null);
  const [busyMatrix, setBusyMatrix] = useState(false);
  const [busyAgents, setBusyAgents] = useState(false);
  const [busyReplay, setBusyReplay] = useState(false);
  const [subBusy, setSubBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const refreshChronoAndLearning = async () => {
    try {
      const headers: Record<string, string> = {};
      if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
      const results = await Promise.allSettled([
        fetch(`/api/matrix/chronometer?symbol=${encodeURIComponent(symbol)}`, { headers }),
        fetch('/api/learning/state'),
      ]);
      const cRes = results[0]?.status === 'fulfilled' ? results[0].value : null;
      const lRes = results[1]?.status === 'fulfilled' ? results[1].value : null;
      if (cRes?.ok) {
        const cData = (await cRes.json()) as { chrono: ChronometerState; recon: ReconSummary };
        setChrono(cData.chrono);
        setRecon(cData.recon);
      }
      if (lRes?.ok) {
        setLearning((await lRes.json()) as LearningStateSummary);
      }
    } catch {
      // Transient network hiccup; next interval retries cleanly
    }
  };

  const toggleSig = JSON.stringify(windowToggles);

  useEffect(() => {
    void refreshChronoAndLearning();
    const timer = setInterval(() => {
      if (!document.hidden) {
        void refreshChronoAndLearning();
      }
    }, 3000);
    return () => clearInterval(timer);
  }, [symbol, sessionId, toggleSig]);

  const handleSubscribeTicks = async () => {
    if (!sessionId) {
      setStatusMsg('Connect your Deriv account in Deriv Bridge first to stream live market ticks.');
      return;
    }
    setSubBusy(true);
    setStatusMsg(null);
    try {
      const res = await fetch('/api/deriv/ticks/subscribe', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionId}`,
        },
        body: JSON.stringify({ symbol }),
      });
      const data = (await res.json()) as { subscribed?: string; error?: string };
      if (!res.ok) throw new Error(data.error || 'Tick subscription failed.');
      setStatusMsg(`Subscribed live Deriv tick stream for ${data.subscribed} into SQLite + ReconTracker.`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Subscription error.');
    } finally {
      setSubBusy(false);
    }
  };

  const handleEvaluateMatrix = async () => {
    setBusyMatrix(true);
    setStatusMsg(null);
    try {
      const spot = recon && recon.currentPrice > 0 ? recon.currentPrice : 1500;
      const stakeNum = Number(stake) || 10;
      let quotesPayload: {
        barrier: string;
        duration: number;
        durationUnit: string;
        spot: number;
        askPrice: number;
        payout: number;
      }[] = [];

      const activeToggles = extractWindowToggles(
        chrono?.windowToggles ?? windowToggles,
        Boolean(chrono?.full5mEnabled ?? windowToggles.allowFull5mWindow)
      );

      if (sessionId) {
        const spotAnchor = spot > 0 ? spot : 1500;
        const pctPair = (pct: number) => [
          `+${(spotAnchor * pct).toFixed(2)}`,
          `-${(spotAnchor * pct).toFixed(2)}`,
        ];
        const pairs: { barrier: string; duration: number; durationUnit: string }[] = [];
        if (activeToggles.allowLast3mWindow || activeToggles.allowFull5mWindow) {
          for (const b of pctPair(0.0018)) pairs.push({ barrier: b, duration: 2, durationUnit: 'm' });
          for (const b of pctPair(0.0024)) pairs.push({ barrier: b, duration: 3, durationUnit: 'm' });
        }
        if (activeToggles.allowFull5mWindow) {
          for (const b of pctPair(0.0031)) pairs.push({ barrier: b, duration: 5, durationUnit: 'm' });
        }
        if (activeToggles.allow15mWindow) {
          for (const b of pctPair(0.0052)) pairs.push({ barrier: b, duration: 15, durationUnit: 'm' });
        }
        if (activeToggles.allow30mWindow) {
          for (const b of pctPair(0.0074)) pairs.push({ barrier: b, duration: 30, durationUnit: 'm' });
        }
        if (activeToggles.allow1hWindow) {
          for (const b of pctPair(0.0105)) pairs.push({ barrier: b, duration: 60, durationUnit: 'm' });
        }
        if (activeToggles.allow4hWindow) {
          for (const b of pctPair(0.021)) pairs.push({ barrier: b, duration: 240, durationUnit: 'm' });
        }

        const pRes = await fetch('/api/deriv/proposals', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${sessionId}`,
          },
          body: JSON.stringify({
            symbol,
            stake: stakeNum,
            pairs: pairs.slice(0, 12),
          }),
        });
        if (pRes.ok) {
          const pData = (await pRes.json()) as {
            quotes: {
              barrier: string;
              duration: number;
              durationUnit: string;
              spot: number;
              askPrice: number;
              payout: number;
              error?: string;
            }[];
          };
          quotesPayload = pData.quotes.filter((q) => !q.error && q.askPrice > 0);
        }
      }

      // If no live Deriv session yet, evaluate a calibrated structural preview grid against enabled windows
      if (quotesPayload.length === 0) {
        if (activeToggles.allowLast3mWindow || activeToggles.allowFull5mWindow) {
          quotesPayload.push(
            { barrier: '+2.2', duration: 2, durationUnit: 'm', spot, askPrice: stakeNum, payout: stakeNum * 1.24 },
            { barrier: '-2.2', duration: 2, durationUnit: 'm', spot, askPrice: stakeNum, payout: stakeNum * 1.23 },
            { barrier: '+3.0', duration: 2, durationUnit: 'm', spot, askPrice: stakeNum, payout: stakeNum * 1.15 },
            { barrier: '-3.0', duration: 2, durationUnit: 'm', spot, askPrice: stakeNum, payout: stakeNum * 1.15 },
            { barrier: '+3.8', duration: 3, durationUnit: 'm', spot, askPrice: stakeNum, payout: stakeNum * 1.19 },
            { barrier: '-3.8', duration: 3, durationUnit: 'm', spot, askPrice: stakeNum, payout: stakeNum * 1.18 }
          );
        }
        if (activeToggles.allowFull5mWindow) {
          quotesPayload.push(
            { barrier: '+4.5', duration: 5, durationUnit: 'm', spot, askPrice: stakeNum, payout: stakeNum * 1.27 },
            { barrier: '-4.5', duration: 5, durationUnit: 'm', spot, askPrice: stakeNum, payout: stakeNum * 1.26 }
          );
        }
        if (activeToggles.allow15mWindow) {
          quotesPayload.push(
            { barrier: '+7.8', duration: 15, durationUnit: 'm', spot, askPrice: stakeNum, payout: stakeNum * 1.26 },
            { barrier: '-7.8', duration: 15, durationUnit: 'm', spot, askPrice: stakeNum, payout: stakeNum * 1.25 }
          );
        }
        if (activeToggles.allow30mWindow) {
          quotesPayload.push(
            { barrier: '+11.0', duration: 30, durationUnit: 'm', spot, askPrice: stakeNum, payout: stakeNum * 1.24 },
            { barrier: '-11.0', duration: 30, durationUnit: 'm', spot, askPrice: stakeNum, payout: stakeNum * 1.23 }
          );
        }
        if (activeToggles.allow1hWindow) {
          quotesPayload.push(
            { barrier: '+15.6', duration: 60, durationUnit: 'm', spot, askPrice: stakeNum, payout: stakeNum * 1.22 },
            { barrier: '-15.6', duration: 60, durationUnit: 'm', spot, askPrice: stakeNum, payout: stakeNum * 1.21 }
          );
        }
        if (activeToggles.allow4hWindow) {
          quotesPayload.push(
            { barrier: '+31.0', duration: 240, durationUnit: 'm', spot, askPrice: stakeNum, payout: stakeNum * 1.20 },
            { barrier: '-31.0', duration: 240, durationUnit: 'm', spot, askPrice: stakeNum, payout: stakeNum * 1.19 }
          );
        }
      }

      const evalHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
      if (sessionId) evalHeaders.Authorization = `Bearer ${sessionId}`;
      const res = await fetch('/api/matrix/evaluate', {
        method: 'POST',
        headers: evalHeaders,
        body: JSON.stringify({ symbol, quotes: quotesPayload, windowToggles: activeToggles }),
      });
      const data = (await res.json()) as {
        chrono: ChronometerState;
        recon: ReconSummary;
        cells: MatrixCellEvaluation[];
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || 'Matrix evaluation failed.');
      setChrono(data.chrono);
      setRecon(data.recon);
      setCells(data.cells);
      if (data.cells.length > 0) {
        setSelectedCell(data.cells[0]);
      }
      void refreshChronoAndLearning();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Matrix error.');
    } finally {
      setBusyMatrix(false);
    }
  };

  const handleEvaluate20Agents = async (cellOverride?: MatrixCellEvaluation) => {
    const targetCell = cellOverride || selectedCell;
    if (!targetCell) return;
    setSelectedCell(targetCell);
    setBusyAgents(true);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
      const activeToggles = extractWindowToggles(
        chrono?.windowToggles ?? windowToggles,
        Boolean(chrono?.full5mEnabled ?? windowToggles.allowFull5mWindow)
      );
      const res = await fetch('/api/agents/evaluate', {
        method: 'POST',
        headers,
        body: JSON.stringify({ cell: targetCell, stake: Number(stake) || 10, windowToggles: activeToggles }),
      });
      const data = (await res.json()) as {
        votes: AgentVote[];
        consensusVerdict: string;
        approvals: number;
        hardVetoes: number;
        weightedSurvivalProb: number;
      };
      if (res.ok) {
        setVotes(data.votes);
        setConsensus({
          verdict: data.consensusVerdict,
          approvals: data.approvals,
          hardVetoes: data.hardVetoes,
          weightedSurvivalProb: data.weightedSurvivalProb,
        });
      }
    } finally {
      setBusyAgents(false);
    }
  };

  const handleRunReplay = async () => {
    setBusyReplay(true);
    try {
      const res = await fetch('/api/learning/replay', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ windowId: chrono?.windowId, symbol }),
      });
      const data = (await res.json()) as {
        replay: { lesson: string };
        state: LearningStateSummary;
      };
      if (res.ok) {
        setLearning(data.state);
        setStatusMsg(data.replay.lesson);
      }
    } finally {
      setBusyReplay(false);
    }
  };

  return (
    <div className="space-y-8">
      {/* Phase 2 Control Strip */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
          <div>
            <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Phases 2 & 3 Live Engine · Config Matrix Tensor · SQLite Counterfactual Replay · 20 Agents
            </p>
            <h2 className="text-xl font-semibold text-slate-900 dark:text-slate-50">
              {windowToggles.allowFull5mWindow ||
              windowToggles.allow15mWindow ||
              windowToggles.allow30mWindow ||
              windowToggles.allow1hWindow ||
              windowToggles.allow4hWindow
                ? 'Multi-Window & All-Horizon Matrix & 20-Agent Bench'
                : 'Last-3-Minutes Matrix & 20-Agent Evaluation Bench'}
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={symbol}
              onChange={(e) => setSymbol(e.target.value)}
              className="w-28 px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
              aria-label="Symbol"
            />
            <input
              type="number"
              value={stake}
              onChange={(e) => setStake(e.target.value)}
              className="w-20 px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
              aria-label="Stake"
            />
            <button
              type="button"
              onClick={() => void handleSubscribeTicks()}
              disabled={subBusy}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
            >
              <Activity className="w-3.5 h-3.5" />
              {subBusy ? 'Subscribing...' : 'Stream Live Ticks'}
            </button>
            <button
              type="button"
              onClick={() => void handleEvaluateMatrix()}
              disabled={busyMatrix}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white cursor-pointer whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5" />
              {busyMatrix ? 'Computing Matrix...' : 'Evaluate Config Matrix'}
            </button>
          </div>
        </div>

        {onUpdateWindowToggles && (
          <WindowTogglesBar
            compact
            toggles={windowToggles}
            busy={toggleBusy || busyMatrix}
            onChange={async (patch) => {
              setToggleBusy(true);
              try {
                await onUpdateWindowToggles(patch);
                void refreshChronoAndLearning();
              } catch (err) {
                setStatusMsg(err instanceof Error ? err.message : 'Failed to update windows.');
              } finally {
                setToggleBusy(false);
              }
            }}
          />
        )}

        {statusMsg && (
          <div className="border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 rounded-lg px-4 py-2.5 text-xs text-slate-700 dark:text-slate-200">
            {statusMsg}
          </div>
        )}

        {/* Recon & Chronometer Telemetry Row */}
        <div className="grid grid-cols-2 md:grid-cols-5 gap-4 text-xs">
          <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-3.5 space-y-1">
            <div className="text-slate-500 dark:text-slate-400">Window Phase</div>
            <div className={`font-semibold ${chrono?.executionGateOpen ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}`}>
              {chrono ? chrono.phase : 'Loading...'}
            </div>
            <div className="font-mono tabular-nums text-slate-500">
              t={chrono?.elapsedSec ?? 0}s · T={chrono?.remainingSec ?? 300}s
            </div>
          </div>

          <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-3.5 space-y-1">
            <div className="text-slate-500 dark:text-slate-400">Min 0–2 Recon Range</div>
            <div className="font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-50">
              {recon && recon.reconHigh > 0 ? `${recon.reconLow.toFixed(2)} – ${recon.reconHigh.toFixed(2)}` : 'No Ticks Yet'}
            </div>
            <div className="font-mono tabular-nums text-slate-500">
              {recon?.tickCount ?? 0} ticks recorded
            </div>
          </div>

          <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-3.5 space-y-1">
            <div className="text-slate-500 dark:text-slate-400">Vol Ratio & Hurst</div>
            <div className="font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-50">
              {(recon?.volRatio ?? 1).toFixed(2)}x · H={(recon?.hurstExponent ?? 0.5).toFixed(2)}
            </div>
            <div className="font-mono tabular-nums text-slate-500">
              Vel={(recon?.tickVelocity ?? 0).toFixed(4)}/s
            </div>
          </div>

          <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-3.5 space-y-1">
            <div className="text-slate-500 dark:text-slate-400">SQLite Archive</div>
            <div className="font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-50">
              {learning?.counts.ticks ?? 0} ticks · {learning?.counts.matrixSnapshots ?? 0} cells
            </div>
            <div className="font-mono tabular-nums text-slate-500">
              {learning?.counts.postMortems ?? 0} autopsies
            </div>
          </div>

          <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-3.5 flex flex-col justify-between">
            <div className="text-slate-500 dark:text-slate-400">Counterfactual Engine</div>
            <button
              type="button"
              onClick={() => void handleRunReplay()}
              disabled={busyReplay}
              className="mt-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <RefreshCw className={`w-3 h-3 ${busyReplay ? 'animate-spin' : ''}`} />
              Run Shadow Replay
            </button>
          </div>
        </div>
      </section>

      {/* Ranked Matrix Cells Table */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div>
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Config Matrix Tensor Evaluation (FPT + Beta Posterior + EV + Kelly)
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Click any matrix cell to convene all 20 specialized NOTOUCH agents
            </p>
          </div>
          {selectedCell && (
            <button
              type="button"
              onClick={() => void handleEvaluate20Agents(selectedCell)}
              disabled={busyAgents}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 cursor-pointer whitespace-nowrap"
            >
              <Cpu className="w-3.5 h-3.5" />
              {busyAgents ? 'Convening 20 Agents...' : 'Convene 20 Agents on Top Cell'}
            </button>
          )}
        </div>

        {cells.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/40 text-slate-500 dark:text-slate-400">
                  <th className="py-2.5 px-3">Barrier</th>
                  <th className="py-2.5 px-3">Duration</th>
                  <th className="py-2.5 px-3">Archetype</th>
                  <th className="py-2.5 px-3 text-right">Yield %</th>
                  <th className="py-2.5 px-3 text-right">Break-Even</th>
                  <th className="py-2.5 px-3 text-right">FPT P(Surv)</th>
                  <th className="py-2.5 px-3 text-right">Blended P</th>
                  <th className="py-2.5 px-3 text-right">Net EV/$</th>
                  <th className="py-2.5 px-3 text-right">Kelly %</th>
                  <th className="py-2.5 px-3 text-right">Council</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {cells.map((c, idx) => (
                  <tr key={`${c.barrier}-${c.durationVal}-${idx}`} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="py-2.5 px-3 font-mono font-semibold">
                      {c.barrier} ({c.direction})
                    </td>
                    <td className="py-2.5 px-3 font-mono">
                      {c.durationVal}
                      {c.durationUnit}
                    </td>
                    <td className="py-2.5 px-3 text-slate-600 dark:text-slate-300">{c.archetypeTag}</td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">+{c.yieldPct.toFixed(2)}%</td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      {(c.breakEvenWinProb * 100).toFixed(2)}%
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      {(c.fptSurvivalProb * 100).toFixed(2)}%
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold">
                      {(c.blendedSurvivalProb * 100).toFixed(2)}%
                    </td>
                    <td
                      className={`py-2.5 px-3 text-right font-mono tabular-nums font-semibold ${
                        c.expectedValuePerDollar >= 0.03
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-amber-600 dark:text-amber-400'
                      }`}
                    >
                      {c.expectedValuePerDollar >= 0 ? '+' : ''}
                      {(c.expectedValuePerDollar * 100).toFixed(2)}%
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      {(c.kellyFraction * 100).toFixed(2)}%
                    </td>
                    <td className="py-2.5 px-3 text-right">
                      <button
                        type="button"
                        onClick={() => void handleEvaluate20Agents(c)}
                        className="px-2.5 py-1 text-xs font-medium rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
                      >
                        Vote 20
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
            Click Evaluate Config Matrix above to price NOTOUCH barriers, compute First-Passage Time survival probabilities, and rank positive-EV cells.
          </div>
        )}
      </section>

      {/* All 20 Specialized Agents Live Voting Grid */}
      {votes.length > 0 && consensus && (
        <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                20-Agent Syndicate Consensus Vote ({selectedCell?.symbol} · {selectedCell?.barrier} ·{' '}
                {selectedCell?.durationVal}
                {selectedCell?.durationUnit})
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {consensus.approvals}/19 Approvals · {consensus.hardVetoes} Hard Vetoes · Hedge-Weighted P(Surv) ={' '}
                {(consensus.weightedSurvivalProb * 100).toFixed(2)}%
              </p>
            </div>
            <div
              className={`inline-flex items-center gap-1.5 text-sm font-semibold ${
                consensus.verdict === 'EXECUTE'
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : consensus.verdict === 'VETO'
                    ? 'text-rose-600 dark:text-rose-400'
                    : 'text-amber-600 dark:text-amber-400'
              }`}
            >
              {consensus.verdict === 'EXECUTE' ? (
                <ShieldCheck className="w-4 h-4" />
              ) : (
                <ShieldAlert className="w-4 h-4" />
              )}
              Arbiter Verdict: {consensus.verdict}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {votes.map((v) => (
              <div
                key={v.agentId}
                className="border border-slate-200 dark:border-slate-800 rounded-lg p-3.5 space-y-1.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                    {String(v.agentId).padStart(2, '0')}. {v.name}
                  </span>
                  <span
                    className={`font-mono font-semibold ${
                      v.verdict === 'APPROVE'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : v.verdict === 'VETO'
                          ? 'text-rose-600 dark:text-rose-400'
                          : 'text-amber-600 dark:text-amber-400'
                    }`}
                  >
                    {v.verdict}
                  </span>
                </div>
                <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                  {v.specialty} · P(Surv)={(v.survivalProb * 100).toFixed(1)}% · HedgeWt={(v.credibilityWeight * 100).toFixed(2)}%
                </div>
                <p className="text-slate-600 dark:text-slate-300 leading-relaxed">{v.argument}</p>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
