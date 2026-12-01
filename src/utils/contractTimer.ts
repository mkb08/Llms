export type ContractTimerPhase =
  | 'ACTIVE'
  | 'MID'
  | 'THETA_LOCK'
  | 'FINAL'
  | 'AT_RISK'
  | 'SETTLING'
  | 'UNKNOWN';

export interface ContractTimerState {
  hasExpiry: boolean;
  isTickBased: boolean;
  startSec: number | null;
  expirySec: number | null;
  totalDurationSec: number | null;
  elapsedSec: number | null;
  remainingSec: number | null;
  progressPct: number | null;
  tickCount: number | null;
  tickPassed: number | null;
  countdownText: string;
  durationText: string | null;
  expiryClockText: string | null;
  phase: ContractTimerPhase;
  phaseLabel: string;
  tone: 'emerald' | 'sky' | 'amber' | 'rose' | 'slate';
  cushionPct: number | null;
}

export function parseShortcodeTiming(shortcode: unknown): {
  startSec: number | null;
  expirySec: number | null;
} {
  if (typeof shortcode !== 'string' || !shortcode.trim()) {
    return { startSec: null, expirySec: null };
  }
  const tokens = shortcode.split('_');
  const epochs: number[] = [];
  for (const token of tokens) {
    if (/^\d{9,11}$/.test(token)) {
      const val = Number(token);
      if (Number.isFinite(val) && val >= 1_000_000_000 && val <= 9_999_999_999) {
        epochs.push(val);
      }
    }
  }
  if (epochs.length >= 2) {
    const startSec = epochs[0];
    const expirySec = epochs[epochs.length - 1];
    if (expirySec > startSec) {
      return { startSec, expirySec };
    }
    return { startSec: null, expirySec };
  }
  if (epochs.length === 1) {
    return { startSec: null, expirySec: epochs[0] };
  }
  return { startSec: null, expirySec: null };
}

export function parseLongcodeDurationSec(longcode: unknown): number | null {
  if (typeof longcode !== 'string' || !longcode.trim()) return null;
  const match = longcode.match(/(\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)/i);
  if (!match) return null;
  const raw = Number(match[1]);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const unit = match[2].toLowerCase();
  if (unit.startsWith('sec')) return Math.round(raw);
  if (unit.startsWith('min')) return Math.round(raw * 60);
  if (unit.startsWith('h')) return Math.round(raw * 3600);
  if (unit.startsWith('d')) return Math.round(raw * 86400);
  return null;
}

