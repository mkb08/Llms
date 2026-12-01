import MarketPolicyControls from './MarketPolicyControls';
import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  BrainCircuit,
  FlaskConical,
  Gauge,
  Link2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  TrendingUp,
} from 'lucide-react';

interface AgentDiagnostics {
  config: { enabled: boolean; authority: string; minMargin: number; minConfidence: number; updatedAt: number };
  samples: number;
  wins: number;
  losses: number;
  logLoss: number;
  accuracy: number;
  hedge: Record<string, number>;
  expertBrier: Record<string, number>;
  weights: number[];
  version: number;
  lastDecision: {
    verdict: string;
    pWin: number;
    confidence: number;
    rationale: string;
    symbol: string;
    at: number;
  } | null;
}

interface LedgerTrade {
  id: string;
  mode: string;
  symbol: string;
  direction: string | null;
  barrier: string | null;
  stake: number;
  yield_pct: number | null;
  status: string;
  outcome: string | null;
  profit: number | null;
  learning_verdict: string | null;
  learning_prob: number | null;
  settlement_source: string | null;
  created_at: number;
  closed_at: number | null;
}

interface LedgerResponse {
  stats: {
    total: number;
    live: number;
    shadow: number;
    open: number;
    closed: number;
    wins: number;
    losses: number;
    liveProfit: number;
    shadowProfit: number;
    liveWinRate: number;
    shadowWinRate: number;
  };
  trades: LedgerTrade[];
}

interface LabArm {
  armKey: string;
  symbol: string;
  entryBucket: number;
  barrierPct: number;
  durationSec: number;
  direction: string;
  cfTrials: number;
  cfWins: number;
  ptTrials: number;
  ptWins: number;
  meanWinRate: number;
  lcb: number;
  ucb: number;
  pnl: number;
}

interface LabResponse {
  summary: {
    arms: number;
    deepSymbols: string[];
    selectedMarkets?: string[];
    lastReplay: { windowId: number; symbol: string; arms: number; survived: number; at: number } | null;
    queueDepth: number;
    shadowOpen: number;
    virtualBalance: number;
    payoutModel: { samples: number; r2: number; slope: number; fittedAt: number };
    topArms: LabArm[];
  };
}

interface LessonRecord {
  id: string;
  kind: string;
  condition: Record<string, unknown>;
  action: string;
  expectedEffect: number;
  support: number;
  confidence: number;
  status: string;
  createdAt: number;
}

interface PatternSummary {
  stats: {
    account?: string;
    symbol: string;
    bucket: string;
    statKey: string;
    value: number;
    samples: number;
    chiSquare: number | null;
    pValue: number | null;
    verdict: string;
    updatedAt: number;
  }[];
  note: string;
  lastAnalysis: { symbol: string; windowId: number; samples: number; at: number } | null;
}

interface StrategySummary {
  champion: {
    id: string;
    fitness: number;
    trials: number;
    winRate: number;
    genome: Record<string, unknown>;
  } | null;
  population: number;
  top: {
    id: string;
    fitness: number;
    trials: number;
    winRate: number;
    status: string;
    generation: number;
    genome: Record<string, unknown>;
  }[];
}

interface ResearchSource {
  id: string;
  url: string;
  title: string;
  publisher: string;
  excerpt: string;
  fetchedAt: number;
  status: string;
}

interface RlSummary {
  states: number;
  actions: number;
  top: { state: string; action: string; q: number; visits: number }[];
}

function fmtTime(sec: number | null | undefined): string {
  if (!sec) return '—';
  try {
    return new Date(sec * 1000).toLocaleTimeString();
  } catch {
    return '—';
  }
}

function readStoredSessionId(): string | null {
  try {
    return localStorage.getItem('notouch_deriv_session_id');
  } catch {
    return null;
  }
}

