import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import { OverviewSection } from './components/OverviewSection';
import {
  DerivSessionSnapshot,
  TickFrame,
  WarRoomStateSnapshot,
  WindowToggleConfig,
  WorkspaceTab,
  AccountMemorySummary,
} from './types/syndicate';
import { extractWindowToggles } from './components/WindowTogglesBar';

const WarRoomSection = lazy(() =>
  import('./components/WarRoomSection').then((m) => ({ default: m.WarRoomSection }))
);
const DerivBridgeSection = lazy(() =>
  import('./components/DerivBridgeSection').then((m) => ({ default: m.DerivBridgeSection }))
);
const SyndicateMatrixSection = lazy(() =>
  import('./components/SyndicateMatrixSection').then((m) => ({ default: m.SyndicateMatrixSection }))
);
const LearningCouncilSection = lazy(() =>
  import('./components/LearningCouncilSection').then((m) => ({ default: m.LearningCouncilSection }))
);
const BrainRouterSection = lazy(() =>
  import('./components/BrainRouterSection').then((m) => ({ default: m.BrainRouterSection }))
);
const DeploymentSection = lazy(() =>
  import('./components/DeploymentSection').then((m) => ({ default: m.DeploymentSection }))
);

const SAVED_SESSION_KEY = 'notouch_deriv_session_id';