export function formatCountdownSeconds(remainingSec: number): string {
  const clamped = Math.max(0, Math.ceil(remainingSec));
  const hrs = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatDurationLabel(totalDurationSec: number | null): string | null {
  if (totalDurationSec === null || !Number.isFinite(totalDurationSec) || totalDurationSec <= 0) {
    return null;
  }
  if (totalDurationSec < 60) return `${Math.round(totalDurationSec)}s`;
  if (totalDurationSec % 60 === 0 && totalDurationSec < 3600) {
    return `${Math.round(totalDurationSec / 60)}m`;
  }
  const mins = Math.floor(totalDurationSec / 60);
  const secs = Math.round(totalDurationSec % 60);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function positiveEpoch(val: unknown): number | null {
  const n = Number(val);
  return Number.isFinite(n) && n > 1_000_000_000 ? n : null;
}

export function computeContractTimerState(
  contract: Record<string, unknown>,
  nowMs: number,
  serverOffsetMs = 0,
  profitOverride?: number
): ContractTimerState {
  const nowSec = (nowMs + serverOffsetMs) / 1000;
  const sc = parseShortcodeTiming(contract.shortcode);
  const longcodeDurSec = parseLongcodeDurationSec(contract.longcode);

  const startSec =
    positiveEpoch(contract.date_start) ??
    positiveEpoch(contract.purchase_time) ??
    sc.startSec;

  const rawExpiry =
    positiveEpoch(contract.date_expiry) ??
    positiveEpoch(contract.expiry_time) ??
    sc.expirySec;

  const expirySec =
    rawExpiry ??
    (startSec !== null && longcodeDurSec !== null ? startSec + longcodeDurSec : null);

  const tickCountRaw = Number(contract.tick_count ?? 0);
  const tickPassedRaw = Number(contract.tick_passed ?? 0);
  const isTickBased = Number.isFinite(tickCountRaw) && tickCountRaw > 0 && expirySec === null;

  const totalDurationSec =
    startSec !== null && expirySec !== null && expirySec > startSec
      ? Math.round(expirySec - startSec)
      : longcodeDurSec;

  const elapsedSec =
    startSec !== null ? Math.max(0, nowSec - startSec) : null;

  const remainingSec =
    expirySec !== null ? Math.max(0, expirySec - nowSec) : null;

  let progressPct: number | null = null;
  if (totalDurationSec !== null && totalDurationSec > 0) {
    if (remainingSec !== null) {
      progressPct = Math.max(
        0,
        Math.min(100, ((totalDurationSec - remainingSec) / totalDurationSec) * 100)
      );
    } else if (elapsedSec !== null) {
      progressPct = Math.max(0, Math.min(100, (elapsedSec / totalDurationSec) * 100));
    }
  } else if (isTickBased && tickCountRaw > 0) {
    progressPct = Math.max(0, Math.min(100, (tickPassedRaw / tickCountRaw) * 100));
  }

  const isSold =
    Number(contract.is_sold ?? 0) === 1 ||
    (contract.status !== undefined && String(contract.status) !== 'open');

  const spot = Number(contract.current_spot ?? 0);
  const entrySpot = Number(contract.entry_spot ?? 0);
  const barrier = Number(contract.barrier ?? 0);
  const cushionPct =
    Number.isFinite(spot) && spot > 0 && Number.isFinite(barrier) && barrier > 0
      ? Math.abs(barrier - spot) / spot
      : null;

  const cushionVsEntry =
    Number.isFinite(spot) &&
    spot > 0 &&
    Number.isFinite(entrySpot) &&
    entrySpot > 0 &&
    Number.isFinite(barrier) &&
    barrier > 0
      ? Math.abs(barrier - spot) / Math.max(1e-9, Math.abs(barrier - entrySpot))
      : null;

  const buyPrice = Number(contract.buy_price ?? 0);
  const profit = profitOverride !== undefined ? profitOverride : Number(contract.profit ?? 0);
  const profitRatio = buyPrice > 0 && Number.isFinite(profit) ? profit / buyPrice : 0;

  let phase: ContractTimerPhase = 'UNKNOWN';
  let phaseLabel = 'Live';
  let tone: ContractTimerState['tone'] = 'slate';

  if (isSold || (remainingSec !== null && remainingSec <= 0)) {
    phase = 'SETTLING';
    phaseLabel = 'Settling';
    tone = 'slate';
  } else if (cushionVsEntry !== null && cushionVsEntry <= 0.28 && profitRatio < 0) {
    phase = 'AT_RISK';
    phaseLabel = 'Barrier Close';
    tone = 'rose';
  } else if (remainingSec !== null && remainingSec <= 15) {
    phase = 'FINAL';
    phaseLabel = profitRatio >= 0 ? 'Final Dash' : 'Final Hold';
    tone = profitRatio >= 0 ? 'emerald' : 'amber';
  } else if (
    (progressPct !== null && progressPct >= 62) ||
    (remainingSec !== null &&
      totalDurationSec !== null &&
      remainingSec <= Math.min(35, totalDurationSec * 0.38))
  ) {
    phase = 'THETA_LOCK';
    phaseLabel = 'Theta Lock';
    tone = profitRatio >= -0.05 ? 'emerald' : 'amber';
  } else if (progressPct !== null && progressPct >= 22) {
    phase = 'MID';
    phaseLabel = 'Cruising';
    tone = 'sky';
  } else if (remainingSec !== null || isTickBased) {
    phase = 'ACTIVE';
    phaseLabel = 'Early Window';
    tone = 'slate';
  }

  let countdownText = '--:--';
  if (isTickBased) {
    const leftTicks = Math.max(0, tickCountRaw - tickPassedRaw);
    countdownText = `${leftTicks}/${tickCountRaw} ticks`;
  } else if (remainingSec !== null) {
    countdownText = remainingSec <= 0 ? '00:00' : formatCountdownSeconds(remainingSec);
  }

  let expiryClockText: string | null = null;
  if (expirySec !== null) {
    try {
      expiryClockText = new Date(expirySec * 1000).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch {
      expiryClockText = null;
    }
  }

  return {
    hasExpiry: expirySec !== null,
    isTickBased,
    startSec,
    expirySec,
    totalDurationSec,
    elapsedSec,
    remainingSec,
    progressPct,
    tickCount: isTickBased ? tickCountRaw : null,
    tickPassed: isTickBased ? tickPassedRaw : null,
    countdownText,
    durationText: formatDurationLabel(totalDurationSec),
    expiryClockText,
    phase,
    phaseLabel,
    tone,
    cushionPct,
  };
}
