import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Database,
  ExternalLink,
  GitBranch,
  KeyRound,
  RefreshCw,
  Server,
} from 'lucide-react';
import { EnvStatusResponse, WorkspaceTab } from '../types/syndicate';

interface DeploymentSectionProps {
  onNavigate?: (tab: WorkspaceTab) => void;
}

const ENV_TEMPLATE_SNIPPET = `APP_URL=https://llms-pdpf.onrender.com
DATABASE_URL=postgresql://USER:PASSWORD@HOST/neondb?sslmode=require
DERIV_APP_ID=1089
GEMINI_API_KEY=
GROQ_API_KEY=
NVIDIA_NIM_API_KEY=
PORT=10000
VITE_BACKEND_WS_URL=wss://llms-pdpf.onrender.com`;

export function DeploymentSection({ onNavigate }: DeploymentSectionProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [envStatus, setEnvStatus] = useState<EnvStatusResponse | null>(null);
  const [loadingEnv, setLoadingEnv] = useState(true);
  const [envError, setEnvError] = useState<string | null>(null);
  const currentOrigin = typeof window !== 'undefined' ? window.location.origin : '';

  const loadEnvStatus = useCallback(async () => {
    setLoadingEnv(true);
    setEnvError(null);
    try {
      const res = await fetch('/api/system/env-status');
      if (!res.ok) {
        throw new Error(`Status check failed (${res.status})`);
      }
      const data = (await res.json()) as EnvStatusResponse;
      setEnvStatus(data);
    } catch (err) {
      setEnvError(err instanceof Error ? err.message : 'Unable to verify server environment status.');
    } finally {
      setLoadingEnv(false);
    }
  }, []);

  useEffect(() => {
    void loadEnvStatus();
  }, [loadEnvStatus]);

  const copyText = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const renderBackendUrl = envStatus?.renderBackendUrl || 'https://llms-pdpf.onrender.com';
  const renderWsUrl = envStatus?.wsOrigin || renderBackendUrl.replace(/^http(s?):\/\//i, 'ws$1://');

  const vercelJsonSnippet = `{
  "framework": "vite",
  "buildCommand": "npm run build",
  "outputDirectory": "dist",
  "rewrites": [
    { "source": "/api/(.*)", "destination": "${renderBackendUrl}/api/$1" },
    { "source": "/auth/callback", "destination": "${renderBackendUrl}/auth/callback" },
    { "source": "/auth/callback/", "destination": "${renderBackendUrl}/auth/callback/" },
    { "source": "/(.*)", "destination": "/index.html" }
  ]
}`;

  const currentCallback = `${currentOrigin || renderBackendUrl}/auth/callback`;
  const renderCallback = `${renderBackendUrl}/auth/callback`;
  const vercelCallback = 'https://llms-beta.vercel.app/auth/callback';

  const missingRequired = (envStatus?.items ?? []).filter((item) => item.required && !item.configured);
  const configuredCount = (envStatus?.items ?? []).filter((item) => item.configured).length;
  const totalCount = (envStatus?.items ?? []).length;

  return (
    <div className="space-y-8">
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 md:p-8 space-y-3">
        <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
          Production Hosting &amp; Readiness · GitHub ({envStatus?.githubRepo || 'mkb08/Llms'}) · Render + Neon PostgreSQL + Vercel
        </p>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-2 max-w-3xl">
            <h2 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-50">
              Environment Keys, Render Backend &amp; Neon Sync Status
            </h2>
            <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
              Non-secret defaults (Render port, Deriv default App ID, and Vercel backend rewrites) are imported directly from GitHub config files. Secret credentials such as Neon DATABASE_URL and LLM API keys are verified read-only from server environment variables—set or update secrets directly in Render Environment or AI Studio Secrets.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void loadEnvStatus()}
              disabled={loadingEnv}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-60 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingEnv ? 'animate-spin' : ''}`} />
              Refresh Status
            </button>
            {onNavigate && (
              <button
                type="button"
                onClick={() => onNavigate('deriv')}
                className="px-3 py-2 text-xs font-semibold rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white cursor-pointer"
              >
                Open Deriv Bridge
              </button>
            )}
          </div>
        </div>
      </section>

      {/* Live Infrastructure & Key Verification Summary */}
      <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Persistent Database</span>
            <Database className="w-4 h-4 text-slate-400" />
          </div>
          <div
            className={`text-sm font-mono font-semibold ${
              envStatus?.postgresActive
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-amber-600 dark:text-amber-400'
            }`}
          >
            {envStatus?.postgresActive ? 'Neon PostgreSQL Active' : envStatus?.storageMode || 'Checking...'}
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            {envStatus?.postgresActive
              ? 'Durable cross-restart storage active'
              : 'Using local SQLite cache until DATABASE_URL is connected'}
          </p>
        </div>

        <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>GitHub Repo Sync</span>
            <GitBranch className="w-4 h-4 text-slate-400" />
          </div>
          <div className="text-sm font-mono font-semibold text-slate-900 dark:text-slate-100">
            {envStatus?.githubRepo || 'mkb08/Llms'}
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            {envStatus?.envExampleCount ?? 0} env keys declared in .env.example &amp; render.yaml
          </p>
        </div>

        <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Server Environment</span>
            <KeyRound className="w-4 h-4 text-slate-400" />
          </div>
          <div className="text-sm font-mono font-semibold text-slate-900 dark:text-slate-100">
            {totalCount > 0 ? `${configuredCount} / ${totalCount} Ready` : 'Checking...'}
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            {missingRequired.length === 0
              ? 'All required runtime keys verified'
              : `${missingRequired.length} required var(s) missing in server env`}
          </p>
        </div>

        <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>BrainRouter &amp; Stream</span>
            <Server className="w-4 h-4 text-slate-400" />
          </div>
          <div className="text-sm font-mono font-semibold text-slate-900 dark:text-slate-100">
            Gemini {envStatus?.brain.geminiSlotCount ?? 0} · Groq {envStatus?.brain.groqConfigured ? 'ON' : 'OFF'} · NIM{' '}
            {envStatus?.brain.nvidiaConfigured ? 'ON' : 'OFF'}
          </div>
          <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate">
            WS: {renderWsUrl}
          </p>
        </div>
      </section>

      {/* Environment & Secrets Readiness Checklist */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-4">
          <div>
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Environment Variables &amp; API Key Readiness (Read-Only Server Check)
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              GitHub-importable non-secret settings load automatically from render.yaml &amp; vercel.json. Secret keys must be pasted in Render → Environment or AI Studio Secrets (never entered in browser UI).
            </p>
          </div>
          <button
            type="button"
            onClick={() => void copyText('env-tpl', ENV_TEMPLATE_SNIPPET)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap shrink-0"
          >
            {copiedId === 'env-tpl' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
            {copiedId === 'env-tpl' ? 'Copied Template' : 'Copy Render Env Template'}
          </button>
        </div>

        {envError && (
          <div className="rounded-lg border border-rose-300 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/40 px-4 py-3 text-xs text-rose-800 dark:text-rose-200">
            {envError}
          </div>
        )}

        <div className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
          {(envStatus?.items ?? []).map((item) => (
            <div
              key={item.key}
              className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs bg-white dark:bg-slate-900"
            >
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">{item.key}</span>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded font-mono text-[11px] font-semibold ${
                      item.configured
                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800'
                        : item.required
                          ? 'bg-rose-50 text-rose-700 border border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800'
                          : 'bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800'
                    }`}
                  >
                    {item.configured ? (
                      <CheckCircle2 className="w-3 h-3" />
                    ) : (
                      <AlertTriangle className="w-3 h-3" />
                    )}
                    {item.configured ? 'Configured' : item.required ? 'Missing (Required)' : 'Not Set (Optional)'}
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 font-mono text-[10px] text-slate-600 dark:text-slate-300">
                    source: {item.source}
                  </span>
                  {item.importableFromGithub && (
                    <span className="px-1.5 py-0.5 rounded bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-800 font-mono text-[10px] text-sky-700 dark:text-sky-300">
                      GitHub-imported default{item.importedDefault ? `: ${item.importedDefault}` : ''}
                    </span>
                  )}
                </div>
                <p className="text-slate-600 dark:text-slate-400">{item.note}</p>
              </div>
              <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 shrink-0">
                {item.configured
                  ? 'Verified server-side'
                  : item.importableFromGithub
                    ? 'Uses GitHub fallback · override in Render Env'
                    : 'Set in Render Env / AI Studio Secrets'}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Free Backend Options */}
      <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-5 space-y-2">
          <div className="text-xs font-medium text-emerald-600 dark:text-emerald-400">Option 1 · Render + Neon (Active Stack)</div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Render Docker + Neon Postgres</h3>
          <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            Connected to GitHub (mkb08/Llms) via render.yaml + Dockerfile. Keep APP_URL, DATABASE_URL, DERIV_APP_ID, PORT=10000, VITE_BACKEND_WS_URL, and LLM keys synced in Render Environment.
          </p>
        </div>
        <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-5 space-y-2">
          <div className="text-xs font-medium text-emerald-600 dark:text-emerald-400">Option 2 · Always-On Free</div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Koyeb Free Nano</h3>
          <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            Connect GitHub repo mkb08/Llms using Dockerfile, port 8080, add DATABASE_URL + GEMINI_API_KEY + DERIV_APP_ID. Supports WebSockets cleanly without free-tier sleep.
          </p>
        </div>
        <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-5 space-y-2">
          <div className="text-xs font-medium text-emerald-600 dark:text-emerald-400">Option 3 · 16GB RAM Free</div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Hugging Face Spaces (Docker)</h3>
          <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            Create a blank Docker Space, set PORT=7860 + secrets, and run 2 vCPU / 16 GB RAM completely free with WebSockets enabled.
          </p>
        </div>
      </section>

      {/* Deriv App Registration Callback URLs */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
          <div>
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Deriv Developer Portal OAuth Callback URLs
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Register your active origin callback at developers.deriv.com so popup OAuth works on both Vercel and Render
            </p>
          </div>
          <a
            href="https://developers.deriv.com/"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:underline whitespace-nowrap shrink-0"
          >
            Open Deriv Developers <ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Current Browser Origin</span>
              <button
                type="button"
                onClick={() => void copyText('cur-cb', currentCallback)}
                className="inline-flex items-center gap-1 text-xs font-medium text-slate-700 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white cursor-pointer"
              >
                {copiedId === 'cur-cb' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedId === 'cur-cb' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <div className="font-mono text-xs break-all text-slate-900 dark:text-slate-100">{currentCallback}</div>
          </div>

          <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Vercel Edge Callback</span>
              <button
                type="button"
                onClick={() => void copyText('vercel-cb', vercelCallback)}
                className="inline-flex items-center gap-1 text-xs font-medium text-slate-700 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white cursor-pointer"
              >
                {copiedId === 'vercel-cb' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedId === 'vercel-cb' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <div className="font-mono text-xs break-all text-slate-900 dark:text-slate-100">{vercelCallback}</div>
          </div>

          <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Render Backend Callback</span>
              <button
                type="button"
                onClick={() => void copyText('render-cb', renderCallback)}
                className="inline-flex items-center gap-1 text-xs font-medium text-slate-700 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white cursor-pointer"
              >
                {copiedId === 'render-cb' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedId === 'render-cb' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <div className="font-mono text-xs break-all text-slate-900 dark:text-slate-100">{renderCallback}</div>
          </div>
        </div>
      </section>

      {/* Vercel Rewrite Config */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Vercel Edge Proxy + Render WebSocket Bridge (vercel.json)
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              API &amp; OAuth requests rewrite to {renderBackendUrl}, and WebSocket connects dynamically via /api/health wsOrigin ({renderWsUrl}) or VITE_BACKEND_WS_URL.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void copyText('vj', vercelJsonSnippet)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap shrink-0"
          >
            {copiedId === 'vj' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
            {copiedId === 'vj' ? 'Copied' : 'Copy vercel.json'}
          </button>
        </div>
        <pre className="text-xs leading-relaxed bg-slate-950 text-slate-200 rounded-lg p-4 overflow-x-auto border border-slate-800">
          {vercelJsonSnippet}
        </pre>
      </section>
    </div>
  );
}