export function LearningEngineSection({ sessionId }: { sessionId?: string | null }) {
  const effectiveSessionId = sessionId ?? readStoredSessionId();
  const [agent, setAgent] = useState<AgentDiagnostics | null>(null);
  const [ledger, setLedger] = useState<LedgerResponse | null>(null);
  const [lab, setLab] = useState<LabResponse | null>(null);
  const [lessons, setLessons] = useState<LessonRecord[]>([]);
  const [patterns, setPatterns] = useState<PatternSummary | null>(null);
  const [strategies, setStrategies] = useState<StrategySummary | null>(null);
  const [research, setResearch] = useState<ResearchSource[]>([]);
  const [allowlist, setAllowlist] = useState<string[]>([]);
  const [rl, setRl] = useState<RlSummary | null>(null);
  const [researchUrl, setResearchUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const authHeaders = useCallback((json = false): Record<string, string> => {
    const headers: Record<string, string> = {};
    if (json) headers['Content-Type'] = 'application/json';
    if (effectiveSessionId) headers.Authorization = `Bearer ${effectiveSessionId}`;
    return headers;
  }, [effectiveSessionId]);

  const fetchAll = useCallback(async () => {
    try {
      const headers = authHeaders(false);
      const [agentRes, ledgerRes, labRes, lessonsRes, patternRes, stratRes, researchRes, rlRes] = await Promise.all([
        fetch('/api/learning/agent', { headers }),
        fetch('/api/learning/ledger?limit=40', { headers }),
        fetch('/api/learning/lab', { headers }),
        fetch('/api/learning/lessons?limit=12', { headers }),
        fetch('/api/learning/patterns', { headers }),
        fetch('/api/learning/strategies', { headers }),
        fetch('/api/learning/research', { headers }),
        fetch('/api/learning/rl', { headers }),
      ]);
      if (agentRes.ok) {
        setAgent((await agentRes.json()) as AgentDiagnostics);
      } else {
        setErrMsg(`Unable to load Universal Learning Agent status (${agentRes.status}).`);
      }
      if (ledgerRes.ok) setLedger((await ledgerRes.json()) as LedgerResponse);
      if (labRes.ok) setLab((await labRes.json()) as LabResponse);
      if (lessonsRes.ok) {
        const data = (await lessonsRes.json()) as { lessons: LessonRecord[] };
        setLessons(data.lessons ?? []);
      }
      if (patternRes.ok) setPatterns((await patternRes.json()) as PatternSummary);
      if (stratRes.ok) setStrategies((await stratRes.json()) as StrategySummary);
      if (researchRes.ok) {
        const data = (await researchRes.json()) as { sources: ResearchSource[]; allowlist: string[] };
        setResearch(data.sources ?? []);
        setAllowlist(data.allowlist ?? []);
      }
      if (rlRes.ok) setRl((await rlRes.json()) as RlSummary);
    } catch {
      // Poll again on the next tick
    }
  }, [authHeaders]);

  useEffect(() => {
    void fetchAll();
    const timer = setInterval(() => {
      if (!document.hidden) void fetchAll();
    }, 10_000);
    return () => clearInterval(timer);
  }, [fetchAll]);

  const toggleAgent = async () => {
    if (busy) return;
    setBusy(true);
    setErrMsg(null);
    setNotice(null);
    try {
      let currentAgent = agent;
      if (!currentAgent) {
        const probeRes = await fetch('/api/learning/agent', { headers: authHeaders(false) });
        if (!probeRes.ok) throw new Error('Could not reach the Universal Learning Agent endpoint.');
        currentAgent = (await probeRes.json()) as AgentDiagnostics;
        setAgent(currentAgent);
      }
      const next = !currentAgent.config.enabled;
      const res = await fetch('/api/learning/agent', {
        method: 'POST',
        headers: authHeaders(true),
        body: JSON.stringify({ enabled: next }),
      });
      const data = (await res.json()) as { config?: AgentDiagnostics['config']; diagnostics?: AgentDiagnostics; error?: string };
      if (!res.ok) throw new Error(data.error || 'Failed to update the learning agent.');
      if (data.diagnostics) {
        setAgent(data.diagnostics);
      } else if (data.config) {
        setAgent({ ...currentAgent, config: data.config });
      }
      setNotice(
        next
          ? 'Guard ON: Learned agent is now the FINAL ARBITER for every live signal (hard risk rules remain enforced).'
          : 'Guard OFF: Learning agent bypassed — 20-agent council decides alone.'
      );
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Agent update failed.');
    } finally {
      setBusy(false);
    }
  };

  const ingestResearch = async () => {
    if (!researchUrl.trim()) return;
    setBusy(true);
    setErrMsg(null);
    setNotice(null);
    try {
      const res = await fetch('/api/learning/research', {
        method: 'POST',
        headers: authHeaders(true),
        body: JSON.stringify({ url: researchUrl.trim() }),
      });
      const data = (await res.json()) as { source?: ResearchSource; error?: string };
      if (!res.ok) throw new Error(data.error || 'Ingestion failed.');
      setResearchUrl('');
      setNotice('Source stored as an unverified hypothesis. The matrix lab must validate it before it influences a decision.');
      await fetchAll();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Ingestion failed.');
    } finally {
      setBusy(false);
    }
  };

  const enabled = Boolean(agent?.config.enabled);

  return (
    <div className="space-y-6">
      <MarketPolicyControls learning sessionId={effectiveSessionId} />
      {/* Guard toggle + agent summary */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
          <div className="space-y-1 max-w-2xl">
            <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Live Learning Stack · Trade Ledger → Post-Trade Learning → Matrix Lab → Universal Agent
            </p>
            <h2 className="text-xl font-semibold text-slate-900 dark:text-slate-50">Universal Learning Agent</h2>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              An online meta-learner over the 20-agent council, Bayes posteriors, the matrix-lab bandit, RL timing
              and pattern evidence. It learns from eligible closed trades when they settle. When the guard is ON it is
              the <strong>final arbiter</strong> for every live signal; hard risk rules always sit outside it.
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void toggleAgent()}
            className={`inline-flex items-center gap-2 px-4 py-2.5 text-sm font-semibold rounded-lg text-white disabled:opacity-60 cursor-pointer whitespace-nowrap ${
              enabled ? 'bg-rose-600 hover:bg-rose-700' : 'bg-emerald-600 hover:bg-emerald-700'
            }`}
          >
            <ShieldCheck className="w-4 h-4" />
            {busy ? 'Updating Guard…' : enabled ? 'Guard ON · Final Arbiter' : 'Guard OFF · Bypassed'}
          </button>
        </div>

        {notice && (
          <div className="rounded-lg border border-emerald-300 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/40 px-4 py-2.5 text-xs text-emerald-800 dark:text-emerald-200">
            {notice}
          </div>
        )}
        {errMsg && (
          <div className="rounded-lg border border-rose-300 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/40 px-4 py-2.5 text-xs text-rose-800 dark:text-rose-200">
            {errMsg}
          </div>
        )}

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
          {[
            { label: 'Authority', value: enabled ? 'FINAL_ARBITER' : 'OFF' },
            { label: 'Trades learned', value: String(agent?.samples ?? 0) },
            { label: 'Accuracy', value: `${((agent?.accuracy ?? 0) * 100).toFixed(1)}%` },
            { label: 'Log loss', value: (agent?.logLoss ?? 0).toFixed(4) },
            { label: 'Model version', value: `v${agent?.version ?? 1}` },
            {
              label: 'Last verdict',
              value: agent?.lastDecision ? `${agent.lastDecision.verdict} · ${agent.lastDecision.symbol}` : '—',
            },
          ].map((item) => (
            <div key={item.label} className="border border-slate-200 dark:border-slate-800 rounded-lg p-3 space-y-1">
              <div className="text-slate-500 dark:text-slate-400">{item.label}</div>
              <div className="font-mono font-semibold text-slate-900 dark:text-slate-100">{item.value}</div>
            </div>
          ))}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-2">
            <div className="text-xs font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
              <Gauge className="w-3.5 h-3.5 text-sky-500" /> Expert Hedge Weights (Brier-weighted)
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs font-mono">
              {Object.entries(agent?.hedge ?? {}).map(([name, weight]) => (
                <div key={name} className="flex items-center justify-between border border-slate-200 dark:border-slate-800 rounded px-2 py-1.5">
                  <span className="text-slate-500 dark:text-slate-400">{name}</span>
                  <span className="font-semibold text-slate-900 dark:text-slate-100">{(weight * 100).toFixed(0)}%</span>
                </div>
              ))}
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              Brier: {Object.entries(agent?.expertBrier ?? {}).map(([k, v]) => `${k} ${v.toFixed(3)}`).join(' · ') || 'no settled samples yet'}
            </div>
          </div>

          <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-2">
            <div className="text-xs font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
              <BrainCircuit className="w-3.5 h-3.5 text-violet-500" /> Last Decision
            </div>
            {agent?.lastDecision ? (
              <>
                <div className="font-mono text-xs text-slate-900 dark:text-slate-100">
                  {agent.lastDecision.verdict} · P(win) {(agent.lastDecision.pWin * 100).toFixed(2)}% · confidence{' '}
                  {(agent.lastDecision.confidence * 100).toFixed(1)}% · {agent.lastDecision.symbol}
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">{agent.lastDecision.rationale}</p>
              </>
            ) : (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                No decision yet. The agent evaluates every executable signal each cycle.
              </p>
            )}
          </div>
        </div>
      </section>

      {/* Ledger */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-7 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">Authoritative Trade Ledger</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Every executed trade, live and paper, with its full decision context and settlement
              </p>
            </div>
            <button
              type="button"
              onClick={() => void fetchAll()}
              className="p-1.5 rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              title="Refresh"
            >
              <RefreshCw className="w-3.5 h-3.5 text-slate-500" />
            </button>
          </div>
          <div className="grid grid-cols-3 sm:grid-cols-6 gap-px bg-slate-200 dark:bg-slate-800 text-xs font-mono">
            {[
              { label: 'Trades', value: ledger?.stats.total ?? 0 },
              { label: 'Live', value: ledger?.stats.live ?? 0 },
              { label: 'Shadow', value: ledger?.stats.shadow ?? 0 },
              { label: 'Open', value: ledger?.stats.open ?? 0 },
              { label: 'Live P/L', value: (ledger?.stats.liveProfit ?? 0).toFixed(2) },
              { label: 'Shadow P/L', value: (ledger?.stats.shadowProfit ?? 0).toFixed(2) },
            ].map((s) => (
              <div key={s.label} className="bg-white dark:bg-slate-900 px-3 py-2.5">
                <div className="text-slate-500 dark:text-slate-400">{s.label}</div>
                <div className="font-semibold text-slate-900 dark:text-slate-100">{s.value}</div>
              </div>
            ))}
          </div>
          <div className="max-h-80 overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800">
            {(ledger?.trades ?? []).length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
                No trades recorded yet. Live executions and background paper trades land here automatically.
              </div>
            ) : (
              (ledger?.trades ?? []).map((t) => (
                <div key={t.id} className="px-4 py-3 flex items-center justify-between gap-3 text-xs">
                  <div className="min-w-0">
                    <div className="font-mono font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {t.mode === 'live' ? 'LIVE' : 'SHADOW'} · {t.symbol} {t.barrier ?? ''} {t.direction ?? ''}
                    </div>
                    <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      stake {Number(t.stake).toFixed(2)} · {t.status} · {fmtTime(t.created_at)}
                      {t.learning_verdict ? ` · agent ${t.learning_verdict}` : ''}
                    </div>
                  </div>
                  <div className="text-right font-mono font-semibold shrink-0">
                    <span
                      className={
                        t.outcome === 'win'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : t.outcome === 'loss'
                            ? 'text-rose-600 dark:text-rose-400'
                            : 'text-slate-500 dark:text-slate-400'
                      }
                    >
                      {t.profit !== null ? `${Number(t.profit) >= 0 ? '+' : ''}${Number(t.profit).toFixed(2)}` : t.status}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Shadow lab */}
        <div className="lg:col-span-5 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-5 space-y-4">
          <div>
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50 flex items-center gap-1.5">
              <FlaskConical className="w-4 h-4 text-emerald-500" /> Background Matrix Lab
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Every config tried behind the scenes · saved stake only · War Room markets:{' '}
              {(lab?.summary.selectedMarkets ?? lab?.summary.deepSymbols ?? []).join(', ') || 'None selected'}
            </p>
          </div>
          <div className="grid grid-cols-2 gap-2 text-xs font-mono">
            {[
              { label: 'Arms', value: lab?.summary.arms ?? 0 },
              { label: 'Virtual balance', value: (lab?.summary.virtualBalance ?? 0).toFixed(2) },
              { label: 'Paper open', value: lab?.summary.shadowOpen ?? 0 },
              { label: 'Replay queue', value: lab?.summary.queueDepth ?? 0 },
            ].map((s) => (
              <div key={s.label} className="border border-slate-200 dark:border-slate-800 rounded-md p-2.5">
                <div className="text-slate-500 dark:text-slate-400">{s.label}</div>
                <div className="font-semibold text-slate-900 dark:text-slate-100">{s.value}</div>
              </div>
            ))}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400">
            Payout surface: {lab?.summary.payoutModel.samples ?? 0} archived quotes · R² {(lab?.summary.payoutModel.r2 ?? 0).toFixed(3)} · slope{' '}
            {(lab?.summary.payoutModel.slope ?? 0).toFixed(2)}
            {lab?.summary.lastReplay
              ? ` · last replay ${lab.summary.lastReplay.symbol} ${lab.summary.lastReplay.arms} arms`
              : ''}
          </div>
          <div className="space-y-1.5 max-h-56 overflow-y-auto">
            {(lab?.summary.topArms ?? []).map((arm) => (
              <div key={arm.armKey} className="flex items-center justify-between gap-2 text-[11px] font-mono border-b border-slate-100 dark:border-slate-800 pb-1.5">
                <span className="text-slate-600 dark:text-slate-300 truncate">
                  {arm.symbol} t={arm.entryBucket}s {(arm.barrierPct * 100).toFixed(2)}% {arm.durationSec}s {arm.direction}
                </span>
                <span className="text-slate-900 dark:text-slate-100 font-semibold shrink-0">
                  {(arm.meanWinRate * 100).toFixed(1)}% · n{arm.cfTrials + arm.ptTrials}
                </span>
              </div>
            ))}
            {(lab?.summary.topArms ?? []).length === 0 && (
              <div className="text-xs text-slate-500 dark:text-slate-400 py-4 text-center">
                Arms populate as windows close and the paper swarm trades.
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Lessons + patterns + strategies */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-5 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-5 space-y-3">
          <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50 flex items-center gap-1.5">
            <Sparkles className="w-4 h-4 text-amber-500" /> Lesson Artifacts
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            One structured lesson per closed trade, plus support-weighted rolling rules
          </p>
          <div className="space-y-2 max-h-64 overflow-y-auto">
            {lessons.length === 0 ? (
              <div className="text-xs text-slate-500 dark:text-slate-400 py-6 text-center">
                Lessons appear after the first settled trade.
              </div>
            ) : (
              lessons.map((l) => (
                <div key={l.id} className="border border-slate-200 dark:border-slate-800 rounded-lg p-3 text-xs space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-900 dark:text-slate-100">{l.action}</span>
                    <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400">{l.kind} · n{l.support}</span>
                  </div>
                  <div className="font-mono text-[11px] text-slate-600 dark:text-slate-300">
                    {String(l.condition.symbol ?? l.condition.source ?? '')} {String(l.condition.regime ?? '')}{' '}
                    {String(l.condition.phase ?? '')} {String(l.condition.direction ?? '')}
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    effect {(l.expectedEffect * 100).toFixed(2)}% · confidence {(l.confidence * 100).toFixed(0)}%
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="lg:col-span-4 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-5 space-y-3">
          <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50 flex items-center gap-1.5">
            <Activity className="w-4 h-4 text-sky-500" /> Pattern &amp; Digit Lab
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">{patterns?.note ?? 'Falsification-first analysis'}</p>
          <div className="space-y-1.5 max-h-52 overflow-y-auto font-mono text-[11px]">
            {(patterns?.stats ?? []).slice(0, 14).map((p, idx) => (
              <div
                key={`${p.account ?? 'sys'}-${p.symbol}-${p.bucket}-${p.statKey}-${idx}`}
                className="flex items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800 pb-1"
              >
                <span className="text-slate-600 dark:text-slate-300 truncate">
                  {p.symbol} {p.statKey}
                </span>
                <span
                  className={
                    p.verdict === 'CANDIDATE'
                      ? 'text-amber-600 dark:text-amber-400 font-semibold shrink-0'
                      : p.verdict === 'CONFIRMED'
                        ? 'text-emerald-600 dark:text-emerald-400 font-semibold shrink-0'
                        : 'text-slate-500 dark:text-slate-400 shrink-0'
                  }
                >
                  {p.verdict}
                  {p.pValue !== null ? ` p=${p.pValue.toFixed(4)}` : ''}
                </span>
              </div>
            ))}
            {(patterns?.stats ?? []).length === 0 && (
              <div className="text-xs text-slate-500 dark:text-slate-400 py-6 text-center">
                Analysis starts on the next closed window.
              </div>
            )}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400">
            RL policy: {rl?.states ?? 0} states · {rl?.actions ?? 0} actions
            {rl?.top?.[0] ? ` · best ${rl.top[0].state} ${rl.top[0].action} Q=${rl.top[0].q.toFixed(3)}` : ''}
          </div>
        </div>

        <div className="lg:col-span-3 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-5 space-y-3">
          <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50 flex items-center gap-1.5">
            <TrendingUp className="w-4 h-4 text-emerald-500" /> Strategy Discovery
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Population {strategies?.population ?? 0}
            {strategies?.champion
              ? ` · champion fitness ${(strategies.champion.fitness * 100).toFixed(2)}% on ${strategies.champion.trials} trials`
              : ' · no champion yet'}
          </p>
          <div className="space-y-1.5 max-h-56 overflow-y-auto text-[11px] font-mono">
            {(strategies?.top ?? []).slice(0, 10).map((g) => (
              <div key={g.id} className="border-b border-slate-100 dark:border-slate-800 pb-1">
                <div className="flex items-center justify-between">
                  <span className="text-slate-600 dark:text-slate-300">g{g.generation}</span>
                  <span
                    className={
                      g.status === 'champion'
                        ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                        : 'text-slate-500 dark:text-slate-400'
                    }
                  >
                    {(g.fitness * 100).toFixed(2)}%
                  </span>
                </div>
                <div className="text-slate-500 dark:text-slate-400 truncate">
                  t{String(g.genome.entryMin)}-{String(g.genome.entryMax)}s ·{' '}
                  {(Number(g.genome.barrierPctMin) * 100).toFixed(2)}-{(Number(g.genome.barrierPctMax) * 100).toFixed(2)}% ·{' '}
                  {String(g.genome.durationSec)}s · {String(g.genome.direction)}
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Curated research */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50 flex items-center gap-1.5">
              <Link2 className="w-4 h-4 text-slate-500" /> Curated Research Ingestion
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Allowlist only: {allowlist.join(', ') || '—'} · sources enter as unverified hypotheses and cannot influence a decision until the lab validates them
            </p>
          </div>
          <div className="flex gap-2 w-full sm:w-auto">
            <input
              type="url"
              value={researchUrl}
              onChange={(e) => setResearchUrl(e.target.value)}
              placeholder="https://developers.deriv.com/..."
              className="flex-1 sm:w-80 px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
            />
            <button
              type="button"
              disabled={busy || !researchUrl.trim()}
              onClick={() => void ingestResearch()}
              className="px-3.5 py-2 text-xs font-semibold rounded-lg bg-slate-800 text-white hover:bg-slate-900 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              Ingest
            </button>
          </div>
        </div>
        {research.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 max-h-64 overflow-y-auto">
            {research.map((r) => (
              <div key={r.id} className="border border-slate-200 dark:border-slate-800 rounded-lg p-3 text-xs space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-900 dark:text-slate-100 truncate">{r.title}</span>
                  <span className="font-mono text-[10px] text-amber-600 dark:text-amber-400 shrink-0">{r.status}</span>
                </div>
                <div className="font-mono text-[10px] text-slate-500 dark:text-slate-400 truncate">{r.url}</div>
                <p className="text-[11px] text-slate-600 dark:text-slate-300 line-clamp-2">{r.excerpt.slice(0, 180)}…</p>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-xs text-slate-500 dark:text-slate-400 py-4 text-center">
            No curated sources ingested yet.
          </div>
        )}
      </section>
    </div>
  );
}
