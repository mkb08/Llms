import { Check, Minus } from 'lucide-react';
import { LEARNING_COUNCIL_METHODS } from '../data/learningCouncilData';
import { LearningEngineSection } from './LearningEngineSection';

export function LearningCouncilSection({ sessionId }: { sessionId?: string | null }) {
  return (
    <div className="space-y-8">
      {/* Live learning stack: ledger, matrix lab, universal agent (Request #2) */}
      <LearningEngineSection sessionId={sessionId} />

      {/* Header Summary */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 md:p-8 space-y-4">
        <div className="space-y-2 max-w-3xl">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Part 5 Architectural Deep-Dive · 7 Self-Learning Methods Evaluated · 5 Selected into Unified Hybrid
          </p>
          <h2 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-50">
            Self-Learning Architecture Council
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
            A 5-minute window only generates 12 live trades per hour if learned naively. By fusing Counterfactual Full-Matrix Shadow Replay with Hierarchical Beta-Binomial Priors, LinUCB Contextual Bandits, Multiplicative Weights Hedge Meta-Learning, and Episodic Forensic Veto Extraction, the syndicate extracts 250–500 labeled matrix lessons every 5 minutes without incurring exploration losses on Real capital.
          </p>
        </div>

        {/* Unified Hybrid Blueprint Strip */}
        <div className="pt-4 border-t border-slate-200 dark:border-slate-800 grid grid-cols-1 md:grid-cols-3 gap-6">
          <div className="space-y-1">
            <div className="text-xs font-medium text-emerald-600 dark:text-emerald-400">Layer 1 · Offline/Async (t = 300s)</div>
            <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">Counterfactual Matrix Shadow Replay</div>
            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              Replays every untraded (second in 120–300s, duration, barrier) cell against recorded ticks to compute true Maximum Adverse Excursion and counterfactual EV.
            </p>
          </div>
          <div className="space-y-1">
            <div className="text-xs font-medium text-emerald-600 dark:text-emerald-400">Layer 2 · Conjugate + Contextual</div>
            <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">Beta-Binomial Shrinkage + LinUCB</div>
            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              Updates exponential-decayed survival posteriors and contextual linear upper-confidence bounds in under 0.3 ms per tick during the Last 3 Minutes.
            </p>
          </div>
          <div className="space-y-1">
            <div className="text-xs font-medium text-emerald-600 dark:text-emerald-400">Layer 3 · Council Credibility & Guardrails</div>
            <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">Hedge Agent Weights + Symbolic Vetoes</div>
            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              Adjusts each of the 20 agents' voting weights via Brier-loss Hedge updates and compiles Agent 17 post-mortems into deterministic veto predicates.
            </p>
          </div>
        </div>
      </section>

      {/* Comparative Trade-Off Matrix Table */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800">
          <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
            7-Method Quantitative Trade-Off Matrix
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Evaluated on live execution latency, sample efficiency per 5-minute window, and non-stationary regime resilience
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400 bg-slate-50 dark:bg-slate-950/40">
                <th className="py-3 px-4">Method</th>
                <th className="py-3 px-4">Role in Syndicate</th>
                <th className="py-3 px-4">Latency Impact</th>
                <th className="py-3 px-4">Sample Efficiency</th>
                <th className="py-3 px-4 text-right">Hybrid Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
              {LEARNING_COUNCIL_METHODS.map((m) => (
                <tr key={m.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                  <td className="py-3.5 px-4 font-semibold text-slate-900 dark:text-slate-100">
                    {m.rank}. {m.name}
                  </td>
                  <td className="py-3.5 px-4 text-slate-600 dark:text-slate-300">{m.roleInHybrid}</td>
                  <td className="py-3.5 px-4 font-mono tabular-nums text-slate-700 dark:text-slate-300">
                    {m.latencyImpact}
                  </td>
                  <td className="py-3.5 px-4 text-slate-600 dark:text-slate-300">{m.sampleEfficiency}</td>
                  <td className="py-3.5 px-4 text-right whitespace-nowrap">
                    {m.selectedForHybrid ? (
                      <span className="inline-flex items-center gap-1 font-medium text-emerald-600 dark:text-emerald-400">
                        <Check className="w-3.5 h-3.5" /> Selected
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 font-medium text-slate-500 dark:text-slate-400">
                        <Minus className="w-3.5 h-3.5" /> Deferred / Excluded
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Detailed Mathematical Breakdown of All 7 Methods */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {LEARNING_COUNCIL_METHODS.map((m) => (
          <article
            key={m.id}
            className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-4"
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <div className="text-xs text-slate-500 dark:text-slate-400">
                  Method 0{m.rank} · {m.selectedForHybrid ? 'Included in Unified Hybrid' : 'Not in Real-Time Core'}
                </div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50 mt-0.5">{m.name}</h3>
              </div>
            </div>

            <div className="bg-slate-950 text-slate-100 rounded-lg p-3.5 text-xs font-mono overflow-x-auto border border-slate-800">
              {m.mathFormula}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
              <div className="space-y-1.5">
                <div className="font-semibold text-emerald-700 dark:text-emerald-400">Strengths</div>
                <ul className="space-y-1 text-slate-600 dark:text-slate-300 list-disc pl-4">
                  {m.pros.map((pro) => (
                    <li key={pro}>{pro}</li>
                  ))}
                </ul>
              </div>
              <div className="space-y-1.5">
                <div className="font-semibold text-amber-700 dark:text-amber-400">Trade-offs & Risks</div>
                <ul className="space-y-1 text-slate-600 dark:text-slate-300 list-disc pl-4">
                  {m.cons.map((con) => (
                    <li key={con}>{con}</li>
                  ))}
                </ul>
              </div>
            </div>
          </article>
        ))}
      </section>
    </div>
  );
}
