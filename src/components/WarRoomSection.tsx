import { useEffect, useState } from 'react';
import { Activity, Play, ShieldAlert, ShieldCheck, Square } from 'lucide-react';
import {
  DerivSessionSnapshot,
  LearningStateSummary,
  WarRoomMode,
  WarRoomStateSnapshot,
} from '../types/syndicate';

interface WarRoomSectionProps {
  sessionId: string | null;
  derivSnapshot: DerivSessionSnapshot | null;
  liveWarRoomState: WarRoomStateSnapshot | null;
}

export function WarRoomSection({
  sessionId,
  derivSnapshot,
  liveWarRoomState,
}: WarRoomSectionProps) {
  const [state, setState] = useState<WarRoomStateSnapshot | null>(liveWarRoomState);
  const [learning, setLearning] = useState<LearningStateSummary | null>(null);
  const [symbol, setSymbol] = useState('R_100');
  const [stake, setStake] = useState('10');
  const [tpPct, setTpPct] = useState('14');
  const [rescuePct, setRescuePct] = useState('20');
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  useEffect(() => {
    if (liveWarRoomState) {
      setState(liveWarRoomState);
    }
  }, [liveWarRoomState]);

  const fetchAll = async () => {
    const headers: Record<string, string> = {};
    if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
    const [wRes, lRes] = await Promise.all([
      fetch('/api/war-room/state', { headers }),
      fetch('/api/learning/state'),
    ]);
    if (wRes.ok) {
      const wData = (await wRes.json()) as WarRoomStateSnapshot;
      setState(wData);
    }
    if (lRes.ok) {
      setLearning((await lRes.json()) as LearningStateSummary);
    }
  };

  useEffect(() => {
    void fetchAll();
    const timer = setInterval(() => {
      void fetchAll();
    }, 3000);
    return () => clearInterval(timer);
  }, [sessionId]);

  const updateMode = async (mode: WarRoomMode) => {
    setBusy(true);
    setErrMsg(null);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
      const res = await fetch('/api/war-room/config', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          symbol,
          stake: Number(stake) || 10,
          mode,
          takeProfitRatio: (Number(tpPct) || 14) / 100,
          rescueDistanceRatio: (Number(rescuePct) || 20) / 100,
        }),
      });
      const data = (await res.json()) as WarRoomStateSnapshot & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Failed to update War Room mode.');
      setState(data);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Mode update failed.');
    } finally {
      setBusy(false);
    }
  };

  const runPulse = async () => {
    setBusy(true);
    setErrMsg(null);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
      const res = await fetch('/api/war-room/pulse', { method: 'POST', headers });
      const data = (await res.json()) as WarRoomStateSnapshot & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Pulse failed.');
      setState(data);
      void fetchAll();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Pulse error.');
    } finally {
      setBusy(false);
    }
  };

  const mode = state?.settings.mode ?? 'STANDBY';
  const chrono = state?.chrono;

  return (
    <div className="space-y-8">
      {/* War Room Command & Autonomous Mode Switcher */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
          <div>
            <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Phase 4 Live War Room · 20-Agent Consensus Engine · Agent 16 Best-Way-Out Guardian
            </p>
            <h2 className="text-xl font-semibold text-slate-900 dark:text-slate-50">
              Autonomous NOTOUCH Sniper & Shadow Research War Room
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {(['STANDBY', 'SHADOW', 'AUTONOMOUS'] as WarRoomMode[]).map((m) => (
              <button
                key={m}
                type="button"
                disabled={busy}
                onClick={() => void updateMode(m)}
                className={`px-3.5 py-2 text-xs font-semibold rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
                  mode === m
                    ? m === 'AUTONOMOUS'
                      ? 'bg-emerald-600 text-white'
                      : m === 'SHADOW'
                        ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-950'
                        : 'bg-slate-700 text-white'
                    : 'border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                {m === 'STANDBY' ? 'Standby' : m === 'SHADOW' ? 'Shadow Research' : 'Autonomous Sniper'}
              </button>
            ))}
            <button
              type="button"
              disabled={busy}
              onClick={() => void runPulse()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5" /> Pulse 20-Agent Debate
            </button>
          </div>
        </div>

        {/* Parameters Row */}
        <div className="grid grid-cols-2 md:grid-cols-6 gap-3 text-xs items-end">
          <label className="space-y-1">
            <span className="text-slate-600 dark:text-slate-300">Watched Symbol</span>
            <input
              type="text"
              value={symbol}
              onChange={(e) => setSymbol(e.target.value)}
              className="w-full px-2.5 py-1.5 font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
            />
          </label>
          <label className="space-y-1">
            <span className="text-slate-600 dark:text-slate-300">Stake</span>
            <input
              type="number"
              value={stake}
              onChange={(e) => setStake(e.target.value)}
              className="w-full px-2.5 py-1.5 font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
            />
          </label>
          <label className="space-y-1">
            <span className="text-slate-600 dark:text-slate-300">Agent 16 TP Lock (%)</span>
            <input
              type="number"
              value={tpPct}
              onChange={(e) => setTpPct(e.target.value)}
              className="w-full px-2.5 py-1.5 font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
            />
          </label>
          <label className="space-y-1">
            <span className="text-slate-600 dark:text-slate-300">Agent 16 Rescue (%)</span>
            <input
              type="number"
              value={rescuePct}
              onChange={(e) => setRescuePct(e.target.value)}
              className="w-full px-2.5 py-1.5 font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
            />
          </label>
          <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-2.5">
            <div className="text-slate-500 dark:text-slate-400">Cycle Gate</div>
            <div className={`font-mono font-semibold ${chrono?.executionGateOpen ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}`}>
              {chrono?.executionGateOpen ? 'LAST-3M OPEN' : 'RECON LOCKED'} ({chrono?.elapsedSec ?? 0}s)
            </div>
          </div>
          <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-2.5">
            <div className="text-slate-500 dark:text-slate-400">Deriv Account</div>
            <div className="font-mono font-semibold truncate">
              {derivSnapshot?.activeAccount
                ? `${derivSnapshot.activeAccount.loginid} · ${derivSnapshot.activeAccount.balance.toFixed(2)}`
                : 'Preview Mode'}
            </div>
          </div>
        </div>

        {errMsg && (
          <div className="border border-rose-300 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 rounded-lg px-4 py-2.5 text-xs">
            {errMsg}
          </div>
        )}
      </section>

      {/* Live Config Matrix Heatmap & Live 20-Agent Debate Stream */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        {/* Matrix Heatmap */}
        <div className="lg:col-span-6 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Live Config Matrix Heatmap
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Barrier offsets × Durations ranked by FPT survival & net Expected Value
              </p>
            </div>
            <Activity className="w-4 h-4 text-slate-400" />
          </div>

          {state && state.latestMatrix.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {state.latestMatrix.map((c, idx) => {
                const positiveEv = c.expectedValuePerDollar >= 0.03;
                return (
                  <div
                    key={`${c.barrier}-${c.durationVal}-${idx}`}
                    className={`border rounded-lg p-3.5 text-xs space-y-1.5 ${
                      positiveEv
                        ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50/40 dark:bg-emerald-950/20'
                        : 'border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/40'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                        {c.barrier} · {c.durationVal}
                        {c.durationUnit}
                      </span>
                      <span
                        className={`font-mono font-semibold tabular-nums ${
                          positiveEv ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'
                        }`}
                      >
                        EV {c.expectedValuePerDollar >= 0 ? '+' : ''}
                        {(c.expectedValuePerDollar * 100).toFixed(2)}%
                      </span>
                    </div>
                    <div className="font-mono tabular-nums text-[11px] text-slate-600 dark:text-slate-300">
                      P(FPT) {(c.fptSurvivalProb * 100).toFixed(1)}% · Yield +{c.yieldPct.toFixed(1)}% · Kelly {(c.kellyFraction * 100).toFixed(2)}%
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">{c.archetypeTag}</div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="py-10 text-center text-xs text-slate-500 dark:text-slate-400">
              Start Shadow Research / Autonomous Sniper or click Pulse 20-Agent Debate to populate the live heatmap.
            </div>
          )}
        </div>

        {/* Live 20-Agent War Room Debate Stream */}
        <div className="lg:col-span-6 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Live 20-Agent War Room Debate Stream
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Real-time specialist arguments, Red-Team vetoes, Agent 16 rescues & Arbiter triggers
              </p>
            </div>
            {mode === 'STANDBY' ? (
              <Square className="w-4 h-4 text-slate-400" />
            ) : (
              <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            )}
          </div>

          {state && state.debateLog.length > 0 ? (
            <div className="divide-y divide-slate-200 dark:divide-slate-800 max-h-80 overflow-y-auto">
              {state.debateLog.map((d) => (
                <div key={d.id} className="py-3 first:pt-0 space-y-1 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-900 dark:text-slate-100">{d.speaker}</span>
                    <span className="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
                      t={d.elapsedSec.toFixed(0)}s ·{' '}
                      <span
                        className={
                          d.verdict === 'APPROVE' || d.verdict === 'EXECUTED' || d.verdict === 'RESCUE_SELL'
                            ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                            : d.verdict === 'VETO'
                              ? 'text-rose-600 dark:text-rose-400 font-semibold'
                              : 'text-amber-600 dark:text-amber-400 font-semibold'
                        }
                      >
                        {d.verdict}
                      </span>
                    </span>
                  </div>
                  <p className="text-slate-600 dark:text-slate-300 leading-relaxed">{d.message}</p>
                </div>
              ))}
            </div>
          ) : (
            <div className="py-10 text-center text-xs text-slate-500 dark:text-slate-400">
              War Room is on standby. Activate Shadow Research or click Pulse 20-Agent Debate to stream live arguments.
            </div>
          )}
        </div>
      </section>

      {/* Self-Learning Evolution Analytics & Forensic Post-Mortem Feed */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        <div className="lg:col-span-7 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-4">
          <div className="border-b border-slate-200 dark:border-slate-800 pb-3">
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Self-Learning Evolution & Hedge Agent Credibility Weights
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              SQLite: {learning?.counts.windows ?? 0} windows · {learning?.counts.ticks ?? 0} ticks ·{' '}
              {learning?.counts.matrixSnapshots ?? 0} matrix cells · {learning?.counts.postMortems ?? 0} post-mortems
            </p>
          </div>

          <div className="grid grid-cols-4 sm:grid-cols-5 gap-2 text-xs font-mono tabular-nums">
            {Array.from({ length: 20 }, (_, i) => i + 1).map((aid) => {
              const wt = learning?.agentWeights[aid] ?? 0.05;
              return (
                <div
                  key={aid}
                  className="border border-slate-200 dark:border-slate-800 rounded-md p-2 flex items-center justify-between"
                >
                  <span className="text-slate-500 dark:text-slate-400">A{String(aid).padStart(2, '0')}</span>
                  <span className="font-semibold text-slate-900 dark:text-slate-100">{(wt * 100).toFixed(1)}%</span>
                </div>
              );
            })}
          </div>
        </div>

        <div className="lg:col-span-5 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Agent 17 Forensic Post-Mortem Lessons
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Counterfactual Shadow Replay summaries broadcast before each new window
              </p>
            </div>
            <ShieldAlert className="w-4 h-4 text-slate-400" />
          </div>

          {learning && learning.recentLessons.length > 0 ? (
            <div className="space-y-2.5 max-h-56 overflow-y-auto text-xs">
              {learning.recentLessons.map((lesson, idx) => (
                <div
                  key={idx}
                  className="border border-slate-200 dark:border-slate-800 rounded-lg p-3 text-slate-700 dark:text-slate-300 leading-relaxed"
                >
                  {lesson}
                </div>
              ))}
            </div>
          ) : (
            <div className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
              No settled window autopsies recorded yet. Lessons populate automatically at t=300s or when running Shadow Replay.
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
