import { useState } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';

export function DeploymentSection() {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const currentOrigin = typeof window !== 'undefined' ? window.location.origin : '';

  const copyText = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const vercelJsonSnippet = `{
  "framework": "vite",
  "buildCommand": "npm run build",
  "outputDirectory": "dist",
  "rewrites": [
    { "source": "/api/(.*)", "destination": "https://YOUR-FREE-BACKEND.onrender.com/api/$1" },
    { "source": "/auth/callback", "destination": "https://YOUR-FREE-BACKEND.onrender.com/auth/callback" },
    { "source": "/auth/callback/", "destination": "https://YOUR-FREE-BACKEND.onrender.com/auth/callback/" },
    { "source": "/(.*)", "destination": "/index.html" }
  ]
}`;

  const devCallback = `${currentOrigin || 'https://ais-dev-w6cgvsowatm424nmlzizji-614199990874.europe-west3.run.app'}/auth/callback`;
  const prodCallback = 'https://ais-pre-w6cgvsowatm424nmlzizji-614199990874.europe-west3.run.app/auth/callback';

  return (
    <div className="space-y-8">
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 md:p-8 space-y-3">
        <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
          Zero-Cost Production Hosting · Render / Koyeb / Hugging Face Free Tier + Vercel
        </p>
        <h2 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-50">
          Free Container Backend + Vercel Edge Hosting Guide
        </h2>
        <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed max-w-3xl">
          Because Deriv WebSockets and 5-minute background loops require a persistent server, pair a 100% free Docker host (Render Free Web Service via render.yaml, Koyeb Free Nano, or Hugging Face Spaces Docker) with Vercel for your frontend. No credit card required.
        </p>
      </section>

      {/* Free Backend Options */}
      <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-5 space-y-2">
          <div className="text-xs font-medium text-emerald-600 dark:text-emerald-400">Option 1 · Render + Neon (Recommended)</div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Render Free + Neon Postgres</h3>
          <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            Connect GitHub (mkb08/Llms) via render.yaml Blueprint, pick Free plan + same region as Neon, and paste DATABASE_URL, GEMINI_API_KEY, and DERIV_APP_ID.
          </p>
        </div>
        <div className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-5 space-y-2">
          <div className="text-xs font-medium text-emerald-600 dark:text-emerald-400">Option 2 · Always-On Free</div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Koyeb Free Nano</h3>
          <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            Connect GitHub repo mkb08/Llms using Dockerfile, port 8080, add GEMINI_API_KEY + DERIV_APP_ID. Supports WebSockets cleanly.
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
              Add your Vercel URL + /auth/callback once deployed at developers.deriv.com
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

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">AI Studio Dev Callback</span>
              <button
                type="button"
                onClick={() => void copyText('dev-cb', devCallback)}
                className="inline-flex items-center gap-1 text-xs font-medium text-slate-700 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white cursor-pointer"
              >
                {copiedId === 'dev-cb' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedId === 'dev-cb' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <div className="font-mono text-xs break-all text-slate-900 dark:text-slate-100">{devCallback}</div>
          </div>

          <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">AI Studio Shared Callback</span>
              <button
                type="button"
                onClick={() => void copyText('prod-cb', prodCallback)}
                className="inline-flex items-center gap-1 text-xs font-medium text-slate-700 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white cursor-pointer"
              >
                {copiedId === 'prod-cb' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedId === 'prod-cb' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <div className="font-mono text-xs break-all text-slate-900 dark:text-slate-100">{prodCallback}</div>
          </div>
        </div>
      </section>

      {/* Vercel Rewrite Config */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Connecting Vercel Frontend to Your Free Backend (vercel.json + VITE_BACKEND_WS_URL)
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              In Vercel Project Settings → Environment Variables, set VITE_BACKEND_WS_URL = wss://YOUR-FREE-BACKEND.onrender.com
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
