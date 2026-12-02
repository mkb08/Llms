import MarketPolicyControls from './MarketPolicyControls';
import { OpenPositionTimer } from './OpenPositionTimer';
import { WindowTogglesBar, extractWindowToggles } from './WindowTogglesBar';
import { ContractTogglesBar, extractContractToggles } from './ContractTogglesBar';
import { useEffect, useRef, useState } from 'react';
import { Activity, AlertTriangle, Pause, Play, RefreshCw, ScrollText, Search, ShieldAlert, ShieldCheck, Sparkles, Square, Trash2 } from 'lucide-react';
import {
  ContractToggleConfig,
  DEFAULT_CONTRACT_TOGGLES,
  DEFAULT_WINDOW_TOGGLES,
  DerivSessionSnapshot,
  LearningStateSummary,
  SystemLogEntry,
  SystemLogLevel,
  TickFrame,
  WarRoomMode,
  WarRoomStateSnapshot,
  WindowToggleConfig,
} from '../types/syndicate';

interface WarRoomSectionProps {
  sessionId: string | null;
  derivSnapshot: DerivSessionSnapshot | null;
  liveWarRoomState: WarRoomStateSnapshot | null;
  liveTicks?: Record<string, TickFrame>;
  wsConnected?: boolean;
  onSnapshotUpdate?: (snapshot: DerivSessionSnapshot) => void;
  onWarRoomStateUpdate?: (state: WarRoomStateSnapshot) => void;
  onNavigateToDeriv?: () => void;
}

function summarizeWindows(toggles: WindowToggleConfig): string {
  const active: string[] = [];
  if (toggles.allowLast3mWindow) active.push('Last-3m');
  if (toggles.allowFull5mWindow) active.push('Full-5m');
  if (toggles.allow15mWindow) active.push('15m');
  if (toggles.allow30mWindow) active.push('30m');
  if (toggles.allow1hWindow) active.push('1h');
  if (toggles.allow4hWindow) active.push('4h+');
  return active.length > 0 ? active.join(' · ') : 'All Windows OFF';
}

function summarizeContracts(toggles: ContractToggleConfig): string {
  const active: string[] = [];
  if (toggles.allowNotouch) active.push('NOTOUCH');
  if (toggles.allowOnetouch) active.push('ONETOUCH');
  if (toggles.allowRangeDual) active.push('RANGE/UPORDOWN');
  if (toggles.allowExpiryDual) active.push('EXPIRY DUAL');
  if (toggles.allowCallPut) active.push('CALLE/PUTE');
  if (toggles.allowAccu) active.push('ACCU');
  return active.length > 0 ? active.join(' · ') : 'All Contracts OFF';
}

