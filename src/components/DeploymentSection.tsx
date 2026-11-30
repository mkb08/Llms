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

  const step1Auth = `gcloud auth login
gcloud config set project YOUR_GCP_PROJECT_ID
gcloud services enable run.googleapis.com cloudbuild.googleapis.com secretmanager.googleapis.com artifactregistry.googleapis.com`;

  const step2Secret = `echo -n "YOUR_GEMINI_API_KEY" | gcloud secrets create GEMINI_API_KEY --data-file=-
# Grant Cloud Run compute service account access to read GEMINI_API_KEY:
PROJECT_NUM=$(gcloud projects describe YOUR_GCP_PROJECT_ID --format="value(projectNumber)")
gcloud secrets add-iam-policy-binding GEMINI_API_KEY \\
  --member="serviceAccount:\${PROJECT_NUM}-compute@developer.gserviceaccount.com" \\
  --role="roles/secretmanager.secretAccessor"`;

  const step3CloudRun = `gcloud run deploy notouch-syndicate \\
  --source . \\
  --region europe-west3 \\
  --platform managed \\
  --allow-unauthenticated \\
  --session-affinity \\
  --timeout 3600 \\
  --min-instances 1 \\
  --memory 1Gi \\
  --set-env-vars "NODE_ENV=production,DERIV_APP_ID=YOUR_DERIV_APP_ID" \\
  --set-secrets "GEMINI_API_KEY=GEMINI_API_KEY:latest"`;

  const step4AppUrl = `# Copy the Service URL printed by Step 3 (e.g. https://notouch-syndicate-xxxxx-ey.a.run.app) and set APP_URL:
gcloud run services update notouch-syndicate \\
  --region europe-west3 \\
  --update-env-vars "APP_URL=https://YOUR-CLOUD-RUN-SERVICE.a.run.app"`;

  const step5Vercel = `# 1. Replace YOUR-CLOUD-RUN-SERVICE.a.run.app inside vercel.json with your Step 3 URL
# 2. Deploy frontend to Vercel Edge:
npm i -g vercel
vercel login
vercel --prod`;

  const devCallback = `${currentOrigin || 'https://ais-dev-w6cgvsowatm424nmlzizji-614199990874.europe-west3.run.app'}/auth/callback`;
  const prodCallback = 'https://ais-pre-w6cgvsowatm424nmlzizji-614199990874.europe-west3.run.app/auth/callback';

  return (
    <div className="space-y-8">
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 md:p-8 space-y-3">
        <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
          Step-by-Step Production Deployment · Google Cloud Run + Secret Manager + Vercel
        </p>
        <h2 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-slate-50">
          Google Cloud Run & Vercel Deployment Playbook
        </h2>
        <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed max-w-3xl">
          Follow these 5 steps in order to deploy the full-stack NOTOUCH Syndicate on Google Cloud Run (keeping persistent WebSockets, SQLite WAL, and 20-agent background loops alive 24/7 with min-instances=1) and optionally front it with Vercel Edge.
        </p>
      </section>

      {/* Deriv App Registration Callback URLs */}
      <section className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
          <div>
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">
              Deriv Developer Portal OAuth Callback URLs
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Register your AI Studio URLs now, and add your Cloud Run / Vercel URL + /auth/callback after Step 3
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
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Development Preview Callback</span>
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
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Shared / Production Callback</span>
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

      {/* Step-by-Step CLI Cards */}
      <section className="space-y-4">
        {[
          {
            id: 's1',
            title: 'Step 1 · Authenticate Google Cloud CLI & Enable Required APIs',
            desc: 'Select your billing-enabled Google Cloud project and activate Cloud Run, Cloud Build, and Secret Manager.',
            cmd: step1Auth,
          },
          {
            id: 's2',
            title: 'Step 2 · Store Your Gemini API Key Safely in Secret Manager',
            desc: 'Keeps GEMINI_API_KEY encrypted on Google Cloud and grants your Cloud Run service account read access.',
            cmd: step2Secret,
          },
          {
            id: 's3',
            title: 'Step 3 · Build & Deploy to Google Cloud Run (Full-Stack + WebSockets)',
            desc: 'Deploys the Dockerfile on port 8080 with session affinity, 3600s WebSocket timeout, and 1 always-warm instance.',
            cmd: step3CloudRun,
          },
          {
            id: 's4',
            title: 'Step 4 · Bind APP_URL & Register Final Deriv Callback URL',
            desc: 'Update APP_URL with your live Cloud Run URL and add https://YOUR-CLOUD-RUN-SERVICE.a.run.app/auth/callback at developers.deriv.com.',
            cmd: step4AppUrl,
          },
          {
            id: 's5',
            title: 'Step 5 · Optional Vercel Edge Frontend Proxy',
            desc: 'Point vercel.json rewrites to your Cloud Run URL so Vercel serves static UI assets globally while WebSocket/API calls route to Cloud Run.',
            cmd: step5Vercel,
          },
        ].map((step) => (
          <div
            key={step.id}
            className="border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-xl p-6 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">{step.title}</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">{step.desc}</p>
              </div>
              <button
                type="button"
                onClick={() => void copyText(step.id, step.cmd)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap shrink-0"
              >
                {copiedId === step.id ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedId === step.id ? 'Copied' : 'Copy Command'}
              </button>
            </div>
            <pre className="text-xs leading-relaxed bg-slate-950 text-slate-200 rounded-lg p-4 overflow-x-auto border border-slate-800">
              {step.cmd}
            </pre>
          </div>
        ))}
      </section>
    </div>
  );
}
