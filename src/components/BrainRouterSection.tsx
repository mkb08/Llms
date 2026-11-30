import { FormEvent, useEffect, useState } from 'react';
import { Cpu, Play, RefreshCw } from 'lucide-react';
import { BrainDiagnostics, BrainEvaluationResponse } from '../types/syndicate';

export function BrainRouterSection() {
  const [diag, setDiag] = useState<BrainDiagnostics | null>(null);
  const [diagLoading, setDiagLoading] = useState(true);
  const [symbol, setSymbol] = useState('1HZ100V');
  const [elapsedWindowSec, setElapsedWindowSec] = useState('215');
  const [spot, setSpot] = useState('1428.45');
  const [reconHigh, setReconHigh] = useState('1431.90');
  const [reconLow, setReconLow] = useState('1425.10');
  const [candidateBarrier, setCandidateBarrier] = useState('+3.80');
  const [durationSec, setDurationSec] = useState('85');
  const [payoutYieldPct, setPayoutYieldPct] = useState('19.5');
  const [breakEvenWinProb, setBreakEvenWinProb] = useState('0.8368');
  const [estimatedSurvivalProb, setEstimatedSurvivalProb] = useState('0.9140');
  const [tier, setTier] = useState<'fast' | 'tactical' | 'deep'>('tactical');

  const [evalBusy, setEvalBusy] = useState(false);
  const [evalError, setEvalError] = useState<string | null>(null);
  const [evalResult, setEvalResult] = useState<BrainEvaluationResponse | null>(null);

  const fetchDiagnostics = async () => {
    setDiagLoading(true);
    try {
      const res = await fetch('/api/brain/diagnostics');
      if (res.ok) {
        setDiag((await res.json()) as BrainDiagnostics);
      }
    } finally {
      setDiagLoading(false);
    }
  };

  useEffect(() => {
    void fetchDiagnostics();
  }, []);

  const handleRunTest = async (e: FormEvent) => {
    e.preventDefault();
    setEvalBusy(true);
    setEvalError(null);
    try {
      const res = await fetch('/api/brain/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol,
          elapsedWindowSec: Number(elapsedWindowSec),
          spot: Number(spot),
          reconHigh: Number(reconHigh),
          reconLow: Number(reconLow),
          candidateBarrier,
          durationSec: Number(durationSec),
          payoutYieldPct: Number(payoutYieldPct),
          breakEvenWinProb: Number(breakEvenWinProb),
          estimatedSurvivalProb: Number(estimatedSurvivalProb),
          tier,
        }),
      });
      const data = (await res.json()) as BrainEvaluationResponse & { error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'BrainRouter evaluation failed.');
      }
      setEvalResult(data);
      void fetchDiagnostics();
    } catch (err) {
      setEvalError(err instanceof Error ? err.message : 'BrainRouter error.');
    } finally {
      setEvalBusy(false);
    }
  };

  return (
    <div className="space-y-8">
      {/* Router Slot Health Diagnostics */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
          <div>
            <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Server-Side CognitiveBrainRouter · Multi-Key Rotation & Rate-Limit Protection
            </p>
            <h2 className="text-xl font-semibold text-slate-900 dark:text-slate-50">
              Gemini / Groq / Nvidia NIM Router Diagnostics
            </h2>
          </div>
          <button
            type="button"
            onClick={() => void fetchDiagnostics()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${diagLoading ? 'animate-spin' : ''}`} /> Refresh Slots
          </button>
        </div>

        {diag ? (
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4 text-xs">
            <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-1">
              <div className="text-slate-500 dark:text-slate-400">Active Gemini Key Slots</div>
              <div className="text-lg font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                {diag.geminiAvailableSlots} / {diag.geminiSlotCount}
              </div>
              <div className="text-slate-500 dark:text-slate-400">Loaded from server secrets</div>
            </div>
            <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-1">
              <div className="text-slate-500 dark:text-slate-400">Fast / Tactical Models</div>
              <div className="font-mono font-semibold text-slate-900 dark:text-slate-50">
                {diag.models.tactical}
              </div>
              <div className="font-mono text-slate-500 dark:text-slate-400">{diag.models.fast}</div>
            </div>
            <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-1">
              <div className="text-slate-500 dark:text-slate-400">Groq Fallback Slot</div>
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-50">
                {diag.groqConfigured ? 'Configured' : 'Standby (Env Unset)'}
              </div>
              <div className="text-slate-500 dark:text-slate-400">llama-3.3-70b-versatile</div>
            </div>
            <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-1">
              <div className="text-slate-500 dark:text-slate-400">Nvidia NIM Slot</div>
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-50">
                {diag.nvidiaConfigured ? 'Configured' : 'Standby (Env Unset)'}
              </div>
              <div className="text-slate-500 dark:text-slate-400">llama-3.3-70b-instruct</div>
            </div>
          </div>
        ) : (
          <div className="text-xs text-slate-500 dark:text-slate-400">Loading server slot diagnostics...</div>
        )}
      </section>

      {/* Structured JSON Schema Test Bench */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        <form
          onSubmit={(e) => void handleRunTest(e)}
          className="lg:col-span-6 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-4"
        >
          <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                JSON Schema Enforcement Test Bench
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Simulates a Last-3-Minutes matrix candidate routed through @google/genai responseSchema
              </p>
            </div>
            <Cpu className="w-4 h-4 text-slate-400" />
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
            <label className="space-y-1">
              <span className="text-slate-600 dark:text-slate-300">Symbol</span>
              <input
                type="text"
                value={symbol}
                onChange={(e) => setSymbol(e.target.value)}
                className="w-full px-2.5 py-1.5 font-mono rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 dark:text-slate-300">Window Elapsed (s)</span>
              <input
                type="number"
                value={elapsedWindowSec}
                onChange={(e) => setElapsedWindowSec(e.target.value)}
                className="w-full px-2.5 py-1.5 font-mono rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 dark:text-slate-300">Spot</span>
              <input
                type="number"
                step="0.01"
                value={spot}
                onChange={(e) => setSpot(e.target.value)}
                className="w-full px-2.5 py-1.5 font-mono rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 dark:text-slate-300">Recon High (0–2m)</span>
              <input
                type="number"
                step="0.01"
                value={reconHigh}
                onChange={(e) => setReconHigh(e.target.value)}
                className="w-full px-2.5 py-1.5 font-mono rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 dark:text-slate-300">Recon Low (0–2m)</span>
              <input
                type="number"
                step="0.01"
                value={reconLow}
                onChange={(e) => setReconLow(e.target.value)}
                className="w-full px-2.5 py-1.5 font-mono rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 dark:text-slate-300">Barrier Offset</span>
              <input
                type="text"
                value={candidateBarrier}
                onChange={(e) => setCandidateBarrier(e.target.value)}
                className="w-full px-2.5 py-1.5 font-mono rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 dark:text-slate-300">Duration (s)</span>
              <input
                type="number"
                value={durationSec}
                onChange={(e) => setDurationSec(e.target.value)}
                className="w-full px-2.5 py-1.5 font-mono rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 dark:text-slate-300">Payout Yield (%)</span>
              <input
                type="number"
                step="0.1"
                value={payoutYieldPct}
                onChange={(e) => setPayoutYieldPct(e.target.value)}
                className="w-full px-2.5 py-1.5 font-mono rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 dark:text-slate-300">FPT Survival Prob</span>
              <input
                type="number"
                step="0.001"
                value={estimatedSurvivalProb}
                onChange={(e) => setEstimatedSurvivalProb(e.target.value)}
                className="w-full px-2.5 py-1.5 font-mono rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
            <select
              value={tier}
              onChange={(e) => setTier(e.target.value as 'fast' | 'tactical' | 'deep')}
              className="px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
            >
              <option value="tactical">Tactical Tier (gemini-4-hydrogen)</option>
              <option value="fast">Fast Scanner Tier (gemini-3.1-flash-lite)</option>
            </select>

            <button
              type="submit"
              disabled={evalBusy}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5" />
              {evalBusy ? 'Evaluating...' : 'Run Structured Inference'}
            </button>
          </div>
        </form>

        <div className="lg:col-span-6 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-4 flex flex-col justify-between">
          <div className="space-y-3">
            <div className="border-b border-slate-200 dark:border-slate-800 pb-3">
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Strict JSON Schema Output
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Validated response from the active server-side provider slot
              </p>
            </div>

            {evalError && (
              <div className="border border-rose-300 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 rounded-lg p-3 text-xs">
                {evalError}
              </div>
            )}

            {evalResult ? (
              <div className="space-y-3">
                <div className="text-xs font-mono text-slate-500 dark:text-slate-400">
                  {evalResult.provider} · {evalResult.model} · {evalResult.slotId}
                </div>
                <pre className="text-xs bg-slate-950 text-emerald-300 rounded-lg p-4 overflow-x-auto border border-slate-800">
                  {JSON.stringify(evalResult.result, null, 2)}
                </pre>
              </div>
            ) : (
              <div className="py-12 text-center text-xs text-slate-500 dark:text-slate-400">
                Run an inference test to inspect the schema-locked verdict, tactical archetype, EV, and Kelly fraction.
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
