import { FormEvent, useEffect, useState } from 'react';
import { OpenPositionTimer } from './OpenPositionTimer';
import {
  ArrowLeftRight,
  ExternalLink,
  RefreshCw,
  Search,
  ShieldCheck,
  TrendingUp,
} from 'lucide-react';
import {
  AccountMemorySummary,
  DerivSessionSnapshot,
  NotouchContractSpec,
  ProposalQuote,
} from '../types/syndicate';

interface DerivBridgeSectionProps {
  sessionId: string | null;
  snapshot: DerivSessionSnapshot | null;
  oauthError?: string | null;
  memory?: AccountMemorySummary | null;
  onAuthenticated: (sessionId: string, snapshot: DerivSessionSnapshot) => void;
  onSnapshotUpdate: (snapshot: DerivSessionSnapshot) => void;
  onMemoryUpdate?: (memory: AccountMemorySummary | null) => void;
}

export function DerivBridgeSection({
  sessionId,
  snapshot,
  oauthError,
  memory,
  onAuthenticated,
  onSnapshotUpdate,
  onMemoryUpdate,
}: DerivBridgeSectionProps) {
  const SAVED_APP_ID_KEY = 'notouch_deriv_app_id';
  const [backfillBusy, setBackfillBusy] = useState(false);
  const [backfillMsg, setBackfillMsg] = useState<string | null>(null);
  const [appId, setAppIdState] = useState(() => {
    try {
      return localStorage.getItem(SAVED_APP_ID_KEY) || '';
    } catch {
      return '';
    }
  });
  const setAppId = (val: string) => {
    setAppIdState(val);
    try {
      if (val.trim()) {
        localStorage.setItem(SAVED_APP_ID_KEY, val.trim());
      } else {
        localStorage.removeItem(SAVED_APP_ID_KEY);
      }
    } catch {
      // Ignore storage quota / privacy mode errors
    }
  };
  const [oauthScope, setOauthScope] = useState('trade');
  const [fallbackInput, setFallbackInput] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [switchBusyId, setSwitchBusyId] = useState<string | null>(null);

  const [universe, setUniverse] = useState<NotouchContractSpec[]>([]);
  const [scanBusy, setScanBusy] = useState(false);
  const [selectedSymbol, setSelectedSymbol] = useState('R_100');
  const [stake, setStake] = useState('10');
  const [barriersCsv, setBarriersCsv] = useState('+0.60,-0.60,+1.20,-1.20');
  const [durationVal, setDurationVal] = useState('2');
  const [durationUnit, setDurationUnit] = useState('m');
  const [quotes, setQuotes] = useState<ProposalQuote[]>([]);
  const [quoteBusy, setQuoteBusy] = useState(false);
  const [tradeFeedback, setTradeFeedback] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await fetch('/api/health');
        if (!res.ok) return;
        const data = (await res.json()) as { defaultAppId?: string };
        if (active && data.defaultAppId && !appId) {
          setAppId(data.defaultAppId);
        }
      } catch {
        // Ignore
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const handleDerivPopupLogin = async () => {
    setAuthError(null);
    setAuthBusy(true);
    try {
      const qs = new URLSearchParams();
      if (appId.trim()) qs.set('app_id', appId.trim());
      if (oauthScope.trim()) qs.set('scope', oauthScope.trim());
      const res = await fetch(`/api/auth/deriv/url?${qs.toString()}`);
      const data = (await res.json()) as { url?: string; error?: string };
      if (!res.ok || !data.url) {
        throw new Error(data.error || 'Failed to construct Deriv OAuth URL.');
      }
      const popup = window.open(data.url, 'deriv_oauth_popup', 'width=640,height=740');
      if (!popup) {
        // Mobile browsers often block popups: guide user or navigate in current tab cleanly
        window.location.href = data.url;
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'OAuth launch failed.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleFallbackSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    const trimmedInput = fallbackInput.trim();
    if (/^(Bearer\s+)?pat_/i.test(trimmedInput) && !appId.trim()) {
      setAuthError('Enter your registered Deriv App ID (from developers.deriv.com) above before connecting a pat_ Personal Access Token.');
      return;
    }
    setAuthBusy(true);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (sessionId) headers.Authorization = `Bearer ${sessionId}`;

      const res = await fetch('/api/auth/deriv/fallback', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          redirectUrlOrToken: fallbackInput,
          appId: appId.trim() || undefined,
        }),
      });
      const data = (await res.json()) as {
        sessionId?: string;
        snapshot?: DerivSessionSnapshot;
        memory?: AccountMemorySummary;
        error?: string;
      };
      if (!res.ok || !data.sessionId || !data.snapshot) {
        throw new Error(data.error || 'Fallback authentication failed.');
      }
      setFallbackInput('');
      onMemoryUpdate?.(data.memory ?? null);
      onAuthenticated(data.sessionId, data.snapshot);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Fallback error.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleBackfillHistory = async () => {
    if (!sessionId) return;
    setBackfillBusy(true);
    setBackfillMsg(null);
    try {
      const res = await fetch('/api/learning/memory/backfill', {
        method: 'POST',
        headers: { Authorization: `Bearer ${sessionId}` },
      });
      const data = (await res.json()) as {
        imported?: number;
        claimed?: number;
        skipped?: number;
        scanned?: number;
        status?: string;
        memory?: AccountMemorySummary;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || 'Backfill failed.');
      onMemoryUpdate?.(data.memory ?? null);
      const total = data.imported ?? 0;
      setBackfillMsg(
        `Deriv trade history reconciled: ${total} contract${total === 1 ? '' : 's'} saved to this account${
          data.claimed ? ` (${data.claimed} pre-existing record${data.claimed === 1 ? '' : 's'} attributed)` : ''
        }, ${data.skipped ?? 0} already saved${data.scanned ? ` · ${data.scanned} scanned` : ''}.`
      );
    } catch (err) {
      setBackfillMsg(err instanceof Error ? err.message : 'Backfill failed.');
    } finally {
      setBackfillBusy(false);
    }
  };

  const handleSwitchAccount = async (loginid: string) => {
    if (!sessionId) return;
    setAuthError(null);
    setSwitchBusyId(loginid);
    try {
      const res = await fetch('/api/deriv/switch-account', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionId}`,
        },
        body: JSON.stringify({ loginid }),
      });
      const data = (await res.json()) as {
        snapshot?: DerivSessionSnapshot;
        memory?: AccountMemorySummary;
        error?: string;
      };
      if (!res.ok || !data.snapshot) {
        throw new Error(data.error || 'Account switch failed.');
      }
      onMemoryUpdate?.(data.memory ?? null);
      onSnapshotUpdate(data.snapshot);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Failed to switch account.');
    } finally {
      setSwitchBusyId(null);
    }
  };

  const handleScanUniverse = async () => {
    if (!sessionId) return;
    setScanBusy(true);
    setTradeFeedback(null);
    try {
      const res = await fetch('/api/deriv/notouch-universe', {
        headers: { Authorization: `Bearer ${sessionId}` },
      });
      const data = (await res.json()) as { contracts?: NotouchContractSpec[]; error?: string };
      if (!res.ok || !data.contracts) {
        throw new Error(data.error || 'Failed to scan active NOTOUCH symbols.');
      }
      setUniverse(data.contracts);
      if (data.contracts.length > 0) {
        const first = data.contracts[0];
        setSelectedSymbol(first.symbol);
        if (first.barrier) {
          const val = first.barrier.replace(/^[+-]/, '');
          setBarriersCsv(`+${val},-${val}`);
        }
      }
    } catch (err) {
      setTradeFeedback(err instanceof Error ? err.message : 'Universe scan failed.');
    } finally {
      setScanBusy(false);
    }
  };

  const handlePriceMatrix = async (e: FormEvent) => {
    e.preventDefault();
    if (!sessionId) return;
    setQuoteBusy(true);
    setTradeFeedback(null);
    try {
      const barriers = barriersCsv
        .split(',')
        .map((b) => b.trim())
        .filter(Boolean);
      const res = await fetch('/api/deriv/proposals', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionId}`,
        },
        body: JSON.stringify({
          symbol: selectedSymbol,
          stake: Number(stake),
          barriers,
          durations: [{ duration: Number(durationVal), durationUnit }],
        }),
      });
      const data = (await res.json()) as { quotes?: ProposalQuote[]; error?: string };
      if (!res.ok || !data.quotes) {
        throw new Error(data.error || 'Proposal matrix failed.');
      }
      setQuotes(data.quotes);
    } catch (err) {
      setTradeFeedback(err instanceof Error ? err.message : 'Proposal pricing failed.');
    } finally {
      setQuoteBusy(false);
    }
  };

  const handleBuyProposal = async (quote: ProposalQuote) => {
    if (!sessionId || !quote.proposalId) return;
    setTradeFeedback(null);
    try {
      const res = await fetch('/api/deriv/buy', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionId}`,
        },
        body: JSON.stringify({
          proposalId: quote.proposalId,
          maxPrice: quote.askPrice,
        }),
      });
      const data = (await res.json()) as {
        buy?: Record<string, unknown>;
        snapshot?: DerivSessionSnapshot;
        error?: string;
      };
      if (!res.ok || !data.buy) {
        throw new Error(data.error || 'Buy execution rejected.');
      }
      if (data.snapshot) onSnapshotUpdate(data.snapshot);
      setTradeFeedback(
        `Executed NOTOUCH Contract #${String(data.buy.contract_id)} on ${quote.symbol} (${quote.barrier})`
      );
    } catch (err) {
      setTradeFeedback(err instanceof Error ? err.message : 'Execution error.');
    }
  };

  const handleSellEarly = async (contractId: number) => {
    if (!sessionId) return;
    setTradeFeedback(null);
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
        sell?: Record<string, unknown>;
        snapshot?: DerivSessionSnapshot;
        error?: string;
      };
      if (!res.ok || !data.sell) {
        throw new Error(data.error || 'Early sell failed.');
      }
      if (data.snapshot) onSnapshotUpdate(data.snapshot);
      setTradeFeedback(
        `Best Way Out Early Sell complete for Contract #${contractId} · Sold @ ${String(data.sell.sold_for ?? '')}`
      );
    } catch (err) {
      setTradeFeedback(err instanceof Error ? err.message : 'Sell error.');
    }
  };

  return (
    <div className="space-y-8">
      {/* OAuth 2.0 & Fallback Authentication Panel */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        <div className="lg:col-span-5 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-5 flex flex-col justify-between">
          <div className="space-y-2">
            <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
              Official Deriv OAuth 2.0 · WebSocket v3
            </p>
            <h2 className="text-xl font-semibold text-slate-900 dark:text-slate-50">
              Connect Deriv Real & Demo Accounts
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              Sign in via official Deriv OAuth 2.0 to discover all linked Real (CR/MF) and Demo (VRTC) accounts and stream live balance, portfolio, and transaction updates.
            </p>
          </div>

          <div className="space-y-3">
            <label className="block space-y-1">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                Deriv App ID (Alphanumeric or Numeric)
              </span>
              <input
                type="text"
                value={appId}
                onChange={(e) => setAppId(e.target.value)}
                placeholder="e.g. 356mjf4UaNxdoqMSlxm3D"
                className="w-full px-3 py-2 text-sm font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-900 dark:focus:ring-slate-300"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                OAuth 2.0 PKCE Scope
              </span>
              <input
                type="text"
                value={oauthScope}
                onChange={(e) => setOauthScope(e.target.value)}
                placeholder="trade"
                className="w-full px-3 py-1.5 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-900 dark:focus:ring-slate-300"
              />
            </label>

            <button
              type="button"
              onClick={() => void handleDerivPopupLogin()}
              disabled={authBusy}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold rounded-lg bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-60 transition-colors cursor-pointer"
            >
              <ExternalLink className="w-4 h-4" />
              Sign in with Deriv (OAuth 2.0 PKCE)
            </button>
          </div>
        </div>

        <form
          onSubmit={(e) => void handleFallbackSubmit(e)}
          className="lg:col-span-7 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-4 flex flex-col justify-between"
        >
          <div className="space-y-1.5">
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Personal Access Token (pat_...) or Redirect URL Fallback
            </h3>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              Enter your registered Deriv App ID from developers.deriv.com, then paste your Personal Access Token (pat_...) or redirected OAuth callback URL (?code=...&amp;state=...). All Demo &amp; Real Options accounts are discovered automatically.
            </p>
          </div>

          <label className="block space-y-1">
            <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
              Deriv App ID (Required for pat_ tokens)
            </span>
            <input
              type="text"
              value={appId}
              onChange={(e) => setAppId(e.target.value)}
              placeholder="e.g. 356mjf4UaNxdoqMSlxm3D"
              className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-900 dark:focus:ring-slate-300"
            />
          </label>

          <textarea
            rows={3}
            value={fallbackInput}
            onChange={(e) => setFallbackInput(e.target.value)}
            placeholder="pat_xxxxxxxxxxxxxxxxxxxxxxxx  OR  https://your-redirect-uri/?code=...&state=..."
            className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-900 dark:focus:ring-slate-300"
          />

          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs text-slate-500 dark:text-slate-400">
              Tokens stay exclusively in server session memory and never touch localStorage.
            </span>
            <button
              type="submit"
              disabled={authBusy || !fallbackInput.trim()}
              className="px-4 py-2 text-xs font-semibold rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              {authBusy ? 'Authorizing...' : 'Connect & Discover Accounts'}
            </button>
          </div>
        </form>
      </section>

      {(authError || oauthError) && (
        <div className="border border-rose-300 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-200 rounded-lg px-4 py-3 text-xs font-medium">
          {authError || oauthError}
        </div>
      )}

      {/* Account Switcher & Session Telemetry */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Real & Demo Account Switcher
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {snapshot?.connected
                ? `Connected · App ID ${snapshot.appId} · WebSocket RTT ${snapshot.latencyMs.toFixed(1)} ms`
                : 'Not yet authenticated · Sign in above to discover CR/MF Real and VRTC Demo accounts'}
            </p>
          </div>
          {memory && (
            <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 px-4 py-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-semibold text-slate-900 dark:text-slate-100">
                    Account memory · {memory.account}
                    <span className="ml-2 rounded bg-slate-200 dark:bg-slate-700 px-1.5 py-0.5 text-[11px] uppercase tracking-wide text-slate-700 dark:text-slate-200">
                      {memory.accountType}
                    </span>
                  </div>
                  <div className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                    {memory.durable
                      ? 'Saved to cloud database — restores on every login.'
                      : 'Local cache only (no cloud database configured).'}
                    {memory.inheritsSystemMemory ? ' Inherits shared system knowledge.' : ''}
                    {memory.lastRestoredAt
                      ? ` Cloud restore ${new Date(memory.lastRestoredAt).toLocaleTimeString()} (${memory.lastRestoreRows} rows).`
                      : memory.lastSeenAt
                        ? ` Last sign-in ${new Date(memory.lastSeenAt).toLocaleTimeString()}.`
                        : ''}
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-600 dark:text-slate-400">
                    {Object.entries(memory.counts ?? {})
                      .filter(([, v]) => typeof v === 'number' && v > 0)
                      .slice(0, 10)
                      .map(([k, v]) => (
                        <span key={k}>
                          <span className="font-medium text-slate-800 dark:text-slate-200">{v}</span> {k.replace(/_/g, ' ')}
                        </span>
                      ))}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void handleBackfillHistory()}
                  disabled={backfillBusy || !snapshot?.activeLoginid}
                  className="rounded-md border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                >
                  {backfillBusy ? 'Reconciling…' : 'Import Deriv trade history'}
                </button>
              </div>
              {backfillMsg && <div className="mt-2 text-xs text-slate-600 dark:text-slate-400">{backfillMsg}</div>}
            </div>
          )}

          {snapshot?.activeAccount && (
            <div className="text-right">
              <div className="text-xs text-slate-500 dark:text-slate-400">
                Active ({snapshot.activeAccount.isVirtual ? 'Demo' : 'Real'})
              </div>
              <div className="text-sm font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-50">
                {snapshot.activeAccount.loginid} · {snapshot.activeAccount.balance.toFixed(2)}{' '}
                {snapshot.activeAccount.currency}
              </div>
            </div>
          )}
        </div>

        {snapshot && snapshot.accounts.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400 bg-slate-50 dark:bg-slate-950/40">
                  <th className="py-3 px-4">Login ID</th>
                  <th className="py-3 px-4">Class</th>
                  <th className="py-3 px-4">Currency</th>
                  <th className="py-3 px-4 text-right">Live Balance</th>
                  <th className="py-3 px-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
                {snapshot.accounts.map((acc) => (
                  <tr key={acc.loginid} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="py-3 px-4 font-mono font-semibold text-slate-900 dark:text-slate-100">
                      {acc.loginid}
                    </td>
                    <td className="py-3 px-4">
                      <span
                        className={
                          acc.isVirtual
                            ? 'font-medium text-amber-600 dark:text-amber-400'
                            : 'font-medium text-emerald-600 dark:text-emerald-400'
                        }
                      >
                        {acc.isVirtual ? 'Demo (VRTC)' : 'Real (CR/MF)'}
                      </span>
                      {acc.landingCompany ? ` · ${acc.landingCompany}` : ''}
                    </td>
                    <td className="py-3 px-4 font-mono">{acc.currency}</td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums font-medium">
                      {acc.balance.toFixed(2)}
                    </td>
                    <td className="py-3 px-4 text-right">
                      {acc.isActive ? (
                        <span className="inline-flex items-center gap-1 font-semibold text-emerald-600 dark:text-emerald-400">
                          <ShieldCheck className="w-3.5 h-3.5" /> Active
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={!acc.hasToken || switchBusyId === acc.loginid}
                          onClick={() => void handleSwitchAccount(acc.loginid)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                        >
                          <ArrowLeftRight className="w-3 h-3" />
                          {switchBusyId === acc.loginid ? 'Switching...' : 'Switch'}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
            No Deriv accounts connected yet. Use Sign in with Deriv or Paste OAuth Redirect URL above.
          </div>
        )}
      </section>

      {/* NOTOUCH Universe Scanner & Proposal Matrix */}
      {sessionId && (
        <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
            <div>
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Live NOTOUCH Discovery & Concurrent Proposal Matrix
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Queries Deriv contracts_for for NOTOUCH contracts and streams concurrent proposal payout yields
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleScanUniverse()}
              disabled={scanBusy}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Search className="w-3.5 h-3.5" />
              {scanBusy ? 'Scanning Markets...' : 'Scan NOTOUCH Markets'}
            </button>
          </div>

          <form onSubmit={(e) => void handlePriceMatrix(e)} className="grid grid-cols-1 md:grid-cols-5 gap-3 items-end">
            <label className="space-y-1">
              <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Symbol</span>
              {universe.length > 0 ? (
                <select
                  value={selectedSymbol}
                  onChange={(e) => setSelectedSymbol(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                >
                  {Array.from(new Map(universe.map((u) => [u.symbol, u])).values()).map((u) => (
                    <option key={u.symbol} value={u.symbol}>
                      {u.symbol} · {u.displayName}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  value={selectedSymbol}
                  onChange={(e) => setSelectedSymbol(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                />
              )}
            </label>

            <label className="space-y-1">
              <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Stake</span>
              <input
                type="number"
                step="0.5"
                min="0.35"
                value={stake}
                onChange={(e) => setStake(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
              />
            </label>

            <label className="space-y-1">
              <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Duration</span>
              <div className="flex gap-1.5">
                <input
                  type="number"
                  min="1"
                  value={durationVal}
                  onChange={(e) => setDurationVal(e.target.value)}
                  className="w-20 px-2.5 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                />
                <select
                  value={durationUnit}
                  onChange={(e) => setDurationUnit(e.target.value)}
                  className="flex-1 px-2.5 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
                >
                  <option value="m">Minutes (m)</option>
                  <option value="s">Seconds (s)</option>
                  <option value="t">Ticks (t)</option>
                </select>
              </div>
            </label>

            <label className="space-y-1">
              <span className="text-xs font-medium text-slate-600 dark:text-slate-300">Barrier Offsets (CSV)</span>
              <input
                type="text"
                value={barriersCsv}
                onChange={(e) => setBarriersCsv(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
              />
            </label>

            <button
              type="submit"
              disabled={quoteBusy}
              className="inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white cursor-pointer whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${quoteBusy ? 'animate-spin' : ''}`} />
              {quoteBusy ? 'Pricing...' : 'Price Proposals'}
            </button>
          </form>

          {tradeFeedback && (
            <div className="border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-4 py-2.5 rounded-lg text-xs font-medium text-slate-800 dark:text-slate-200">
              {tradeFeedback}
            </div>
          )}

          {quotes.length > 0 && (
            <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/40 text-slate-500 dark:text-slate-400">
                    <th className="py-2.5 px-3">Barrier</th>
                    <th className="py-2.5 px-3">Duration</th>
                    <th className="py-2.5 px-3 text-right">Spot</th>
                    <th className="py-2.5 px-3 text-right">Ask</th>
                    <th className="py-2.5 px-3 text-right">Payout</th>
                    <th className="py-2.5 px-3 text-right">Yield %</th>
                    <th className="py-2.5 px-3 text-right">Break-Even P(Surv)</th>
                    <th className="py-2.5 px-3 text-right">Execute</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {quotes.map((q, idx) => (
                    <tr key={`${q.barrier}-${idx}`}>
                      <td className="py-2.5 px-3 font-mono font-semibold">{q.barrier}</td>
                      <td className="py-2.5 px-3 font-mono">
                        {q.duration}
                        {q.durationUnit}
                      </td>
                      {q.error ? (
                        <td colSpan={6} className="py-2.5 px-3 text-rose-600 dark:text-rose-400">
                          {q.error}
                        </td>
                      ) : (
                        <>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums">{q.spot}</td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums">{q.askPrice.toFixed(2)}</td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums">{q.payout.toFixed(2)}</td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-emerald-600 dark:text-emerald-400 font-semibold">
                            +{q.yieldPct.toFixed(2)}%
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                            {(q.breakEvenWinProb * 100).toFixed(2)}%
                          </td>
                          <td className="py-2.5 px-3 text-right">
                            <button
                              type="button"
                              onClick={() => void handleBuyProposal(q)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold rounded bg-emerald-600 text-white hover:bg-emerald-700 cursor-pointer whitespace-nowrap"
                            >
                              <TrendingUp className="w-3 h-3" /> Buy
                            </button>
                          </td>
                        </>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Official Deriv Position Mirror & Transaction Feed */}
      {snapshot && (
        <section className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800">
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Open Positions Mirror
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Live contracts on Deriv.com · Agent 16 Best Way Out armed
              </p>
            </div>
            {snapshot.openContracts.length > 0 ? (
              <div className="divide-y divide-slate-200 dark:divide-slate-800 max-h-80 overflow-y-auto">
                {snapshot.openContracts.map((c, idx) => {
                  const cid = Number(c.contract_id);
                  const profit = Number(c.profit ?? 0);
                  const isValidSell = Number(c.is_valid_to_sell ?? 0) === 1;
                  return (
                    <div key={`open-${String(c.contract_id ?? cid)}-${idx}`} className="p-4 flex items-start sm:items-center justify-between gap-4 text-xs">
                      <div className="space-y-1 min-w-0 flex-1">
                        <div className="font-mono font-semibold text-slate-900 dark:text-slate-100 truncate">
                          #{cid} · {String(c.underlying_symbol || c.underlying || c.symbol || '')} · {String(c.contract_type || 'NOTOUCH')}
                        </div>
                        <div className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          Barrier: {String(c.barrier || '-')} · Buy: {Number(c.buy_price ?? 0).toFixed(2)} · Bid:{' '}
                          {Number(c.bid_price ?? 0).toFixed(2)}
                        </div>
                        <OpenPositionTimer
                          contract={c}
                          serverTs={snapshot?.serverTs}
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
                          {profit.toFixed(2)}
                        </span>
                        <button
                          type="button"
                          disabled={!isValidSell}
                          onClick={() => void handleSellEarly(cid)}
                          className="px-3 py-1.5 text-xs font-semibold rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                        >
                          Sell Early
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
                No open contracts on {snapshot.activeLoginid || 'active account'}.
              </div>
            )}
          </div>

          <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800">
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Closed Positions (Settled)
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Completed &amp; early-sold trades synced from Deriv profit_table
              </p>
            </div>
            {(snapshot.closedContracts?.length ?? 0) > 0 ? (
              <div className="divide-y divide-slate-200 dark:divide-slate-800 max-h-80 overflow-y-auto">
                {(snapshot.closedContracts ?? []).map((c, idx) => {
                  const cid = Number(c.contract_id);
                  const buyP = Number(c.buy_price ?? 0);
                  const sellP = Number(c.sell_price ?? c.bid_price ?? 0);
                  const profit = c.profit !== undefined ? Number(c.profit) : Number((sellP - buyP).toFixed(2));
                  return (
                    <div key={`closed-${String(c.contract_id ?? cid)}-${idx}`} className="p-4 flex items-center justify-between gap-4 text-xs">
                      <div className="space-y-1 min-w-0">
                        <div className="font-mono font-semibold text-slate-900 dark:text-slate-100 truncate">
                          #{cid} · {String(c.underlying_symbol || c.shortcode || 'NOTOUCH')}
                        </div>
                        <div className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          Buy: {buyP.toFixed(2)} → Sell: {sellP.toFixed(2)}
                        </div>
                      </div>
                      <span
                        className={`font-mono font-semibold tabular-nums shrink-0 ${
                          profit >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                        }`}
                      >
                        {profit >= 0 ? '+' : ''}
                        {profit.toFixed(2)}
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
                No closed contracts recorded yet.
              </div>
            )}
          </div>

          <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800">
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Live Transaction Stream
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Real-time buys, early sells, and settlements synced from Deriv
              </p>
            </div>
            {snapshot.transactions.length > 0 ? (
              <div className="divide-y divide-slate-200 dark:divide-slate-800 max-h-80 overflow-y-auto">
                {snapshot.transactions.slice(0, 15).map((tx, idx) => {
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
                          {amount.toFixed(2)}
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
                Waiting for live account transactions.
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
