import { Layers, Sparkles } from 'lucide-react';
import { ContractToggleConfig, DEFAULT_CONTRACT_TOGGLES } from '../types/syndicate';

export interface ContractTogglesBarProps {
  toggles: ContractToggleConfig;
  busy?: boolean;
  onChange: (patch: Partial<ContractToggleConfig>) => void | Promise<void>;
}

const CONTRACT_DEFS: {
  key: keyof ContractToggleConfig;
  title: string;
  badge: string;
  mechanicHint: string;
  learningHint: string;
}[] = [
  {
    key: 'allowNotouch',
    title: 'NOTOUCH',
    badge: 'No Touch',
    mechanicHint: 'Single barrier survival',
    learningHint: 'Mean-reversion & quiet regimes',
  },
  {
    key: 'allowOnetouch',
    title: 'ONETOUCH',
    badge: 'Touch Breakout',
    mechanicHint: 'Single barrier hit',
    learningHint: 'Trend & expansion spikes',
  },
  {
    key: 'allowRangeDual',
    title: 'RANGE / UPORDOWN',
    badge: 'Dual Corridor',
    mechanicHint: 'Ends In / Goes Out corridor',
    learningHint: 'Symmetric double-barrier OU',
  },
  {
    key: 'allowExpiryDual',
    title: 'EXPIRYRANGE / MISS',
    badge: 'Expiry Dual',
    mechanicHint: 'Terminal price inside / outside',
    learningHint: 'Spikes allowed mid-window',
  },
  {
    key: 'allowCallPut',
    title: 'CALLE / PUTE',
    badge: 'Higher / Lower',
    mechanicHint: 'Terminal offset directional',
    learningHint: 'Drift & Hurst breakout edges',
  },
  {
    key: 'allowAccu',
    title: 'ACCU',
    badge: 'Accumulators',
    mechanicHint: '1%–5% per-tick compounding',
    learningHint: 'Low-jump vol range harvesting',
  },
];

export function extractContractToggles(
  src?: Partial<ContractToggleConfig> | null
): ContractToggleConfig {
  return {
    allowNotouch:
      typeof src?.allowNotouch === 'boolean'
        ? src.allowNotouch
        : DEFAULT_CONTRACT_TOGGLES.allowNotouch,
    allowOnetouch: Boolean(src?.allowOnetouch),
    allowRangeDual: Boolean(src?.allowRangeDual),
    allowExpiryDual: Boolean(src?.allowExpiryDual),
    allowCallPut: Boolean(src?.allowCallPut),
    allowAccu: Boolean(src?.allowAccu),
  };
}

export function ContractTogglesBar({
  toggles,
  busy = false,
  onChange,
}: ContractTogglesBarProps) {
  const activeCount = CONTRACT_DEFS.filter((d) => toggles[d.key]).length;
  const allOn = activeCount === CONTRACT_DEFS.length;
  const isNotouchOnly =
    toggles.allowNotouch &&
    !toggles.allowOnetouch &&
    !toggles.allowRangeDual &&
    !toggles.allowExpiryDual &&
    !toggles.allowCallPut &&
    !toggles.allowAccu;

  const enableAll = () =>
    void onChange({
      allowNotouch: true,
      allowOnetouch: true,
      allowRangeDual: true,
      allowExpiryDual: true,
      allowCallPut: true,
      allowAccu: true,
    });

  const resetNotouchOnly = () =>
    void onChange({
      allowNotouch: true,
      allowOnetouch: false,
      allowRangeDual: false,
      allowExpiryDual: false,
      allowCallPut: false,
      allowAccu: false,
    });

  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-950/70 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Layers className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
          <div className="min-w-0">
            <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
              Contract Type Toggles &amp; Per-Contract Learning ({activeCount}/6 Active)
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              Turn any contract family ON or OFF. Turning a contract OFF immediately halts its quotes, live/shadow execution, counterfactual replay, RL, and self-learning updates.
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy || allOn}
            onClick={enableAll}
            className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-[11px] font-semibold transition-colors cursor-pointer whitespace-nowrap ${
              allOn
                ? 'bg-sky-600 text-white opacity-90'
                : 'bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white disabled:opacity-60'
            }`}
          >
            <Sparkles className="w-3 h-3" />
            {allOn ? 'All 6 Contracts ON' : 'Enable All 6'}
          </button>
          <button
            type="button"
            disabled={busy || isNotouchOnly}
            onClick={resetNotouchOnly}
            className="px-2.5 py-1.5 rounded-md text-[11px] font-semibold border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-slate-900 disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            NOTOUCH Only
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
        {CONTRACT_DEFS.map((c) => {
          const enabled = Boolean(toggles[c.key]);
          return (
            <button
              key={c.key}
              type="button"
              role="switch"
              aria-checked={enabled}
              aria-label={`Toggle ${c.title}`}
              disabled={busy}
              onClick={() => void onChange({ [c.key]: !enabled })}
              className={`text-left rounded-lg border p-2.5 transition-all cursor-pointer disabled:opacity-60 ${
                enabled
                  ? 'border-sky-500 bg-sky-50/90 dark:bg-sky-950/40 dark:border-sky-600 shadow-xs'
                  : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-slate-300 dark:hover:border-slate-700'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span
                  className={`text-xs font-semibold truncate ${
                    enabled
                      ? 'text-sky-900 dark:text-sky-200'
                      : 'text-slate-800 dark:text-slate-200'
                  }`}
                >
                  {c.title}
                </span>
                <span
                  className={`px-1.5 py-0.5 rounded font-mono text-[10px] font-bold shrink-0 ${
                    enabled
                      ? 'bg-sky-600 text-white'
                      : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
                  }`}
                >
                  {enabled ? 'ON' : 'OFF'}
                </span>
              </div>
              <div className="mt-1 font-mono text-[10px] text-slate-600 dark:text-slate-400 truncate">
                {c.mechanicHint}
              </div>
              <div className="font-mono text-[10px] text-slate-500 dark:text-slate-500 truncate">
                {enabled ? c.learningHint : 'Trading & Learning OFF'}
              </div>
            </button>
          );
        })}
      </div>

      {activeCount === 0 && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-[11px] font-medium text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          All contract types are turned OFF. Live quotes, execution, shadow testing, and all learning programs are paused until you enable at least one contract toggle.
        </div>
      )}
    </div>
  );
}
