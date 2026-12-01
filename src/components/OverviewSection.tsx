import { useEffect, useState } from 'react';
import { ArrowUpRight, CheckCircle2, Clock, Layers, ShieldAlert } from 'lucide-react';
import { PHASE_ROADMAP, PROJECT_FILE_TREE } from '../data/learningCouncilData';
import {
  DEFAULT_WINDOW_TOGGLES,
  DerivSessionSnapshot,
  WindowToggleConfig,
  WorkspaceTab,
} from '../types/syndicate';
import { WindowTogglesBar } from './WindowTogglesBar';

interface OverviewSectionProps {
  snapshot: DerivSessionSnapshot | null;
  windowToggles?: WindowToggleConfig;
  onUpdateWindowToggles?: (patch: Partial<WindowToggleConfig>) => Promise<void> | void;
  onNavigate: (tab: WorkspaceTab) => void;
}

export function OverviewSection({
  snapshot,
  windowToggles = DEFAULT_WINDOW_TOGGLES,
  onUpdateWindowToggles,
  onNavigate,
}: OverviewSectionProps) {
  const [nowSec, setNowSec] = useState<number>(() => Math.floor(Date.now() / 1000));
  const [toggleBusy, setToggleBusy] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const allowFull5m = windowToggles.allowFull5mWindow;
  const allowLast3m = windowToggles.allowLast3mWindow;
  const hasExtended =
    windowToggles.allow15mWindow ||
    windowToggles.allow30mWindow ||
    windowToggles.allow1hWindow ||
    windowToggles.allow4hWindow;

  const activeList: string[] = [];
  if (allowLast3m) activeList.push('Last-3m');
  if (allowFull5m) activeList.push('Full-5m');
  if (windowToggles.allow15mWindow) activeList.push('15m');
  if (windowToggles.allow30mWindow) activeList.push('30m');
  if (windowToggles.allow1hWindow) activeList.push('1h');
  if (windowToggles.allow4hWindow) activeList.push('4h+');

  const elapsed = nowSec % 300;
  const remaining = 300 - elapsed;
  const isSettlementLock = elapsed >= 295 && !hasExtended;
  const isGateOpen =
    elapsed >= 295
      ? hasExtended
      : elapsed < 120
        ? allowFull5m || hasExtended
        : allowLast3m || allowFull5m || hasExtended;

  const subWindow = elapsed >= 295
    ? hasExtended
      ? `Multi-Window Active (${activeList.filter((l) => l !== 'Last-3m' && l !== 'Full-5m').join(' / ')}) · 5m Settlement Buffer`
      : 'Settlement Buffer [295s–300s] · New Entries Locked'
    : elapsed < 120
      ? allowFull5m
        ? elapsed < 60
          ? `Full-5m Open [0s–60s] · Active: ${activeList.join(' / ')}`
          : `Full-5m Build [60s–120s] · Active: ${activeList.join(' / ')}`
        : hasExtended
          ? `Multi-Window Active [${activeList.filter((l) => l !== 'Last-3m').join(' / ')}] · 5m Recon Collecting`
          : allowLast3m
            ? 'Minutes 0–2 · Reconnaissance & Trap Mapping'
            : 'All Execution Windows Turned Off'
      : allowLast3m || allowFull5m
        ? elapsed < 180
          ? `Early Last-3m (120s–180s)${hasExtended ? ` + ${activeList.join(' / ')}` : ' · Post-Sweep Hunt'}`
          : elapsed < 240
            ? `Mid Last-3m (180s–240s)${hasExtended ? ` + ${activeList.join(' / ')}` : ' · Drift-Away Confirmation'}`
            : `Ultra-Theta Crush (240s–295s)${hasExtended ? ` + ${activeList.join(' / ')}` : ' · Exponential FPT Decay'}`
        : hasExtended
          ? `Multi-Window Active (${activeList.join(' / ')})`
          : 'All Execution Windows Turned Off';

  const handleToggleChange = async (patch: Partial<WindowToggleConfig>) => {
    if (!onUpdateWindowToggles) return;
    setToggleBusy(true);
    try {
      await onUpdateWindowToggles(patch);
    } finally {
      setToggleBusy(false);
    }
  };

  const windowStartEpoch = nowSec - elapsed;
  const windowEndEpoch = windowStartEpoch + 300;
  const fmtClock = (epoch: number) =>
    new Date(epoch * 1000).toISOString().slice(11, 19) + ' UTC';

  return (
    <div className="space-y-8">
      {/* Primary Hero Anchor: 5-Minute Window Chronometrist & Phase 1 Status */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 md:p-8">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-6">
          <div className="space-y-3 max-w-2xl">
            <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Phases 1–4 Complete · Last-3-Minutes NOTOUCH Doctrine · Deriv API v3
            </p>
            <h1 className="text-2xl md:text-3xl font-semibold tracking-tight text-slate-900 dark:text-slate-50 text-balance">
              Autonomous 20-Agent NOTOUCH Trading & Research Syndicate
            </h1>
            <p className="text-sm md:text-base text-slate-600 dark:text-slate-300 leading-relaxed">
              Dedicated exclusively to Deriv No-Touch contracts entered inside the final 180 seconds of each 5-minute market cycle, pairing First-Passage Time survival math with real-time platform mirroring and counterfactual self-learning.
            </p>
            <div className="pt-2 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => onNavigate('deriv')}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                {snapshot?.activeAccount ? 'Open Deriv Bridge' : 'Sign in with Deriv'}
                <ArrowUpRight className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => onNavigate('warroom')}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Open Live War Room
              </button>
            </div>
          </div>

          {/* Live Chronometrist Telemetry Strip */}
          <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-5 min-w-[300px] bg-slate-50 dark:bg-slate-950/60 space-y-4">
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
              <span>5-Minute Cycle Clock</span>
              <span className="font-mono tabular-nums">{fmtClock(windowStartEpoch)} – {fmtClock(windowEndEpoch)}</span>
            </div>

            <div className="flex items-baseline justify-between">
              <div>
                <div className="text-xs text-slate-500 dark:text-slate-400">Elapsed / Remaining</div>
                <div className="text-2xl font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                  {String(elapsed).padStart(3, '0')}s <span className="text-slate-400">/</span>{' '}
                  <span className={isGateOpen ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}>
                    {String(remaining).padStart(3, '0')}s
                  </span>
                </div>
              </div>
              <div className="text-right">
                <div className="text-xs text-slate-500 dark:text-slate-400">Gate State</div>
                <div
                  className={`text-sm font-semibold ${
                    isGateOpen
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-amber-600 dark:text-amber-400'
                  }`}
                >
                  {isGateOpen
                    ? elapsed < 120 && allowFull5m
                      ? 'FULL-5M OPEN'
                      : (elapsed < 120 || elapsed >= 295 || (!allowLast3m && !allowFull5m)) && hasExtended
                        ? 'MULTI-WINDOW OPEN'
                        : 'SNIPER ZONE OPEN'
                    : isSettlementLock
                      ? 'SETTLEMENT LOCK'
                      : activeList.length === 0
                        ? 'WINDOWS OFF'
                        : 'RECON LOCKED'}
                </div>
              </div>
            </div>

            {/* Progress Bar across 0-120s Recon vs 120-300s Sniper */}
            <div className="space-y-1.5">
              <div className="relative h-2 w-full rounded bg-slate-200 dark:bg-slate-800 overflow-hidden">
                {!allowFull5m && !hasExtended && (
                  <div
                    className="absolute inset-y-0 left-0 bg-amber-500/40 border-r border-amber-500"
                    style={{ width: '40%' }}
                  />
                )}
                <div
                  className={`absolute inset-y-0 left-0 transition-all duration-300 ${
                    isGateOpen ? 'bg-emerald-600 dark:bg-emerald-500' : 'bg-amber-600 dark:bg-amber-500'
                  }`}
                  style={{ width: `${(elapsed / 300) * 100}%` }}
                />
              </div>
              <div className="flex justify-between text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                <span>{allowFull5m ? '0s Full-5m' : hasExtended ? '0s Multi' : '0s Recon'}</span>
                <span>120s Gate</span>
                <span>240s Ultra</span>
                <span>300s Close</span>
              </div>
            </div>

            <div className="pt-1 border-t border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-700 dark:text-slate-300">
              {subWindow}
            </div>
          </div>
        </div>

        {onUpdateWindowToggles && (
          <div className="mt-6 pt-5 border-t border-slate-200 dark:border-slate-800">
            <WindowTogglesBar
              compact
              toggles={windowToggles}
              busy={toggleBusy}
              onChange={handleToggleChange}
            />
          </div>
        )}
      </section>

      {/* 4-Column Quantitative KPI / Doctrine Strip */}
      <section className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-5 space-y-1.5">
          <div className="text-xs text-slate-500 dark:text-slate-400">Archetype 1 · Min 2–5</div>
          <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">Post-Sweep Exhaustion Shield</div>
          <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            Anchors barrier behind swept Min 0–2 liquidity extremes once tick kinetic velocity decelerates.
          </p>
        </div>
        <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-5 space-y-1.5">
          <div className="text-xs text-slate-500 dark:text-slate-400">Archetype 2 · Min 2–5</div>
          <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">Unilateral Drift-Away Shield</div>
          <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            Places opposite-side barrier behind structural support/resistance when order-flow momentum aligns.
          </p>
        </div>
        <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-5 space-y-1.5">
          <div className="text-xs text-slate-500 dark:text-slate-400">Archetype 3 · Min 4–5</div>
          <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">Theta Crush Compression</div>
          <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            Exploits exponential First-Passage Time probability decay when realized micro-volatility collapses.
          </p>
        </div>
        <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-5 space-y-1.5">
          <div className="text-xs text-slate-500 dark:text-slate-400">Archetype 4 · Live Guardian</div>
          <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">Best Way Out Early Rescue</div>
          <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            Agent 16 monitors proposal_open_contract tick-by-tick to lock Theta gains or abort velocity spikes.
          </p>
        </div>
      </section>

      {/* Two-Column Split: Phased Execution Roadmap & Complete File Architecture */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        <div className="lg:col-span-7 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-5">
          <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">Phased Build Progression</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Phase 1 built in full · Awaiting your confirmation before Phase 2
              </p>
            </div>
            <Layers className="w-4 h-4 text-slate-400" />
          </div>

          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {PHASE_ROADMAP.map((item) => (
              <div key={item.phase} className="py-4 first:pt-0 last:pb-0 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    {item.phase}: {item.title}
                  </div>
                  <div className="flex items-center gap-1.5 text-xs font-medium">
                    {item.status === 'COMPLETED' ? (
                      <>
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                        <span className="text-emerald-600 dark:text-emerald-400">Completed</span>
                      </>
                    ) : item.status === 'NEXT_AWAITING_CONFIRMATION' ? (
                      <>
                        <Clock className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                        <span className="text-amber-600 dark:text-amber-400">Next on Confirmation</span>
                      </>
                    ) : (
                      <>
                        <ShieldAlert className="w-3.5 h-3.5 text-slate-400" />
                        <span className="text-slate-500 dark:text-slate-400">Queued</span>
                      </>
                    )}
                  </div>
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">{item.summary}</p>
                <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                  {item.modules.join(' · ')}
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="lg:col-span-5 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 flex flex-col justify-between space-y-4">
          <div className="space-y-3">
            <div className="border-b border-slate-200 dark:border-slate-800 pb-4">
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">Project File Architecture</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Dual-runtime Python FastAPI modules + live Node/Vite Control Plane
              </p>
            </div>
            <pre className="text-xs leading-relaxed bg-slate-950 text-slate-200 rounded-lg p-4 overflow-x-auto border border-slate-800">
              {PROJECT_FILE_TREE}
            </pre>
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 pt-2 border-t border-slate-200 dark:border-slate-800">
            All Phase 1 Python modules (config.py, deriv_oauth_and_ws.py, brain_router.py, requirements.txt) and Cloud Run/Vercel manifests are written at workspace root.
          </div>
        </div>
      </section>
    </div>
  );
}
