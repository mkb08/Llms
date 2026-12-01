import { useEffect, useRef, useState } from 'react';
import { Clock } from 'lucide-react';
import { computeContractTimerState, type ContractTimerState } from '../utils/contractTimer';

// Shared 1Hz clock bus so all open-position timers tick in sync with a single interval.
const listeners = new Set<(now: number) => void>();
let sharedInterval: ReturnType<typeof setInterval> | null = null;

function subscribeSecondClock(fn: (now: number) => void): () => void {
  listeners.add(fn);
  if (!sharedInterval) {
    sharedInterval = setInterval(() => {
      const now = Date.now();
      for (const listener of listeners) {
        listener(now);
      }
    }, 1000);
  }
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0 && sharedInterval) {
      clearInterval(sharedInterval);
      sharedInterval = null;
    }
  };
}

interface OpenPositionTimerProps {
  contract: Record<string, unknown>;
  serverTs?: number;
  profit?: number;
}

const TONE_TEXT: Record<ContractTimerState['tone'], string> = {
  emerald: 'text-emerald-600 dark:text-emerald-400',
  sky: 'text-sky-600 dark:text-sky-400',
  amber: 'text-amber-600 dark:text-amber-400',
  rose: 'text-rose-600 dark:text-rose-400',
  slate: 'text-slate-600 dark:text-slate-300',
};

const TONE_BAR: Record<ContractTimerState['tone'], string> = {
  emerald: 'bg-emerald-500',
  sky: 'bg-sky-500',
  amber: 'bg-amber-500',
  rose: 'bg-rose-500',
  slate: 'bg-slate-400 dark:bg-slate-500',
};

export function OpenPositionTimer({ contract, serverTs, profit }: OpenPositionTimerProps) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const offsetRef = useRef<number>(0);

  useEffect(() => {
    if (typeof serverTs === 'number' && Number.isFinite(serverTs) && serverTs > 1_000_000_000_000) {
      const diff = serverTs - Date.now();
      // Compensate meaningfully when client clock differs from server by >800ms.
      offsetRef.current = Math.abs(diff) > 800 ? diff : 0;
    }
  }, [serverTs]);

  useEffect(() => {
    return subscribeSecondClock((now) => setNowMs(now));
  }, []);

  const timer = computeContractTimerState(contract, nowMs, offsetRef.current, profit);

  if (!timer.hasExpiry && !timer.isTickBased) {
    return null;
  }

  return (
    <div className="mt-1.5 space-y-1 max-w-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] font-mono tabular-nums">
        <span className={`inline-flex items-center gap-1 font-semibold ${TONE_TEXT[timer.tone]}`}>
          <Clock className="w-3 h-3 shrink-0" />
          {timer.phase === 'SETTLING' ? 'Settling...' : `${timer.countdownText} left`}
        </span>
        {timer.durationText && (
          <span className="text-slate-400 dark:text-slate-500">/ {timer.durationText}</span>
        )}
        <span className={`font-sans font-medium ${TONE_TEXT[timer.tone]}`}>
          · {timer.phaseLabel}
        </span>
        {timer.expiryClockText && timer.phase !== 'SETTLING' && (
          <span className="text-slate-400 dark:text-slate-500">· closes {timer.expiryClockText}</span>
        )}
      </div>
      {timer.progressPct !== null && (
        <div className="h-1 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
          <div
            className={`h-full transition-all duration-500 ${TONE_BAR[timer.tone]}`}
            style={{ width: `${Math.max(2, Math.round(timer.progressPct))}%` }}
          />
        </div>
      )}
    </div>
  );
}