const NAV_ITEMS: { id: WorkspaceTab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'warroom', label: 'War Room' },
  { id: 'deriv', label: 'Deriv Bridge' },
  { id: 'council', label: 'Learning & Brain' },
  { id: 'deploy', label: 'Deployment' },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('overview');
  const [warRoomSubTab, setWarRoomSubTab] = useState<'live' | 'matrix'>('live');
  const [councilSubTab, setCouncilSubTab] = useState<'council' | 'brain'>('council');
  const [darkMode, setDarkMode] = useState(false);
  const [sessionId, setSessionIdState] = useState<string | null>(() => {
    try {
      return localStorage.getItem(SAVED_SESSION_KEY);
    } catch {
      return null;
    }
  });
  const setSessionId = useCallback((sid: string | null) => {
    setSessionIdState(sid);
    try {
      if (sid) {
        localStorage.setItem(SAVED_SESSION_KEY, sid);
      } else {
        localStorage.removeItem(SAVED_SESSION_KEY);
      }
    } catch {
      // Ignore storage quota / privacy mode errors
    }
  }, []);
  const handleLogout = useCallback(() => {
    setSessionId(null);
    setSnapshot(null);
    setLiveWarRoomState(null);
    setLiveTicks({});
  }, [setSessionId]);
  const [snapshot, setSnapshot] = useState<DerivSessionSnapshot | null>(null);
  const [memory, setMemory] = useState<AccountMemorySummary | null>(null);
  const [liveWarRoomState, setLiveWarRoomState] = useState<WarRoomStateSnapshot | null>(null);
  const [liveTicks, setLiveTicks] = useState<Record<string, TickFrame>>({});
  const [wsConnected, setWsConnected] = useState(false);
  const [lastTickAt, setLastTickAt] = useState<number | null>(null);
  const [oauthError, setOauthError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const pendingTicksRef = useRef<Record<string, TickFrame>>({});
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
  }, [darkMode]);

  useEffect(() => {
    const url = new URL(window.location.href);
    const oauthErr = url.searchParams.get('oauth_error');
    if (oauthErr) {
      url.searchParams.delete('oauth_error');
      window.history.replaceState({}, '', url.pathname + url.search);
      setOauthError(oauthErr);
      setActiveTab('deriv');
      return;
    }
    const oauthCode = url.searchParams.get('oauth_code');
    if (oauthCode) {
      url.searchParams.delete('oauth_code');
      window.history.replaceState({}, '', url.pathname + url.search);
      void (async () => {
        try {
          const res = await fetch('/api/auth/deriv/exchange', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: oauthCode }),
          });
          if (res.ok) {
            const data = (await res.json()) as {
              sessionId: string;
              snapshot: DerivSessionSnapshot;
              memory?: AccountMemorySummary | null;
            };
            setOauthError(null);
            setSessionId(data.sessionId);
            setSnapshot(data.snapshot);
            if (data.memory) setMemory(data.memory);
            setActiveTab('deriv');
          } else {
            setOauthError('Failed to complete Deriv OAuth exchange.');
            setActiveTab('deriv');
          }
        } catch {
          setOauthError('Network error completing Deriv OAuth exchange.');
          setActiveTab('deriv');
        }
      })();
    }
  }, []);

  // Per-account memory: restored server-side on login; the summary is re-fetched on
  // every session (re)connect so a browser refresh shows what was loaded back.
  const refreshMemory = useCallback(async (sid: string | null) => {
    if (!sid) {
      setMemory(null);
      return;
    }
    try {
      const res = await fetch('/api/learning/memory', { headers: { Authorization: `Bearer ${sid}` } });
      if (res.ok) setMemory((await res.json()) as AccountMemorySummary);
    } catch {
      // Transient: the next snapshot poll retries.
    }
  }, []);

  useEffect(() => {
    void refreshMemory(sessionId);
    const controller = new AbortController();
    const headers: Record<string, string> = {};
    if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
    fetch('/api/war-room/state', { headers, signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: WarRoomStateSnapshot | null) => {
        if (data && data.settings) setLiveWarRoomState(data);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [sessionId, refreshMemory]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const origin = event.origin;
      if (
        !origin.endsWith('.run.app') &&
        !origin.endsWith('.vercel.app') &&
        !origin.endsWith('.onrender.com') &&
        !origin.endsWith('.koyeb.app') &&
        !origin.endsWith('.hf.space') &&
        !origin.includes('localhost') &&
        !origin.includes('127.0.0.1') &&
        origin !== window.location.origin
      ) {
        return;
      }
      if (event.data?.type === 'DERIV_OAUTH_SUCCESS' && event.data.sessionId) {
        setOauthError(null);
        setSessionId(String(event.data.sessionId));
        if (event.data.snapshot) {
          setSnapshot(event.data.snapshot as DerivSessionSnapshot);
        }
        if (event.data.memory) {
          setMemory(event.data.memory as AccountMemorySummary);
        }
        setActiveTab('deriv');
      } else if (event.data?.type === 'DERIV_OAUTH_ERROR' && event.data.error) {
        setOauthError(String(event.data.error));
        setActiveTab('deriv');
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const flushTickBatch = useCallback(() => {
    rafRef.current = null;
    const batch = pendingTicksRef.current;
    if (Object.keys(batch).length === 0) return;
    pendingTicksRef.current = {};
    setLiveTicks((prev) => ({ ...prev, ...batch }));
    setLastTickAt(Date.now());
  }, []);

  useEffect(() => {
    if (!sessionId) {
      setWsConnected(false);
      return;
    }

    let cancelled = false;
    let reconnectAttempt = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connectWs = async () => {
      if (cancelled) return;
      let configuredWs = (import.meta.env.VITE_BACKEND_WS_URL || '').trim();
      if (!configuredWs) {
        try {
          const healthRes = await fetch('/api/health');
          if (healthRes.ok) {
            const health = (await healthRes.json()) as { wsOrigin?: string };
            if (health.wsOrigin) {
              configuredWs = health.wsOrigin.trim();
            }
          }
        } catch {
          // Fall back to current origin
        }
      }
      if (cancelled) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const baseWs = configuredWs
        ? configuredWs.replace(/^http(s?):\/\//i, 'ws$1://').replace(/\/$/, '')
        : `${protocol}//${window.location.host}`;
      const wsUrl = `${baseWs}/ws?sessionId=${encodeURIComponent(sessionId)}`;

      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        reconnectAttempt = 0;
        if (!cancelled) setWsConnected(true);
      };

      ws.onmessage = (msg) => {
        try {
          const parsed = JSON.parse(msg.data) as { type: string; data: unknown };
          if (parsed.type === 'tick' && parsed.data && typeof parsed.data === 'object') {
            const t = parsed.data as TickFrame;
            if (t.symbol && t.quote > 0) {
              pendingTicksRef.current[t.symbol] = t;
              if (rafRef.current === null) {
                rafRef.current = requestAnimationFrame(flushTickBatch);
              }
            }
          } else if (parsed.type === 'snapshot' && parsed.data) {
            setSnapshot(parsed.data as DerivSessionSnapshot);
          } else if (parsed.type === 'war_room_state' && parsed.data) {
            setLiveWarRoomState(parsed.data as WarRoomStateSnapshot);
          } else if (parsed.type === 'latency' && parsed.data && typeof parsed.data === 'object') {
            const lat = Number((parsed.data as { latencyMs?: number }).latencyMs ?? 0);
            setSnapshot((prev) => (prev ? { ...prev, latencyMs: lat } : prev));
          }
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onclose = () => {
        if (cancelled) return;
        setWsConnected(false);
        wsRef.current = null;
        const delayMs = Math.min(15000, 1000 * Math.pow(2, reconnectAttempt));
        reconnectAttempt += 1;
        reconnectTimer = setTimeout(() => {
          void connectWs();
        }, delayMs);
      };

      ws.onerror = () => {
        ws.close();
      };
    };

    void connectWs();

    return () => {
      cancelled = true;
      setWsConnected(false);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [sessionId, flushTickBatch]);

  // Lightweight 30s fallback poll only (WS pushes live snapshots & ticks in real time)
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    const syncSnapshot = async () => {
      if (document.hidden) return;
      try {
        const res = await fetch('/api/deriv/snapshot', {
          headers: { Authorization: `Bearer ${sessionId}` },
        });
        if (!cancelled) {
          if (res.status === 401) {
            setSessionId(null);
            setSnapshot(null);
          } else if (res.ok) {
            const data = (await res.json()) as DerivSessionSnapshot;
            setSnapshot(data);
          }
        }
      } catch {
        // Ignore transient network hiccup
      }
    };
    const timer = setInterval(() => {
      void syncSnapshot();
    }, 30000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [sessionId]);

  const activeWindowToggles = extractWindowToggles(
    liveWarRoomState?.settings,
    Boolean(liveWarRoomState?.settings?.allowFull5mWindow)
  );

  const handleUpdateWindowToggles = useCallback(
    async (patch: Partial<WindowToggleConfig>) => {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
      const res = await fetch('/api/war-room/config', {
        method: 'POST',
        headers,
        body: JSON.stringify(patch),
      });
      const data = (await res.json()) as WarRoomStateSnapshot & { error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'Failed to update execution window toggles.');
      }
      setLiveWarRoomState(data);
    },
    [sessionId]
  );

  const primaryCtaLabel = snapshot?.activeAccount
    ? `${snapshot.activeAccount.loginid} · ${snapshot.activeAccount.balance.toFixed(2)} ${snapshot.activeAccount.currency}`
    : 'Connect Deriv';

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      {/* Strict 3-Zone Top Bar Contract */}
      <header className="border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <div className="max-w-7xl mx-auto px-6 h-16 flex items-center justify-between gap-8">
          <button
            type="button"
            onClick={() => setActiveTab('overview')}
            className="text-lg font-bold tracking-tight text-slate-900 dark:text-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
          >
            NOTOUCH Syndicate
          </button>

          <nav className="hidden md:flex items-center gap-6 text-sm font-medium">
            {NAV_ITEMS.map((item) => {
              const isActive =
                activeTab === item.id || (item.id === 'warroom' && activeTab === 'matrix');
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    isActive
                      ? 'border-slate-900 text-slate-900 dark:border-slate-100 dark:text-slate-50'
                      : 'border-transparent text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>

          <div className="shrink-0 flex items-center gap-2">
            <button
              type="button"
              onClick={() => setActiveTab('deriv')}
              className="px-4 py-2 text-xs font-semibold font-mono tabular-nums rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {primaryCtaLabel}
            </button>
            {sessionId && (
              <button
                type="button"
                onClick={handleLogout}
                className="px-2.5 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                Log Out
              </button>
            )}
          </div>
        </div>

        <div className="md:hidden border-t border-slate-200 dark:border-slate-800 px-4 py-2 flex items-center gap-4 overflow-x-auto text-xs font-medium">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              className={`whitespace-nowrap shrink-0 py-1 ${
                activeTab === item.id
                  ? 'text-slate-900 dark:text-slate-50 font-semibold'
                  : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </header>

      <div className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
        <div className="max-w-7xl mx-auto px-6 py-2.5 flex items-center justify-between gap-4 text-xs text-slate-500 dark:text-slate-400">
          <div className="flex items-center gap-2 font-mono">
            <span>Phases 1–4 Active ·</span>
            {snapshot?.connected ? (
              <span className="text-emerald-600 dark:text-emerald-400">
                Deriv WS Live ({snapshot.latencyMs.toFixed(1)} ms)
              </span>
            ) : (
              <span>Deriv WS Disconnected</span>
            )}
            {sessionId && (
              <span className={wsConnected ? 'text-sky-600 dark:text-sky-400' : 'text-amber-600 dark:text-amber-400'}>
                · Stream {wsConnected ? 'Instant' : 'Reconnecting'}
                {lastTickAt ? ` (${Object.keys(liveTicks).length} syms)` : ''}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => setDarkMode((prev) => !prev)}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white cursor-pointer whitespace-nowrap shrink-0"
          >
            {darkMode ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            {darkMode ? 'Light Surface' : 'Dark Surface'}
          </button>
        </div>
      </div>

      <main className="flex-1 max-w-7xl w-full mx-auto px-6 py-8">
        <Suspense
          fallback={
            <div className="py-12 text-center text-xs font-mono text-slate-500 dark:text-slate-400">
              Loading module...
            </div>
          }
        >
          {activeTab === 'overview' && (
            <OverviewSection
              snapshot={snapshot}
              windowToggles={activeWindowToggles}
              onUpdateWindowToggles={handleUpdateWindowToggles}
              onNavigate={setActiveTab}
            />
          )}

          {(activeTab === 'warroom' || activeTab === 'matrix') && (
            <div className="space-y-6">
              <div className="inline-flex items-center gap-1 p-1 bg-slate-200/70 dark:bg-slate-900 rounded-lg border border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => {
                    setWarRoomSubTab('live');
                    setActiveTab('warroom');
                  }}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    warRoomSubTab === 'live' && activeTab === 'warroom'
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-50 shadow-sm'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  Live War Room & Heatmap
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setWarRoomSubTab('matrix');
                    setActiveTab('matrix');
                  }}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    warRoomSubTab === 'matrix' || activeTab === 'matrix'
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-50 shadow-sm'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  Config Matrix & 20-Agent Bench
                </button>
              </div>

              {warRoomSubTab === 'matrix' || activeTab === 'matrix' ? (
                <SyndicateMatrixSection
                  sessionId={sessionId}
                  windowToggles={activeWindowToggles}
                  onUpdateWindowToggles={handleUpdateWindowToggles}
                />
              ) : (
                <WarRoomSection
                  sessionId={sessionId}
                  derivSnapshot={snapshot}
                  liveWarRoomState={liveWarRoomState}
                  liveTicks={liveTicks}
                  wsConnected={wsConnected}
                  onSnapshotUpdate={setSnapshot}
                  onWarRoomStateUpdate={setLiveWarRoomState}
                  onNavigateToDeriv={() => setActiveTab('deriv')}
                />
              )}
            </div>
          )}

          {activeTab === 'deriv' && (
            <DerivBridgeSection
              memory={memory}
              onMemoryUpdate={setMemory}
              sessionId={sessionId}
              snapshot={snapshot}
              oauthError={oauthError}
              onAuthenticated={(sid, snap) => {
                setOauthError(null);
                setSessionId(sid);
                setSnapshot(snap);
              }}
              onSnapshotUpdate={setSnapshot}
            />
          )}

          {activeTab === 'council' && (
            <div className="space-y-6">
              <div className="inline-flex items-center gap-1 p-1 bg-slate-200/70 dark:bg-slate-900 rounded-lg border border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setCouncilSubTab('council')}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    councilSubTab === 'council'
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-50 shadow-sm'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  Self-Learning Council (7 Methods)
                </button>
                <button
                  type="button"
                  onClick={() => setCouncilSubTab('brain')}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    councilSubTab === 'brain'
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-50 shadow-sm'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  Cognitive Brain Router & Schema Test
                </button>
              </div>

              {councilSubTab === 'council' ? <LearningCouncilSection sessionId={sessionId} /> : <BrainRouterSection />}
            </div>
          )}

          {activeTab === 'deploy' && <DeploymentSection onNavigate={setActiveTab} />}
        </Suspense>
      </main>
    </div>
  );
}