export function WarRoomSection({
  sessionId,
  derivSnapshot,
  liveWarRoomState,
  liveTicks = {},
  wsConnected = false,
  onSnapshotUpdate,
  onWarRoomStateUpdate,
  onNavigateToDeriv,
}: WarRoomSectionProps) {
  const [state, setState] = useState<WarRoomStateSnapshot | null>(liveWarRoomState);
  const [learning, setLearning] = useState<LearningStateSummary | null>(null);
  const [symbol, setSymbol] = useState('R_100');
  const [autoSelectMarket, setAutoSelectMarket] = useState(true);
  const [windowToggles, setWindowToggles] = useState<WindowToggleConfig>(() =>
    liveWarRoomState?.settings
      ? extractWindowToggles(liveWarRoomState.settings, Boolean(liveWarRoomState.settings.allowFull5mWindow))
      : DEFAULT_WINDOW_TOGGLES
  );
  const [contractToggles, setContractToggles] = useState<ContractToggleConfig>(() =>
    liveWarRoomState?.settings
      ? extractContractToggles(liveWarRoomState.settings)
      : DEFAULT_CONTRACT_TOGGLES
  );
  const [stake, setStake] = useState('10');
  const [maxPositions, setMaxPositions] = useState('1');
  const [tpPct, setTpPct] = useState('14');
  const [rescuePct, setRescuePct] = useState('20');
  const [busy, setBusy] = useState(false);
  const [switchingAccount, setSwitchingAccount] = useState(false);
  const [sellingCid, setSellingCid] = useState<number | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [pendingRealConfirm, setPendingRealConfirm] = useState(false);
  const [logs, setLogs] = useState<SystemLogEntry[]>(liveWarRoomState?.systemLogs ?? []);
  const [logsPaused, setLogsPaused] = useState(false);
  const [logFilter, setLogFilter] = useState<'ALL' | SystemLogLevel>('ALL');
  const [logQuery, setLogQuery] = useState('');
  const [clearingLogs, setClearingLogs] = useState(false);
  const configSeqRef = useRef(0);
  // Untouched inputs are hydrated from the saved strict settings; user edits are never clobbered by polling.
  const inputsDirtyRef = useRef(false);

  const parsePositionsInput = (raw: string): number | null => {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return parsed >= 1 && parsed <= 20 ? parsed : null;
  };

  useEffect(() => {
    if (liveWarRoomState) {
      setState(liveWarRoomState);
      if (!logsPaused && Array.isArray(liveWarRoomState.systemLogs)) {
        setLogs(liveWarRoomState.systemLogs);
      }
      if (liveWarRoomState.settings.autoSelectMarket) {
        setSymbol(liveWarRoomState.settings.symbol);
      }
      if (!inputsDirtyRef.current) {
        setStake(liveWarRoomState.settings.stake.toFixed(2));
        setMaxPositions(String(liveWarRoomState.settings.maxOpenPositions));
        setWindowToggles(
          extractWindowToggles(
            liveWarRoomState.settings,
            Boolean(liveWarRoomState.settings.allowFull5mWindow)
          )
        );
        setContractToggles(extractContractToggles(liveWarRoomState.settings));
      }
    }
  }, [liveWarRoomState, logsPaused]);

  useEffect(() => {
    if (!savedNotice) return;
    const timer = setTimeout(() => setSavedNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [savedNotice]);

  const fetchAll = async () => {
    const seqAtStart = configSeqRef.current;
    const headers: Record<string, string> = {};
    if (sessionId) headers.Authorization = `Bearer ${sessionId}`;

    try {
      const requests: Promise<Response>[] = [
        fetch('/api/war-room/state', { headers }),
        fetch('/api/learning/state'),
      ];
      if (sessionId) {
        requests.push(fetch('/api/deriv/snapshot', { headers }));
      }

      const results = await Promise.allSettled(requests);
      if (seqAtStart !== configSeqRef.current) {
        // Discard stale poll that started before a Start/Stop/Config mutation
        return;
      }

      const wRes = results[0]?.status === 'fulfilled' ? results[0].value : null;
      const lRes = results[1]?.status === 'fulfilled' ? results[1].value : null;
      const dRes = results[2]?.status === 'fulfilled' ? results[2].value : null;

      if (wRes?.ok) {
        const wData = (await wRes.json()) as WarRoomStateSnapshot;
        setState(wData);
        onWarRoomStateUpdate?.(wData);
        if (!logsPaused && Array.isArray(wData.systemLogs)) {
          setLogs(wData.systemLogs);
        }
        if (wData.settings.autoSelectMarket) {
          setSymbol(wData.settings.symbol);
        }
        if (!inputsDirtyRef.current) {
          setStake(wData.settings.stake.toFixed(2));
          setMaxPositions(String(wData.settings.maxOpenPositions));
          setWindowToggles(
            extractWindowToggles(wData.settings, Boolean(wData.settings.allowFull5mWindow))
          );
          setContractToggles(extractContractToggles(wData.settings));
        }
        if (wData.sessionExpired && sessionId) {
          setErrMsg('Backend session expired or restarted. Reconnect your Deriv account in Deriv Bridge to continue.');
        }
      }
      if (lRes?.ok) {
        setLearning((await lRes.json()) as LearningStateSummary);
      }
      if (dRes?.ok && onSnapshotUpdate) {
        const dData = (await dRes.json()) as DerivSessionSnapshot;
        onSnapshotUpdate(dData);
      }
    } catch {
      // Transient network hiccup / backend restart; next interval retries cleanly
    }
  };

  useEffect(() => {
    void fetchAll();
    const intervalMs = wsConnected ? 20000 : 8000;
    const timer = setInterval(() => {
      if (!document.hidden) {
        void fetchAll();
      }
    }, intervalMs);
    return () => clearInterval(timer);
  }, [sessionId, wsConnected]);

  const pushConfig = async (
    mode: WarRoomMode,
    overrideAuto?: boolean,
    overrideSymbol?: string,
    confirmedReal = false
  ) => {
    const parsedStake = Number(stake);
    if (Number.isNaN(parsedStake) || parsedStake < 0.35 || parsedStake > 50000) {
      setErrMsg('Fixed stake must be between 0.35 and 50000.');
      return;
    }
    const parsedMaxPositions = parsePositionsInput(maxPositions);
    if (parsedMaxPositions === null) {
      setErrMsg('Max open positions must be a whole number between 1 and 20.');
      return;
    }
    if (mode === 'AUTONOMOUS' && (!sessionId || !derivSnapshot?.connected || !derivSnapshot.activeAccount)) {
      setErrMsg('Connect your Deriv Demo or Real account in Deriv Bridge before starting Live Auto-Trading.');
      return;
    }
    if (mode === 'AUTONOMOUS' && (state?.autoTradeMarkets.length ?? 0) === 0) {
      setErrMsg('Select and save at least one market before starting Auto-Trading.');
      return;
    }
    if (
      mode === 'AUTONOMOUS' &&
      derivSnapshot?.activeAccount &&
      !derivSnapshot.activeAccount.isVirtual &&
      !confirmedReal &&
      !isRunning
    ) {
      setErrMsg(null);
      setPendingRealConfirm(true);
      return;
    }
    setPendingRealConfirm(false);

    const nextAuto = overrideAuto ?? autoSelectMarket;
    const allowedMarkets = state?.autoTradeMarkets ?? [];
    const requestedSymbol = (overrideSymbol ?? symbol).trim();
    const nextSym = nextAuto
      ? requestedSymbol
      : allowedMarkets.includes(requestedSymbol)
        ? requestedSymbol
        : allowedMarkets[0] ?? '';

    configSeqRef.current += 1;
    setBusy(true);
    setErrMsg(null);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
      const res = await fetch('/api/war-room/config', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          symbol: nextSym,
          autoSelectMarket: nextAuto,
          stake: Number(parsedStake.toFixed(2)),
          maxOpenPositions: parsedMaxPositions,
          mode,
          takeProfitRatio: (Number(tpPct) || 14) / 100,
          rescueDistanceRatio: (Number(rescuePct) || 20) / 100,
          ...windowToggles,
          ...contractToggles,
        }),
      });
      const data = (await res.json()) as WarRoomStateSnapshot & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Failed to update War Room.');
      setState(data);
      onWarRoomStateUpdate?.(data);
      setWindowToggles(
        extractWindowToggles(data.settings, Boolean(data.settings.allowFull5mWindow))
      );
      setContractToggles(extractContractToggles(data.settings));
      inputsDirtyRef.current = false;
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Mode update failed.');
    } finally {
      setBusy(false);
    }
  };

  const saveStrictSettings = async () => {
    const parsedStake = Number(stake);
    if (Number.isNaN(parsedStake) || parsedStake < 0.35 || parsedStake > 50000) {
      setErrMsg('Fixed stake must be between 0.35 and 50000.');
      return;
    }
    const parsedMaxPositions = parsePositionsInput(maxPositions);
    if (parsedMaxPositions === null) {
      setErrMsg('Max open positions must be a whole number between 1 and 20.');
      return;
    }

    configSeqRef.current += 1;
    setBusy(true);
    setErrMsg(null);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
      const res = await fetch('/api/war-room/config', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          stake: Number(parsedStake.toFixed(2)),
          maxOpenPositions: parsedMaxPositions,
          ...windowToggles,
          ...contractToggles,
        }),
      });
      const data = (await res.json()) as WarRoomStateSnapshot & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Failed to save stake & max open positions.');
      setState(data);
      onWarRoomStateUpdate?.(data);
      inputsDirtyRef.current = false;
      setStake(data.settings.stake.toFixed(2));
      setMaxPositions(String(data.settings.maxOpenPositions));
      const updatedToggles = extractWindowToggles(
        data.settings,
        Boolean(data.settings.allowFull5mWindow)
      );
      const updatedContracts = extractContractToggles(data.settings);
      setWindowToggles(updatedToggles);
      setContractToggles(updatedContracts);
      setSavedNotice(
        `Saved: stake ${data.settings.stake.toFixed(2)} ${currency} · max ${data.settings.maxOpenPositions} open position${
          data.settings.maxOpenPositions === 1 ? '' : 's'
        } · Windows: ${summarizeWindows(updatedToggles)} · Contracts: ${summarizeContracts(updatedContracts)}`
      );
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Save failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateWindowToggles = async (patch: Partial<WindowToggleConfig>) => {
    const prevToggles = windowToggles;
    const nextToggles = { ...prevToggles, ...patch };
    setWindowToggles(nextToggles);
    configSeqRef.current += 1;
    setBusy(true);
    setErrMsg(null);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
      const res = await fetch('/api/war-room/config', {
        method: 'POST',
        headers,
        body: JSON.stringify(nextToggles),
      });
      const data = (await res.json()) as WarRoomStateSnapshot & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Failed to update Execution Windows.');
      setState(data);
      onWarRoomStateUpdate?.(data);
      const savedToggles = extractWindowToggles(
        data.settings,
        Boolean(data.settings.allowFull5mWindow)
      );
      setWindowToggles(savedToggles);
      setSavedNotice(`Active Execution Windows: ${summarizeWindows(savedToggles)}`);
    } catch (err) {
      setWindowToggles(prevToggles);
      setErrMsg(err instanceof Error ? err.message : 'Window toggle update failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateContractToggles = async (patch: Partial<ContractToggleConfig>) => {
    const prevToggles = contractToggles;
    const nextToggles = { ...prevToggles, ...patch };
    setContractToggles(nextToggles);
    configSeqRef.current += 1;
    setBusy(true);
    setErrMsg(null);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
      const res = await fetch('/api/war-room/config', {
        method: 'POST',
        headers,
        body: JSON.stringify(nextToggles),
      });
      const data = (await res.json()) as WarRoomStateSnapshot & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Failed to update Contract Toggles.');
      setState(data);
      onWarRoomStateUpdate?.(data);
      const savedContracts = extractContractToggles(data.settings);
      setContractToggles(savedContracts);
      setSavedNotice(`Active Contract Types (Trading & Learning): ${summarizeContracts(savedContracts)}`);
    } catch (err) {
      setContractToggles(prevToggles);
      setErrMsg(err instanceof Error ? err.message : 'Contract toggle update failed.');
    } finally {
      setBusy(false);
    }
  };

  const applyParamsWhileRunning = async () => {
    if (!state || state.settings.mode === 'STANDBY') return;
    await pushConfig(state.settings.mode);
  };

  const handleToggleAutoMarket = async () => {
    const nextAuto = !autoSelectMarket;
    const allowedMarkets = state?.autoTradeMarkets ?? [];
    const nextSymbol = (nextAuto || allowedMarkets.includes(symbol)) ? symbol : allowedMarkets[0] ?? '';
    setAutoSelectMarket(nextAuto);
    setSymbol(nextSymbol);
    if (state && state.settings.mode !== 'STANDBY') {
      await pushConfig(state.settings.mode, nextAuto, nextSymbol);
    }
  };

  const handleMarketsSaved = (markets: string[]) => {
    setState((current) => current ? { ...current, autoTradeMarkets: markets } : current);
    if (!autoSelectMarket && !markets.includes(symbol)) {
      setSymbol(markets[0] ?? '');
    }
  };

  const handleSwitchTradingAccount = async (targetLoginid: string) => {
    if (!sessionId || !targetLoginid || targetLoginid === derivSnapshot?.activeLoginid) return;
    setSwitchingAccount(true);
    setErrMsg(null);
    try {
      const res = await fetch('/api/deriv/switch-account', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionId}`,
        },
        body: JSON.stringify({ loginid: targetLoginid }),
      });
      const data = (await res.json()) as { snapshot?: DerivSessionSnapshot; error?: string };
      if (!res.ok) throw new Error(data.error || 'Failed to switch Deriv account.');
      if (data.snapshot && onSnapshotUpdate) {
        onSnapshotUpdate(data.snapshot);
      }
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Account switch failed.');
    } finally {
      setSwitchingAccount(false);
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

  const refreshLogs = async () => {
    try {
      const headers: Record<string, string> = {};
      if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
      const res = await fetch('/api/war-room/logs?limit=150', { headers });
      if (res.ok) {
        const data = (await res.json()) as { logs?: SystemLogEntry[] };
        if (Array.isArray(data.logs)) setLogs(data.logs);
      }
    } catch {
      // Transient fetch failure
    }
  };

  const clearLogs = async () => {
    setClearingLogs(true);
    try {
      const headers: Record<string, string> = {};
      if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
      const res = await fetch('/api/war-room/logs/clear', { method: 'POST', headers });
      if (res.ok) {
        setLogs([]);
      }
    } catch {
      // Transient clear failure
    } finally {
      setClearingLogs(false);
    }
  };

  const handleSellEarly = async (contractId: number) => {
    if (!sessionId) return;
    setSellingCid(contractId);
    setErrMsg(null);
    try {
      const res = await fetch('/api/deriv/sell', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionId}`,
        },
        body: JSON.stringify({ contractId, minPrice: 0 }),
      });
      const data = (await res.json()) as {
        snapshot?: DerivSessionSnapshot;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || 'Early sell failed.');
      if (data.snapshot && onSnapshotUpdate) onSnapshotUpdate(data.snapshot);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : 'Early sell failed.');
    } finally {
      setSellingCid(null);
    }
  };

  const mode = state?.settings.mode ?? 'STANDBY';
  const isRunning = mode !== 'STANDBY';
  const chrono = state?.chrono;
  const parsedStakePreview = Number(stake);
  const displayStake =
    !Number.isNaN(parsedStakePreview) && parsedStakePreview > 0 ? parsedStakePreview.toFixed(2) : '10.00';
  const activeAcc = derivSnapshot?.activeAccount;
  const accounts = derivSnapshot?.accounts ?? [];
  const currency = activeAcc?.currency || 'USD';
  const openContracts = derivSnapshot?.openContracts ?? [];
  const closedContracts = derivSnapshot?.closedContracts ?? [];
  const recentTx = derivSnapshot?.transactions ?? [];
  const marketRankings = state?.marketRankings ?? [];
  const selectedMarkets = state?.autoTradeMarkets ?? [];

  const paramsChangedWhileRunning =
    isRunning &&
    state &&
    (Math.abs(Number(stake) - state.settings.stake) > 0.001 ||
      parsePositionsInput(maxPositions) !== state.settings.maxOpenPositions ||
      (!autoSelectMarket && symbol.trim() !== state.settings.symbol) ||
      Math.abs((Number(tpPct) || 14) / 100 - state.settings.takeProfitRatio) > 0.001 ||
      Math.abs((Number(rescuePct) || 20) / 100 - state.settings.rescueDistanceRatio) > 0.001);

  return (
    <div className="space-y-8">
      <MarketPolicyControls sessionId={sessionId} onMarketsSaved={handleMarketsSaved} />
      {/* Start / Stop Auto-Trading & Fixed Stake Command Console */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
          <div className="space-y-1">
            <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Continuous Auto-Trader · Scans Selected Deriv Markets Across Active Contract Types · Runs Until You Stop It
            </p>
            <h2 className="text-xl font-semibold text-slate-900 dark:text-slate-50">
              Auto-Trading Control & Fixed Stake Console
            </h2>
            <p className="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300">
              {isRunning ? (
                <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                  RUNNING ({mode === 'AUTONOMOUS' ? 'LIVE DERIV EXECUTION' : 'SHADOW RESEARCH'}) ·{' '}
                  {activeAcc
                    ? `${activeAcc.isVirtual ? 'Demo' : 'REAL'} ${activeAcc.loginid}`
                    : 'No Account'}{' '}
                  · Stake {state?.settings.stake.toFixed(2)} {currency} ·{' '}
                  Positions {state?.openPositions ?? openContracts.length}/{state?.settings.maxOpenPositions ?? '—'} ·{' '}
                  {state?.settings.autoSelectMarket ? `Auto Market (${state.settings.symbol})` : `Symbol ${state?.settings.symbol}`} ·{' '}
                  Windows: {summarizeWindows(windowToggles)} · Contracts: {summarizeContracts(contractToggles)}
                </span>
              ) : (
                <span className="text-slate-500 dark:text-slate-400">
                  STOPPED (STANDBY) · Select Real or Demo account, set fixed stake, and tap Start Auto-Trading
                </span>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {!isRunning ? (
              <button
                type="button"
                disabled={busy || selectedMarkets.length === 0}
                title={selectedMarkets.length === 0 ? 'Select and save at least one market first' : undefined}
                onClick={() => void pushConfig('AUTONOMOUS')}
                className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-semibold rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-60 transition-colors cursor-pointer whitespace-nowrap"
              >
                <Play className="w-4 h-4" />
                Start Auto-Trading ({displayStake} {currency})
              </button>
            ) : (
              <>
                {mode === 'SHADOW' && (
                  <button
                    type="button"
                    disabled={busy || selectedMarkets.length === 0}
                    onClick={() => void pushConfig('AUTONOMOUS')}
                    className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-semibold rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-60 transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <Play className="w-4 h-4" />
                    Switch to Live Auto-Trading
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void pushConfig('STANDBY')}
                  className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-semibold rounded-lg bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-60 transition-colors cursor-pointer whitespace-nowrap"
                >
                  <Square className="w-4 h-4" />
                  Stop Auto-Trading
                </button>
              </>
            )}

            <button
              type="button"
              disabled={busy}
              onClick={() => void saveStrictSettings()}
              className="px-3.5 py-2.5 text-xs font-semibold rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-60 cursor-pointer whitespace-nowrap"
            >
              Save Stake &amp; Max Positions
            </button>

            {paramsChangedWhileRunning && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void applyParamsWhileRunning()}
                className="px-3.5 py-2.5 text-xs font-semibold rounded-lg bg-sky-600 text-white hover:bg-sky-700 cursor-pointer whitespace-nowrap"
              >
                Apply Stake / Settings
              </button>
            )}

            {mode !== 'SHADOW' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void pushConfig('SHADOW')}
                className="px-3.5 py-2.5 text-xs font-semibold rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
              >
                Shadow Mode (No Real Orders)
              </button>
            )}

            <button
              type="button"
              disabled={busy}
              onClick={() => void runPulse()}
              className="px-3.5 py-2.5 text-xs font-semibold rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
            >
              Test Pulse Now
            </button>
          </div>
        </div>

        {/* Dedicated All-Window & Multi-Horizon Toggles Bar (Last-3m, Full-5m, 15m, 30m, 1h, 4h+) */}
        <WindowTogglesBar
          toggles={windowToggles}
          busy={busy}
          onChange={handleUpdateWindowToggles}
        />

        {/* Contract Type & Learning Program Toggles (NOTOUCH, ONETOUCH, RANGE/UPORDOWN, EXPIRYRANGE/MISS, CALLE/PUTE, ACCU) */}
        <ContractTogglesBar
          toggles={contractToggles}
          busy={busy}
          onChange={handleUpdateContractToggles}
        />

        {pendingRealConfirm && activeAcc && !activeAcc.isVirtual && (
          <div className="rounded-lg border border-amber-400 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
            <span className="text-amber-900 dark:text-amber-100 font-medium">
              Confirm LIVE REAL-MONEY Auto-Trading on <span className="font-mono font-semibold">{activeAcc.loginid}</span> with fixed stake{' '}
              <span className="font-mono font-semibold">{displayStake} {currency}</span>?
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void pushConfig('AUTONOMOUS', undefined, undefined, true)}
                className="px-3 py-1.5 font-semibold rounded-md bg-amber-600 hover:bg-amber-700 text-white cursor-pointer"
              >
                Confirm Start Live
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setPendingRealConfirm(false)}
                className="px-3 py-1.5 font-semibold rounded-md border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* Selected Account, Fixed Stake & Auto-Market Parameters */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-8 gap-3 text-xs items-end">
          <div className="space-y-1">
            <span className="font-semibold text-slate-800 dark:text-slate-200">
              Trading Account (Real / Demo)
            </span>
            {accounts.length > 0 ? (
              <select
                value={derivSnapshot?.activeLoginid || ''}
                disabled={switchingAccount}
                onChange={(e) => void handleSwitchTradingAccount(e.target.value)}
                className={`w-full px-2.5 py-2 font-mono font-semibold rounded-lg border bg-slate-50 dark:bg-slate-950 ${
                  activeAcc && !activeAcc.isVirtual
                    ? 'border-amber-500 text-amber-700 dark:text-amber-300'
                    : 'border-emerald-500/60 text-slate-900 dark:text-slate-50'
                }`}
              >
                {accounts.map((acc) => (
                  <option key={acc.loginid} value={acc.loginid}>
                    {acc.isVirtual ? 'DEMO' : 'REAL'} · {acc.loginid} ({acc.balance.toFixed(2)} {acc.currency})
                  </option>
                ))}
              </select>
            ) : (
              <button
                type="button"
                onClick={onNavigateToDeriv}
                className="w-full px-2.5 py-2 text-left font-semibold rounded-lg border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                Connect Deriv Account →
              </button>
            )}
          </div>

          <label className="space-y-1">
            <span className="font-semibold text-slate-800 dark:text-slate-200">
              Fixed Stake ({currency})
            </span>
            <input
              type="number"
              step="0.5"
              min="0.35"
              value={stake}
              onChange={(e) => {
                inputsDirtyRef.current = true;
                setStake(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void applyParamsWhileRunning();
              }}
              className="w-full px-3 py-2 font-mono font-semibold tabular-nums rounded-lg border border-slate-400 dark:border-slate-600 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-50"
            />
          </label>

          <label className="space-y-1">
            <span className="font-semibold text-slate-800 dark:text-slate-200">
              Max Open Positions
            </span>
            <input
              type="number"
              step="1"
              min="1"
              max="20"
              inputMode="numeric"
              value={maxPositions}
              onChange={(e) => {
                inputsDirtyRef.current = true;
                setMaxPositions(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void saveStrictSettings();
              }}
              className={`w-full px-3 py-2 font-mono font-semibold tabular-nums rounded-lg border bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-50 ${
                parsePositionsInput(maxPositions) === null
                  ? 'border-rose-500'
                  : 'border-slate-400 dark:border-slate-600'
              }`}
            />
            <span className="block text-[11px] text-slate-500 dark:text-slate-400">
              Strict whole number 1–20 · opens every executable signal up to this cap
            </span>
          </label>

          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-slate-800 dark:text-slate-200">Market Mode</span>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleToggleAutoMarket()}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold cursor-pointer ${
                  autoSelectMarket
                    ? 'bg-sky-600 text-white'
                    : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                }`}
              >
                <Sparkles className="w-3 h-3" />
                {autoSelectMarket ? 'AUTO PREVIEW' : 'MANUAL PREVIEW'}
              </button>
            </div>
            {autoSelectMarket ? (
              <div className="w-full rounded-lg border border-slate-300 bg-slate-50 px-2.5 py-2 font-mono text-xs font-semibold dark:border-slate-700 dark:bg-slate-950">
                AUTO · {selectedMarkets.length} SELECTED
              </div>
            ) : (
              <select
                aria-label="Manual preview market"
                disabled={busy || selectedMarkets.length === 0}
                value={selectedMarkets.includes(symbol) ? symbol : ''}
                onChange={(e) => setSymbol(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-slate-50 px-2.5 py-2 font-mono font-semibold dark:border-slate-700 dark:bg-slate-950 disabled:opacity-80"
              >
                {selectedMarkets.length === 0 && <option value="">No saved markets</option>}
                {selectedMarkets.map((market) => <option key={market} value={market}>{market}</option>)}
              </select>
            )}
          </div>

          <label className="space-y-1">
            <span className="text-slate-600 dark:text-slate-300">Agent 16 TP Lock (%)</span>
            <input
              type="number"
              value={tpPct}
              onChange={(e) => setTpPct(e.target.value)}
              className="w-full px-2.5 py-2 font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
            />
          </label>

          <label className="space-y-1">
            <span className="text-slate-600 dark:text-slate-300">Agent 16 Rescue (%)</span>
            <input
              type="number"
              value={rescuePct}
              onChange={(e) => setRescuePct(e.target.value)}
              className="w-full px-2.5 py-2 font-mono tabular-nums rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
            />
          </label>

          <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-2">
            <div className="text-slate-500 dark:text-slate-400">Learning Agent</div>
            <div
              className={`font-mono font-semibold ${
                state?.learningAgent?.enabled ? 'text-violet-600 dark:text-violet-400' : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              {state?.learningAgent?.enabled ? 'FINAL ARBITER' : 'BYPASSED'}
            </div>
            <div className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
              n={state?.learningAgent?.samples ?? 0} · acc {((state?.learningAgent?.accuracy ?? 0) * 100).toFixed(0)}%
            </div>
          </div>

          <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-2 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-slate-800 dark:text-slate-200">Active Window Gate</span>
              <span
                className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold ${
                  chrono?.executionGateOpen
                    ? 'bg-emerald-600 text-white'
                    : 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
                }`}
              >
                {Object.values(windowToggles).filter(Boolean).length}/6 ON
              </span>
            </div>
            <div
              className={`font-mono font-semibold tabular-nums ${
                chrono?.executionGateOpen ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'
              }`}
            >
              {chrono?.executionGateOpen
                ? chrono?.phase === 'MULTI_WINDOW_OPEN'
                  ? 'MULTI-WINDOW OPEN'
                  : chrono?.phase?.startsWith('FULL_5M')
                    ? 'FULL-5M OPEN'
                    : 'LAST-3M OPEN'
                : (chrono?.elapsedSec ?? 0) >= 295
                  ? 'SETTLEMENT LOCK'
                  : 'RECON LOCKED'}{' '}
              ({chrono?.elapsedSec ?? 0}s)
            </div>
            <div className="text-[10px] font-mono text-slate-500 dark:text-slate-400 truncate">
              {summarizeWindows(windowToggles)}
            </div>
          </div>
        </div>

        {selectedMarkets.length === 0 && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs font-medium text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
            No markets selected. Streaming, scanning, and new Autopilot execution are blocked until you select and save at least one market above.
          </div>
        )}

        {savedNotice && (
          <div className="border border-emerald-300 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200 rounded-lg px-4 py-2.5 text-xs font-medium">
            {savedNotice} · Persisted to the configured database and enforced on every execution cycle.
          </div>
        )}

        {/* Auto-Market Scanner Leaderboard across the saved market selection only */}
        {marketRankings.length > 0 && (
          <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-3.5 bg-slate-50/70 dark:bg-slate-950/60 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 text-sky-500" />
                Scanning {marketRankings.length} Selected Deriv Market{marketRankings.length === 1 ? '' : 's'} Live
              </span>
              <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                Active Winner: <strong className="text-slate-900 dark:text-slate-100">{state?.settings.symbol}</strong>
              </span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2 text-xs">
              {marketRankings.map((m) => (
                <div
                  key={m.symbol}
                  className={`rounded-md border p-2.5 space-y-1 ${
                    m.selected
                      ? 'border-sky-500 bg-sky-50/60 dark:bg-sky-950/30'
                      : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900'
                  }`}
                >
                  <div className="flex items-center justify-between font-mono font-semibold gap-1">
                    <div className="flex items-center gap-1 min-w-0">
                      <span className="text-slate-900 dark:text-slate-100 truncate">{m.symbol}</span>
                      {m.bestContractType && m.councilVerdict !== 'RECON' && (
                        <span className="px-1 py-0.2 rounded bg-sky-100 dark:bg-sky-900/60 text-sky-700 dark:text-sky-300 text-[9px] font-bold shrink-0">
                          {m.bestContractType}
                        </span>
                      )}
                    </div>
                    <span
                      className={
                        m.selected
                          ? 'text-sky-600 dark:text-sky-400'
                          : m.councilVerdict === 'EXECUTE'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : m.councilVerdict === 'VETO'
                              ? 'text-rose-600 dark:text-rose-400'
                              : 'text-amber-600 dark:text-amber-400'
                      }
                    >
                      {m.selected ? 'ACTIVE' : m.councilVerdict}
                    </span>
                  </div>
                  <div className="font-mono tabular-nums text-[11px] text-slate-600 dark:text-slate-400">
                    {liveTicks[m.symbol] ? (
                      <span className="text-slate-900 dark:text-slate-100 font-semibold">
                        {liveTicks[m.symbol].quote}{' '}
                      </span>
                    ) : null}
                    {m.councilVerdict === 'RECON'
                      ? `Ticks ${m.tickCount} · Vol ${m.volRatio.toFixed(2)}x`
                      : `EV ${m.bestEvPct >= 0 ? '+' : ''}${m.bestEvPct.toFixed(1)}% · ${m.bestBarrier}`}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {mode === 'SHADOW' && (
          <div className="border border-sky-300 dark:border-sky-800 bg-sky-50 dark:bg-sky-950/30 text-sky-900 dark:text-sky-200 rounded-lg px-4 py-2.5 text-xs flex flex-wrap items-center justify-between gap-2">
            <span>
              <strong>Shadow Research Mode Active:</strong> Scanning signals and paper-trading in memory without sending orders to Deriv. Tap <strong>Switch to Live Auto-Trading</strong> above to execute real/demo contracts on Deriv.
            </span>
          </div>
        )}

        {activeAcc && !activeAcc.isVirtual && (
          <div className="border border-amber-400/60 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200 rounded-lg px-4 py-2.5 text-xs font-medium">
            Real Money Account Selected ({activeAcc.loginid} · {activeAcc.balance.toFixed(2)} {currency}). Starting Auto-Trading will execute live orders on Deriv across enabled contracts using your {displayStake} {currency} fixed stake.
          </div>
        )}

        {errMsg && (
          <div className="border border-rose-300 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 rounded-lg px-4 py-3 text-xs flex flex-wrap items-center justify-between gap-3">
            <span className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              {errMsg}
            </span>
            {(!activeAcc || state?.sessionExpired) && onNavigateToDeriv && (
              <button
                type="button"
                onClick={onNavigateToDeriv}
                className="px-3 py-1.5 text-xs font-semibold rounded-md bg-rose-700 text-white hover:bg-rose-800 cursor-pointer whitespace-nowrap"
              >
                Reconnect Deriv Account
              </button>
            )}
          </div>
        )}
      </section>

      {/* Live Open Positions + Closed Positions + Deriv Transaction Mirror */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-stretch">
        <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Live Open Positions (Mirrored on Deriv.com)
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Synced live from Deriv portfolio on {activeAcc ? (activeAcc.isVirtual ? `Demo ${activeAcc.loginid}` : `Real ${activeAcc.loginid}`) : 'your account'}
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className="text-xs font-mono font-semibold tabular-nums text-slate-700 dark:text-slate-300">
                {openContracts.length} Open
              </span>
              <button
                type="button"
                onClick={() => void fetchAll()}
                title="Refresh live & closed positions"
                className="p-1.5 rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5 text-slate-500" />
              </button>
            </div>
          </div>

          {openContracts.length > 0 ? (
            <div className="divide-y divide-slate-200 dark:divide-slate-800 max-h-80 overflow-y-auto">
              {openContracts.map((c, idx) => {
                const cid = Number(c.contract_id);
                const profit = Number(c.profit ?? 0);
                const isValidSell = Number(c.is_valid_to_sell ?? 0) === 1;
                return (
                  <div key={`open-${String(c.contract_id ?? cid)}-${idx}`} className="p-4 flex items-start sm:items-center justify-between gap-4 text-xs">
                    <div className="space-y-1 min-w-0 flex-1">
                      <div className="font-mono font-semibold text-slate-900 dark:text-slate-100 truncate">
                        #{cid} · {String(c.underlying_symbol || c.underlying || c.symbol || '')} ·{' '}
                        {String(c.contract_type || 'NOTOUCH')}
                      </div>
                      <div className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        Barrier: {String(c.barrier || '-')} · Stake: {Number(c.buy_price ?? 0).toFixed(2)} · Bid:{' '}
                        {Number(c.bid_price ?? 0).toFixed(2)}
                      </div>
                      {Boolean(c.longcode) && (
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          {String(c.longcode)}
                        </div>
                      )}
                      <OpenPositionTimer
                        contract={c}
                        serverTs={derivSnapshot?.serverTs ?? state?.serverTs}
                        profit={profit}
                      />
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <span
                        className={`font-mono font-semibold tabular-nums ${
                          profit >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                        }`}
                      >
                        {profit >= 0 ? '+' : ''}
                        {profit.toFixed(2)} {currency}
                      </span>
                      <button
                        type="button"
                        disabled={!isValidSell || sellingCid === cid}
                        onClick={() => void handleSellEarly(cid)}
                        className="px-3 py-1.5 text-xs font-semibold rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                      >
                        {sellingCid === cid ? 'Selling...' : 'Sell Early'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
              {activeAcc
                ? 'No open Deriv contracts right now. Any open trade executed by Auto-Trading or on Deriv.com syncs here every 3 seconds.'
                : 'Connect your Deriv account to mirror live open positions here.'}
            </div>
          )}
        </div>

        <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Closed Positions (Settled / Sold on Deriv)
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                All completed &amp; early-sold Deriv positions synced from profit_table &amp; contract settlements
              </p>
            </div>
            <span className="text-xs font-mono font-semibold tabular-nums text-slate-700 dark:text-slate-300">
              {closedContracts.length} Closed
            </span>
          </div>

          {closedContracts.length > 0 ? (
            <div className="divide-y divide-slate-200 dark:divide-slate-800 max-h-80 overflow-y-auto">
              {closedContracts.map((c, idx) => {
                const cid = Number(c.contract_id);
                const buyPrice = Number(c.buy_price ?? 0);
                const sellPrice = Number(c.sell_price ?? c.bid_price ?? 0);
                const profit =
                  c.profit !== undefined ? Number(c.profit) : Number((sellPrice - buyPrice).toFixed(2));
                const won = profit >= 0;
                return (
                  <div key={`closed-${String(c.contract_id ?? cid)}-${idx}`} className="p-4 flex items-center justify-between gap-4 text-xs">
                    <div className="space-y-1 min-w-0">
                      <div className="font-mono font-semibold text-slate-900 dark:text-slate-100 truncate">
                        #{cid} · {String(c.underlying_symbol || c.shortcode || c.contract_type || 'NOTOUCH')}
                      </div>
                      <div className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        Buy: {buyPrice.toFixed(2)} → Sell: {sellPrice.toFixed(2)} {currency} ·{' '}
                        <span className={won ? 'text-emerald-600 dark:text-emerald-400 font-semibold' : 'text-rose-600 dark:text-rose-400 font-semibold'}>
                          {won ? 'WON' : 'LOST'}
                        </span>
                      </div>
                      {Boolean(c.longcode) && (
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          {String(c.longcode)}
                        </div>
                      )}
                    </div>
                    <div className="text-right font-mono font-semibold tabular-nums shrink-0">
                      <span className={won ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}>
                        {profit >= 0 ? '+' : ''}
                        {profit.toFixed(2)} {currency}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
              {activeAcc
                ? 'No closed positions recorded yet on this account.'
                : 'Connect your Deriv account to view settled & closed positions.'}
            </div>
          )}
        </div>
      </section>

      {/* Executed & Settled Deriv Transactions Ledger */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
          <div>
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Executed &amp; Settled Deriv Account Ledger
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Real-time buys, early profit-locks, and settlements synced from Deriv statement &amp; transaction stream
            </p>
          </div>
          <span className="text-xs font-mono font-semibold tabular-nums text-slate-700 dark:text-slate-300">
            {recentTx.length} Events
          </span>
        </div>

        {recentTx.length > 0 ? (
          <div className="divide-y divide-slate-200 dark:divide-slate-800 max-h-64 overflow-y-auto">
            {recentTx.slice(0, 15).map((tx, idx) => {
              const amount = Number(tx.amount ?? 0);
              return (
                <div
                  key={`tx-${String(tx.transaction_id ?? tx.contract_id ?? 'row')}-${String(tx.action ?? '')}-${idx}`}
                  className="p-3.5 flex items-center justify-between gap-4 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                      {String(tx.action || '').toUpperCase()} · #{String(tx.contract_id || tx.transaction_id || '')}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                      {String(tx.longcode || tx.shortcode || '')}
                    </div>
                  </div>
                  <div className="text-right font-mono tabular-nums shrink-0">
                    <div className={amount >= 0 ? 'text-emerald-600 dark:text-emerald-400 font-semibold' : 'text-slate-700 dark:text-slate-300 font-semibold'}>
                      {amount >= 0 ? '+' : ''}
                      {amount.toFixed(2)} {currency}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Bal: {Number(tx.balance_after ?? 0).toFixed(2)}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
            Waiting for Deriv account executions and settlements.
          </div>
        )}
      </section>

      {/* System & Execution Logs Panel (Every Signal, Skip Reason, Order & Settlement) */}
      {(() => {
        const levelCounts: Record<string, number> = {
          ALL: logs.length,
          EXECUTION: 0,
          SKIP: 0,
          SIGNAL: 0,
          SETTLEMENT: 0,
          WARN: 0,
          ERROR: 0,
          INFO: 0,
        };
        for (const item of logs) {
          levelCounts[item.level] = (levelCounts[item.level] || 0) + 1;
        }
        const query = logQuery.trim().toLowerCase();
        const filteredLogs = logs.filter((entry) => {
          if (logFilter !== 'ALL' && entry.level !== logFilter) return false;
          if (!query) return true;
          return (
            entry.summary.toLowerCase().includes(query) ||
            (entry.details || '').toLowerCase().includes(query) ||
            entry.category.toLowerCase().includes(query) ||
            (entry.symbol || '').toLowerCase().includes(query)
          );
        });
        const filterButtons: ('ALL' | SystemLogLevel)[] = [
          'ALL',
          'EXECUTION',
          'SKIP',
          'SIGNAL',
          'SETTLEMENT',
          'WARN',
          'ERROR',
        ];
        const levelStyle = (level: SystemLogLevel) => {
          switch (level) {
            case 'EXECUTION':
              return 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800';
            case 'SKIP':
              return 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800';
            case 'SIGNAL':
              return 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-800';
            case 'SETTLEMENT':
              return 'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/40 dark:text-indigo-300 dark:border-indigo-800';
            case 'WARN':
              return 'bg-orange-50 text-orange-700 border-orange-200 dark:bg-orange-950/40 dark:text-orange-300 dark:border-orange-800';
            case 'ERROR':
              return 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800';
            default:
              return 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
          }
        };
        return (
          <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-0.5">
                <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50 flex items-center gap-2">
                  <ScrollText className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                  System &amp; Execution Telemetry Logs (Signals, Skips &amp; Orders)
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Full trace of every market scan, agent veto, edge check, gate lock, skipped trade reason, order submission, and settlement
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setLogsPaused((p) => !p)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border cursor-pointer ${
                    logsPaused
                      ? 'border-amber-400 bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-200 dark:border-amber-800'
                      : 'border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  {logsPaused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
                  {logsPaused ? 'Resume Feed' : 'Pause Feed'}
                </button>
                <button
                  type="button"
                  onClick={() => void refreshLogs()}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Refresh
                </button>
                <button
                  type="button"
                  disabled={clearingLogs || logs.length === 0}
                  onClick={() => void clearLogs()}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Clear
                </button>
              </div>
            </div>

            <div className="px-6 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {filterButtons.map((lvl) => (
                  <button
                    key={lvl}
                    type="button"
                    onClick={() => setLogFilter(lvl)}
                    className={`px-2.5 py-1 text-[11px] font-mono font-semibold rounded-md border transition-colors cursor-pointer ${
                      logFilter === lvl
                        ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-950 dark:border-slate-100'
                        : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    {lvl} ({levelCounts[lvl] ?? 0})
                  </button>
                ))}
              </div>
              <div className="relative min-w-[200px] sm:w-64">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={logQuery}
                  onChange={(e) => setLogQuery(e.target.value)}
                  placeholder="Filter symbol, skip reason, order..."
                  className="w-full pl-8 pr-3 py-1.5 text-xs font-mono rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>

            {filteredLogs.length > 0 ? (
              <div className="divide-y divide-slate-200 dark:divide-slate-800 max-h-96 overflow-y-auto">
                {filteredLogs.map((entry) => {
                  const timeStr = new Date(entry.timestamp).toLocaleTimeString([], {
                    hour12: false,
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                  });
                  return (
                    <div key={entry.id} className="px-6 py-3 text-xs space-y-1 hover:bg-slate-50/60 dark:hover:bg-slate-950/40">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`px-1.5 py-0.5 rounded border font-mono text-[10px] font-semibold ${levelStyle(
                              entry.level
                            )}`}
                          >
                            {entry.level}
                          </span>
                          <span className="font-mono text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                            {entry.category}
                          </span>
                          {entry.symbol && (
                            <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 font-mono text-[10px] font-semibold text-slate-800 dark:text-slate-200">
                              {entry.symbol}
                            </span>
                          )}
                        </div>
                        <span className="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
                          {timeStr} · t={entry.elapsedSec.toFixed(0)}s
                        </span>
                      </div>
                      <div className="font-medium text-slate-900 dark:text-slate-100 leading-snug">
                        {entry.summary}
                      </div>
                      {entry.details && (
                        <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 break-words">
                          {entry.details}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
                {logs.length === 0
                  ? 'No War Room events logged yet. Start Auto-Trading, enable Shadow Mode, or click Test Pulse Now to record every signal scan, skip reason, and execution.'
                  : 'No log entries match the active level filter or search text.'}
              </div>
            )}
          </section>
        );
      })()}

      {/* Live Config Matrix Heatmap & Live 20-Agent Debate Stream */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        <div className="lg:col-span-6 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Live Config Matrix Heatmap ({state?.settings.symbol || symbol})
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Enabled Contracts × Barrier offsets × Durations ranked by survival &amp; net Expected Value
              </p>
            </div>
            <Activity className="w-4 h-4 text-slate-400" />
          </div>

          {state && state.latestMatrix.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {state.latestMatrix.map((c, idx) => {
                const positiveEv = c.expectedValuePerDollar >= 0.03;
                const ct = c.contractType || 'NOTOUCH';
                return (
                  <div
                    key={`${ct}-${c.barrier}-${c.durationVal}-${idx}`}
                    className={`border rounded-lg p-3.5 text-xs space-y-1.5 ${
                      positiveEv
                        ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50/40 dark:bg-emerald-950/20'
                        : 'border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/40'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="px-1.5 py-0.5 rounded bg-sky-100 dark:bg-sky-900/60 text-sky-700 dark:text-sky-300 font-mono text-[10px] font-bold shrink-0">
                          {ct}
                        </span>
                        <span className="font-mono font-semibold text-slate-900 dark:text-slate-100 truncate">
                          {c.barrier}
                          {c.barrier2 ? ` / ${c.barrier2}` : ''} · {c.durationVal}
                          {c.durationUnit}
                        </span>
                      </div>
                      <span
                        className={`font-mono font-semibold tabular-nums shrink-0 ${
                          positiveEv ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'
                        }`}
                      >
                        EV {c.expectedValuePerDollar >= 0 ? '+' : ''}
                        {(c.expectedValuePerDollar * 100).toFixed(2)}%
                      </span>
                    </div>
                    <div className="font-mono tabular-nums text-[11px] text-slate-600 dark:text-slate-300">
                      P(Win) {(c.fptSurvivalProb * 100).toFixed(1)}% · Yield +{c.yieldPct.toFixed(1)}% · Kelly {(c.kellyFraction * 100).toFixed(2)}%
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">{c.archetypeTag}</div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="py-10 text-center text-xs text-slate-500 dark:text-slate-400">
              Start Auto-Trading or Shadow Mode (or tap Test Pulse Now) to populate the live matrix.
            </div>
          )}
        </div>

        <div className="lg:col-span-6 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Live 20-Agent War Room Debate Stream
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Real-time market switches, Red-Team vetoes, Agent 16 rescues & Arbiter triggers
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
                          d.verdict === 'APPROVE' ||
                          d.verdict === 'EXECUTED' ||
                          d.verdict === 'RESCUE_SELL' ||
                          d.verdict === 'STARTED'
                            ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                            : d.verdict === 'MARKET_SWITCH'
                              ? 'text-sky-600 dark:text-sky-400 font-semibold'
                              : d.verdict === 'VETO' || d.verdict === 'STOPPED'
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
              War Room is stopped. Select Demo or Real, enter your fixed stake, and tap Start Auto-Trading to begin.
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
              Memory: {learning?.counts.windows ?? 0} windows · {learning?.counts.ticks ?? 0} ticks ·{' '}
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
              No settled window autopsies recorded yet. Lessons populate automatically at t=300s.
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
