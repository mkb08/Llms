import { Clock, Layers, Sparkles } from 'lucide-react';
import { DEFAULT_WINDOW_TOGGLES, WindowToggleConfig } from '../types/syndicate';

export interface WindowTogglesBarProps {
  toggles: WindowToggleConfig;
  busy?: boolean;
  compact?: boolean;
  onChange: (patch: Partial<WindowToggleConfig>) => void | Promise<void>;
}

const WINDOW_DEFS: {
  key: keyof WindowToggleConfig;
  title: string;
  shortTitle: string;
  windowHint: string;
  horizonHint: string;
}[] = [
  {
    key: 'allowLast3mWindow',
    title: 'Last-3m Sniper',
    shortTitle: 'Last-3m',
    windowHint: '120s–295s gate',
    horizonHint: '2m–3m contracts',
  },
  {
    key: 'allowFull5mWindow',
    title: 'Full 5-Min',
    shortTitle: 'Full 5m',
    windowHint: '0s–295s full cycle',
    horizonHint: '2m–5m contracts',
  },
  {
    key: 'allow15mWindow',
    title: '15-Min Window',
    shortTitle: '15m',
    windowHint: 'Always scanning',
    horizonHint: '15m horizon',
  },
  {
    key: 'allow30mWindow',
    title: '30-Min Window',
    shortTitle: '30m',
    windowHint: 'Always scanning',
    horizonHint: '30m horizon',
  },
  {
    key: 'allow1hWindow',
    title: '1-Hour Window',
    shortTitle: '1h',
    windowHint: 'Always scanning',
    horizonHint: '60m horizon',
  },
  {
    key: 'allow4hWindow',
    title: '4-Hour+ Extended',
    shortTitle: '4h+',
    windowHint: 'Always scanning',
    horizonHint: '2h–4h intraday',
  },
];

export function extractWindowToggles(
  src?: Partial<WindowToggleConfig> | null,
  fallbackFull5m = false
): WindowToggleConfig {
  return {
    allowLast3mWindow:
      typeof src?.allowLast3mWindow === 'boolean'
        ? src.allowLast3mWindow
        : DEFAULT_WINDOW_TOGGLES.allowLast3mWindow,
    allowFull5mWindow:
      typeof src?.allowFull5mWindow === 'boolean' ? src.allowFull5mWindow : fallbackFull5m,
    allow15mWindow: Boolean(src?.allow15mWindow),
    allow30mWindow: Boolean(src?.allow30mWindow),
    allow1hWindow: Boolean(src?.allow1hWindow),
    allow4hWindow: Boolean(src?.allow4hWindow),
  };
}

export function WindowTogglesBar({
  toggles,
  busy = false,
  compact = false,
  onChange,
}: WindowTogglesBarProps) {
  const activeCount = WINDOW_DEFS.filter((d) => toggles[d.key]).length;
  const allOn = activeCount === WINDOW_DEFS.length;
  const isDefaultOnly =
    toggles.allowLast3mWindow &&
    !toggles.allowFull5mWindow &&
    !toggles.allow15mWindow &&
    !toggles.allow30mWindow &&
    !toggles.allow1hWindow &&
    !toggles.allow4hWindow;

  const enableAll = () =>
    void onChange({
      allowLast3mWindow: true,
      allowFull5mWindow: true,
      allow15mWindow: true,
      allow30mWindow: true,
      allow1hWindow: true,
      allow4hWindow: true,
    });

  const resetLast3mOnly = () =>
    void onChange({
      allowLast3mWindow: true,
      allowFull5mWindow: false,
      allow15mWindow: false,
      allow30mWindow: false,
      allow1hWindow: false,
      allow4hWindow: false,
    });

  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-950/70 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {compact ? (
            <Clock className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
          ) : (
            <Layers className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
          )}
          <div className="min-w-0">
            <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
              Execution Windows &amp; Horizon Toggles ({activeCount}/6 Active)
            </div>
            {!compact && (
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                Toggle any combination of Deriv NOTOUCH horizons. Live Auto-Trading, 20 Agents &amp; Shadow Matrix respect every switch immediately.
              </div>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy || allOn}
            onClick={enableAll}
            className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-[11px] font-semibold transition-colors cursor-pointer whitespace-nowrap ${
              allOn
                ? 'bg-emerald-600 text-white opacity-90'
                : 'bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white disabled:opacity-60'
            }`}
          >
            <Sparkles className="w-3 h-3" />
            {allOn ? 'All Windows ON' : 'Turn All Windows ON'}
          </button>
          <button
            type="button"
            disabled={busy || isDefaultOnly}
            onClick={resetLast3mOnly}
            className="px-2.5 py-1.5 rounded-md text-[11px] font-semibold border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-white dark:hover:bg-slate-900 disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            Last-3m Only
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
        {WINDOW_DEFS.map((w) => {
          const enabled = Boolean(toggles[w.key]);
          return (
            <button
              key={w.key}
              type="button"
              role="switch"
              aria-checked={enabled}
              aria-label={`Toggle ${w.title}`}
              disabled={busy}
              onClick={() => void onChange({ [w.key]: !enabled })}
              className={`text-left rounded-lg border p-2.5 transition-all cursor-pointer disabled:opacity-60 ${
                enabled
                  ? 'border-emerald-500 bg-emerald-50/90 dark:bg-emerald-950/40 dark:border-emerald-600 shadow-xs'
                  : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-slate-300 dark:hover:border-slate-700'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span
                  className={`text-xs font-semibold truncate ${
                    enabled
                      ? 'text-emerald-900 dark:text-emerald-200'
                      : 'text-slate-800 dark:text-slate-200'
                  }`}
                >
                  {compact ? w.shortTitle : w.title}
                </span>
                <span
                  className={`px-1.5 py-0.5 rounded font-mono text-[10px] font-bold shrink-0 ${
                    enabled
                      ? 'bg-emerald-600 text-white'
                      : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
                  }`}
                >
                  {enabled ? 'ON' : 'OFF'}
                </span>
              </div>
              <div className="mt-1 font-mono text-[10px] text-slate-600 dark:text-slate-400 truncate">
                {w.windowHint}
              </div>
              {!compact && (
                <div className="font-mono text-[10px] text-slate-500 dark:text-slate-500 truncate">
                  {w.horizonHint}
                </div>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
