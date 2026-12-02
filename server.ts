import { getMarketPolicy, saveMarketPolicy, getMarketRankings } from './server/marketPolicy.ts';
import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import {
  isValidDerivAppId,
  parseDerivFallbackInput,
  SESSION_MANAGER,
} from './server/derivService.ts';
import { BRAIN_ROUTER, type Last3MinEvaluationInput } from './server/brainRouter.ts';
import {
  durationToSeconds,
  evaluateMatrixCell,
  getChronometerState,
  type MatrixCellEvaluation,
  normalizeWindowToggles,
  RECON_TRACKER,
  type WindowToggleConfig,
} from './server/windowMatrix.ts';
import {
  type ContractToggleConfig,
  type ContractTypeId,
  normalizeContractToggles,
  normalizeContractType,
} from './server/contractTypes.ts';
import { DATA_COLLECTOR } from './server/dataCollector.ts';
import { LEARNING_ENGINE } from './server/selfLearningEngine.ts';
import { evaluateAll20Agents } from './server/agentsNotouch.ts';
import { ensureBridgeTickIngestion, WAR_ROOM_MANAGER } from './server/warRoomCouncil.ts';
import { LEARNING_ORCHESTRATOR } from './server/learningOrchestrator.ts';
import { LEARNING_AGENT } from './server/learningAgent.ts';
import { TRADE_LEDGER } from './server/tradeLedger.ts';
import { MATRIX_LAB } from './server/matrixLab.ts';
import { PATTERN_LAB } from './server/patternLab.ts';
import { RL_POLICY } from './server/rlPolicy.ts';
import { STRATEGY_DISCOVERY } from './server/strategyDiscovery.ts';
import { LESSON_STORE } from './server/lessonStore.ts';
import { ACCOUNT_MEMORY } from './server/accountMemory.ts';
import { SYSTEM_SCOPE, isValidLoginid, runWithAccount } from './server/accountScope.ts';

function parseCliFlag(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : undefined;
}

const cliPort = Number(parseCliFlag('--port'));
const PORT = Number.isFinite(cliPort) && cliPort > 0 ? cliPort : Number(process.env.PORT || 3000);
const HOST = parseCliFlag('--host') || '0.0.0.0';
const IS_PROD = process.env.NODE_ENV === 'production';

process.on('unhandledRejection', (reason) => {
  console.error('[Process Guard] Unhandled Promise Rejection:', reason instanceof Error ? reason.stack || reason.message : reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Process Guard] Uncaught Exception:', err instanceof Error ? err.stack || err.message : err);
});

function extractBearerSession(req: { headers: Record<string, unknown> }): string | null {
  const raw = req.headers.authorization;
  const auth = typeof raw === 'string' ? raw : Array.isArray(raw) ? String(raw[0] ?? '') : '';
  if (auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  return null;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function resolveAppBaseUrl(req: Request): string {
  if (process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL') {
    return process.env.APP_URL.replace(/\/$/, '');
  }
  const forwardedHost = req.get('x-forwarded-host') || req.get('host') || 'localhost:3000';
  const forwardedProto = (req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
  return `${forwardedProto}://${forwardedHost}`;
}

function resolveConfiguredWsOrigin(): string {
  const explicitWs = (process.env.VITE_BACKEND_WS_URL || '').trim();
  if (explicitWs) {
    return explicitWs.replace(/^http(s?):\/\//i, 'ws$1://').replace(/\/$/, '');
  }
  const appUrl = (process.env.APP_URL || '').trim();
  if (appUrl && appUrl !== 'MY_APP_URL' && /^https?:\/\//i.test(appUrl)) {
    return appUrl.replace(/^http(s?):\/\//i, 'ws$1://').replace(/\/$/, '');
  }
  return '';
}

function readRepoConfigDefaults(): {
  vercelBackendUrl: string;
  renderPort: string;
  renderAppId: string;
  envExampleKeys: string[];
} {
  let vercelBackendUrl = '';
  let renderPort = '10000';
  let renderAppId = '1089';
  let envExampleKeys: string[] = [];
  try {
    const vjPath = path.resolve(process.cwd(), 'vercel.json');
    if (fs.existsSync(vjPath)) {
      const vj = JSON.parse(fs.readFileSync(vjPath, 'utf8')) as { rewrites?: { destination?: string }[] };
      const apiDest = vj.rewrites?.find((r) => typeof r.destination === 'string' && r.destination.includes('/api/'))?.destination;
      if (apiDest) {
        vercelBackendUrl = new URL(apiDest).origin;
      }
    }
  } catch {
    // Ignore malformed vercel.json
  }
  try {
    const ryPath = path.resolve(process.cwd(), 'render.yaml');
    if (fs.existsSync(ryPath)) {
      const ry = fs.readFileSync(ryPath, 'utf8');
      const portMatch = ry.match(/key:\s*PORT[\s\S]*?value:\s*["']?(\d+)["']?/);
      if (portMatch?.[1]) renderPort = portMatch[1];
      const appMatch = ry.match(/key:\s*DERIV_APP_ID[\s\S]*?value:\s*["']?([A-Za-z0-9_-]+)["']?/);
      if (appMatch?.[1]) renderAppId = appMatch[1];
    }
  } catch {
    // Ignore malformed render.yaml
  }
  try {
    const envExPath = path.resolve(process.cwd(), '.env.example');
    if (fs.existsSync(envExPath)) {
      envExampleKeys = fs
        .readFileSync(envExPath, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#') && l.includes('='))
        .map((l) => l.split('=')[0].trim());
    }
  } catch {
    // Ignore missing .env.example
  }
  return { vercelBackendUrl, renderPort, renderAppId, envExampleKeys };
}

/**
 * Resolve the Deriv account a request is about: the session's active loginid when
 * the browser sent it (Authorization header or ?sessionId=), otherwise the
 * sticky account (the one most recently signed in on this process), otherwise
 * the shared system scope. Every learning read/write below then runs in that
 * account's memory automatically.
 */
/** Minimal request shape shared by Express handlers and the raw /ws upgrade request. */
interface ScopedRequest {
  headers: Record<string, unknown>;
  query?: Record<string, unknown>;
}

function resolveRequestAccount(req: ScopedRequest): string {
  const q = req.query ?? {};
  const sid = extractBearerSession(req) || (typeof q.sessionId === 'string' ? q.sessionId.trim() : '');
  const bridge = sid ? SESSION_MANAGER.getSession(sid) : undefined;
  const loginid = bridge?.getActiveLoginid();
  if (isValidLoginid(loginid)) return loginid as string;
  return ACCOUNT_MEMORY.getStickyAccount() || SYSTEM_SCOPE;
}

const accountScoped = (req: Request, _res: Response, next: NextFunction) => {
  runWithAccount(resolveRequestAccount(req), () => next());
};

function parseBoolParam(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return undefined;
}

function resolveWindowToggles(
  base: Partial<WindowToggleConfig>,
  input?: Record<string, unknown> | null
): WindowToggleConfig {
  const nested =
    input?.windowToggles && typeof input.windowToggles === 'object'
      ? (input.windowToggles as Record<string, unknown>)
      : {};
  const pick = (k: keyof WindowToggleConfig) =>
    parseBoolParam(input?.[k]) ?? parseBoolParam(nested[k]) ?? base[k];
  return normalizeWindowToggles(
    {
      allowLast3mWindow: pick('allowLast3mWindow'),
      allowFull5mWindow: pick('allowFull5mWindow'),
      allow15mWindow: pick('allow15mWindow'),
      allow30mWindow: pick('allow30mWindow'),
      allow1hWindow: pick('allow1hWindow'),
      allow4hWindow: pick('allow4hWindow'),
    },
    Boolean(base.allowFull5mWindow)
  );
}

function resolveContractToggles(
  base: Partial<ContractToggleConfig>,
  input?: Record<string, unknown> | null
): ContractToggleConfig {
  const nested =
    input?.contractToggles && typeof input.contractToggles === 'object'
      ? (input.contractToggles as Record<string, unknown>)
      : {};
  const pick = (k: keyof ContractToggleConfig) =>
    parseBoolParam(input?.[k]) ?? parseBoolParam(nested[k]) ?? base[k];
  return normalizeContractToggles({
    allowNotouch: pick('allowNotouch'),
    allowOnetouch: pick('allowOnetouch'),
    allowRangeDual: pick('allowRangeDual'),
    allowExpiryDual: pick('allowExpiryDual'),
    allowCallPut: pick('allowCallPut'),
    allowAccu: pick('allowAccu'),
  });
}

/** Restore the account's full memory on every successful sign-in / account switch. */
async function activateAccountMemory(bridge: ReturnType<typeof SESSION_MANAGER.createSession>) {
  const loginid = bridge.getActiveLoginid();
  if (!isValidLoginid(loginid)) return null;
  const summary = await ACCOUNT_MEMORY.activate(loginid, bridge);
  const sid = bridge.sessionId;
  const ctrl = WAR_ROOM_MANAGER.getController(sid, bridge);
  runWithAccount(loginid, () => {
    ctrl.reloadStrictSettings();
    ctrl.restorePersistedRunState();
  });
  return summary;
}

async function startServer() {
  // 1) Initialize fast synchronous local SQLite schema before accepting HTTP traffic
  //    so pre-warming & health checks respond immediately (<1s).
  ACCOUNT_MEMORY.initLocal();
  await LEARNING_ENGINE.init();
  WAR_ROOM_MANAGER.reloadPersistedStrictSettings();
  WAR_ROOM_MANAGER.restorePersistedRunStates();

  // 2) Hydrate cloud Neon PostgreSQL memory + orchestrator recovery in background
  //    so large cloud tables never stall server port readiness.
  const bootstrapCloudAndLearning = async () => {
    try {
      await ACCOUNT_MEMORY.init();
      await ACCOUNT_MEMORY.initPostgres();
      await LEARNING_ENGINE.init();
      WAR_ROOM_MANAGER.reloadPersistedStrictSettings();
      WAR_ROOM_MANAGER.restorePersistedRunStates();
      await LEARNING_ORCHESTRATOR.init();
      WAR_ROOM_MANAGER.restorePersistedRunStates();
    } catch (err) {
      console.error(
        '[Bootstrap] Cloud memory / learning init error:',
        err instanceof Error ? err.stack || err.message : err
      );
    }
  };

  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    const repoDefaults = readRepoConfigDefaults();
    res.json({
      status: 'ok',
      phase: 4,
      runtime: 'express-ws-vite',
      database: DATA_COLLECTOR.getStorageMode(),
      accountMemory: { durable: DATA_COLLECTOR.isPostgresActive(), stickyAccount: ACCOUNT_MEMORY.getStickyAccount(), systemScope: SYSTEM_SCOPE },
      defaultAppId: process.env.DERIV_APP_ID && process.env.DERIV_APP_ID !== '1089' ? process.env.DERIV_APP_ID : '',
      wsOrigin: resolveConfiguredWsOrigin() || (repoDefaults.vercelBackendUrl ? repoDefaults.vercelBackendUrl.replace(/^http(s?):\/\//i, 'ws$1://') : ''),
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/system/env-status', (req: Request, res: Response) => {
    const repo = readRepoConfigDefaults();
    const brain = BRAIN_ROUTER.getDiagnostics();
    const hasVal = (k: string) => {
      const v = (process.env[k] || '').trim();
      return Boolean(v && !v.startsWith('MY_'));
    };
    const items = [
      {
        key: 'DATABASE_URL',
        group: 'database',
        required: true,
        configured: hasVal('DATABASE_URL'),
        postgresActive: DATA_COLLECTOR.isPostgresActive(),
        source: hasVal('DATABASE_URL') ? 'server-env' : 'sqlite-fallback',
        importableFromGithub: false,
        note: DATA_COLLECTOR.isPostgresActive()
          ? 'Connected to Neon PostgreSQL'
          : hasVal('DATABASE_URL')
            ? 'DATABASE_URL set; currently using SQLite cache fallback'
            : 'Add Neon PostgreSQL connection string in Render Environment / AI Studio Secrets',
      },
      {
        key: 'DERIV_APP_ID',
        group: 'deriv',
        required: true,
        configured: hasVal('DERIV_APP_ID'),
        source: hasVal('DERIV_APP_ID') ? 'server-env' : 'github-render-yaml',
        importedDefault: repo.renderAppId,
        importableFromGithub: true,
        note: hasVal('DERIV_APP_ID')
          ? `Active App ID ${process.env.DERIV_APP_ID === '1089' ? '1089 (default)' : '(custom configured)'}`
          : `Default "${repo.renderAppId}" imported from render.yaml; set your registered Deriv App ID for pat_ tokens / OAuth`,
      },
      {
        key: 'APP_URL',
        group: 'hosting',
        required: true,
        configured: hasVal('APP_URL'),
        source: hasVal('APP_URL') ? 'server-env' : 'request-origin',
        importedDefault: resolveAppBaseUrl(req),
        importableFromGithub: false,
        note: hasVal('APP_URL')
          ? 'Configured public URL for Deriv OAuth redirects'
          : `Auto-resolved from host (${resolveAppBaseUrl(req)}); set APP_URL in Render to pin your domain`,
      },
      {
        key: 'VITE_BACKEND_WS_URL',
        group: 'hosting',
        required: false,
        configured: hasVal('VITE_BACKEND_WS_URL') || Boolean(repo.vercelBackendUrl),
        source: hasVal('VITE_BACKEND_WS_URL') ? 'server-env' : repo.vercelBackendUrl ? 'github-vercel-json' : 'same-origin',
        importedDefault: repo.vercelBackendUrl ? repo.vercelBackendUrl.replace(/^https:/, 'wss:') : '',
        importableFromGithub: Boolean(repo.vercelBackendUrl),
        note: repo.vercelBackendUrl
          ? `Imported backend origin ${repo.vercelBackendUrl.replace(/^https:/, 'wss:')} from vercel.json`
          : 'Uses same-origin WebSocket (/ws) automatically',
      },
      {
        key: 'GEMINI_API_KEY',
        group: 'ai',
        required: false,
        configured: hasVal('GEMINI_API_KEY') || hasVal('GEMINI_API_KEYS'),
        source: hasVal('GEMINI_API_KEY') || hasVal('GEMINI_API_KEYS') ? 'server-env' : 'missing',
        importableFromGithub: false,
        note: `BrainRouter slots active: ${brain.geminiSlotCount}`,
      },
      {
        key: 'GROQ_API_KEY',
        group: 'ai',
        required: false,
        configured: hasVal('GROQ_API_KEY'),
        source: hasVal('GROQ_API_KEY') ? 'server-env' : 'missing',
        importableFromGithub: false,
        note: brain.groqConfigured ? 'Groq fallback slot active' : 'Optional fast Llama-3.3-70B fallback',
      },
      {
        key: 'NVIDIA_NIM_API_KEY',
        group: 'ai',
        required: false,
        configured: hasVal('NVIDIA_NIM_API_KEY'),
        source: hasVal('NVIDIA_NIM_API_KEY') ? 'server-env' : 'missing',
        importableFromGithub: false,
        note: brain.nvidiaConfigured ? 'Nvidia NIM fallback slot active' : 'Optional Llama-3.3-70B-Instruct fallback',
      },
      {
        key: 'PORT',
        group: 'hosting',
        required: false,
        configured: true,
        source: hasVal('PORT') ? 'server-env' : 'github-render-yaml',
        importedDefault: String(PORT),
        importableFromGithub: true,
        note: `Listening on port ${PORT} (Render Blueprint default: ${repo.renderPort})`,
      },
      {
        key: 'SESSION_SECRET',
        group: 'security',
        required: false,
        configured: hasVal('SESSION_SECRET'),
        source: hasVal('SESSION_SECRET') ? 'server-env' : 'ephemeral',
        importableFromGithub: false,
        note: hasVal('SESSION_SECRET') ? 'Session secret configured' : 'Optional signing secret (not needed for in-memory WS bridge)',
      },
    ];
    res.json({
      runtime: IS_PROD ? 'production' : 'development',
      storageMode: DATA_COLLECTOR.getStorageMode(),
      postgresActive: DATA_COLLECTOR.isPostgresActive(),
      githubRepo: 'mkb08/Llms',
      renderBackendUrl: repo.vercelBackendUrl || resolveAppBaseUrl(req),
      wsOrigin: resolveConfiguredWsOrigin() || (repo.vercelBackendUrl ? repo.vercelBackendUrl.replace(/^https:/, 'wss:') : ''),
      envExampleCount: repo.envExampleKeys.length,
      brain,
      items,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/auth/deriv/url', (req: Request, res: Response) => {
    try {
      const appId = typeof req.query.app_id === 'string' && req.query.app_id.trim()
        ? req.query.app_id.trim()
        : undefined;
      const scope = typeof req.query.scope === 'string' && req.query.scope.trim()
        ? req.query.scope.trim()
        : 'trade';
      const redirectUri = `${resolveAppBaseUrl(req)}/auth/callback`;
      const issued = SESSION_MANAGER.issueOAuthUrl({ appId, redirectUri, scope });
      res.json(issued);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to generate Deriv OAuth URL.' });
    }
  });

  const handleOAuthCallback = async (req: Request, res: Response) => {
    try {
      const idx = req.originalUrl.indexOf('?');
      const rawQuery = idx >= 0 ? req.originalUrl.slice(idx) : '';
      if (!rawQuery) {
        throw new Error('Missing Deriv OAuth callback query parameters.');
      }

      const parsed = parseDerivFallbackInput(rawQuery);
      const qAppId = typeof req.query.app_id === 'string' ? req.query.app_id.trim() : undefined;
      const fallbackRedirectUri = `${resolveAppBaseUrl(req)}/auth/callback`;

      let bridge;
      let snapshot;

      if (parsed.kind === 'oauth_code') {
        const exchanged = await SESSION_MANAGER.exchangeOAuthCode({
          code: parsed.code,
          state: parsed.state,
          fallbackAppId: qAppId,
          fallbackRedirectUri,
        });
        bridge = SESSION_MANAGER.createSession(exchanged.appId);
        snapshot = await bridge.authorizeBearerToken(exchanged.accessToken, exchanged.appId);
      } else if (parsed.kind === 'legacy_accounts') {
        bridge = SESSION_MANAGER.createSession(qAppId);
        snapshot = await bridge.registerOAuthAccounts(parsed.accounts);
      } else {
        bridge = SESSION_MANAGER.createSession(qAppId);
        snapshot = await bridge.authorizeBearerToken(parsed.token, qAppId);
      }

      const memory = await activateAccountMemory(bridge);
      const oneTimeCode = SESSION_MANAGER.issueOneTimeCode(bridge.sessionId);
      const postPayload = JSON.stringify({
        type: 'DERIV_OAUTH_SUCCESS',
        sessionId: bridge.sessionId,
        snapshot,
        memory,
      });

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(`<!doctype html>
<html lang="en">
  <body style="font-family: system-ui, sans-serif; padding: 24px; background: #0f172a; color: #f8fafc;">
    <p>Deriv authorization verified (${escapeHtml(snapshot.activeLoginid || '')}). Completing handshake...</p>
    <script>
      if (window.opener) {
        window.opener.postMessage(${postPayload}, window.location.origin);
        window.close();
      } else {
        window.location.href = '/?oauth_code=${encodeURIComponent(oneTimeCode)}';
      }
    </script>
  </body>
</html>`);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'OAuth callback error';
      const errPayload = JSON.stringify({
        type: 'DERIV_OAUTH_ERROR',
        error: message,
      });
      res.status(400).setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(`<!doctype html>
<html lang="en">
  <body style="font-family: system-ui, sans-serif; padding: 24px; background: #0f172a; color: #fecaca;">
    <p>Deriv OAuth Error: ${escapeHtml(message)}</p>
    <script>
      if (window.opener) {
        window.opener.postMessage(${errPayload}, window.location.origin);
        setTimeout(() => window.close(), 1200);
      } else {
        window.location.href = '/?oauth_error=' + encodeURIComponent(${JSON.stringify(message)});
      }
    </script>
  </body>
</html>`);
    }
  };

  app.get(['/auth/callback', '/auth/callback/'], (req: Request, res: Response) => {
    void handleOAuthCallback(req, res);
  });

  app.post('/api/auth/deriv/exchange', async (req: Request, res: Response) => {
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (!code) {
      res.status(400).json({ error: 'Missing OAuth exchange code.' });
      return;
    }
    const sessionId = SESSION_MANAGER.consumeOneTimeCode(code);
    if (!sessionId) {
      res.status(401).json({ error: 'OAuth exchange code expired or invalid.' });
      return;
    }
    const bridge = SESSION_MANAGER.getSession(sessionId);
    if (!bridge) {
      res.status(404).json({ error: 'Session not found.' });
      return;
    }
    const memory = await activateAccountMemory(bridge);
    res.json({ sessionId, snapshot: bridge.getSnapshot(), memory });
  });

  app.post('/api/auth/deriv/fallback', async (req: Request, res: Response) => {
    try {
      const rawInput = typeof req.body?.redirectUrlOrToken === 'string' ? req.body.redirectUrlOrToken : '';
      const rawAppId = typeof req.body?.appId === 'string' ? req.body.appId.trim() : '';
      if (rawAppId && !isValidDerivAppId(rawAppId)) {
        res.status(400).json({ error: 'Invalid Deriv App ID format.' });
        return;
      }
      const appId = rawAppId || undefined;
      const existingSessionId = extractBearerSession(req);
      const parsed = parseDerivFallbackInput(rawInput);
      const bridge = SESSION_MANAGER.getOrCreateSession(existingSessionId, appId);

      let snapshot;
      if (parsed.kind === 'bearer') {
        snapshot = await bridge.authorizeBearerToken(parsed.token, appId);
      } else if (parsed.kind === 'oauth_code') {
        const exchanged = await SESSION_MANAGER.exchangeOAuthCode({
          code: parsed.code,
          state: parsed.state,
          fallbackAppId: appId,
          fallbackRedirectUri: `${resolveAppBaseUrl(req)}/auth/callback`,
        });
        snapshot = await bridge.authorizeBearerToken(exchanged.accessToken, exchanged.appId);
      } else {
        if (appId) await bridge.connect(appId);
        snapshot = await bridge.registerOAuthAccounts(parsed.accounts);
      }
      const memory = await activateAccountMemory(bridge);
      res.json({ sessionId: bridge.sessionId, snapshot, memory });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Fallback authentication failed.' });
    }
  });

  const requireSession = (req: Request, res: Response, next: NextFunction) => {
    const sid = extractBearerSession(req);
    if (!sid) {
      res.status(401).json({ error: 'Missing session authorization token.' });
      return;
    }
    const bridge = SESSION_MANAGER.getSession(sid);
    if (!bridge) {
      res.status(401).json({ error: 'Session expired or not connected.' });
      return;
    }
    (req as Request & { bridge: typeof bridge }).bridge = bridge;
    next();
  };

  app.get('/api/deriv/snapshot', requireSession, async (req: Request, res: Response) => {
    const bridge = (req as Request & { bridge: ReturnType<typeof SESSION_MANAGER.createSession> }).bridge;
    await bridge.syncPortfolioAndHistory(false).catch(() => undefined);
    res.json(bridge.getSnapshot());
  });

  app.post('/api/deriv/switch-account', requireSession, async (req: Request, res: Response) => {
    try {
      const bridge = (req as Request & { bridge: ReturnType<typeof SESSION_MANAGER.createSession> }).bridge;
      const loginid = typeof req.body?.loginid === 'string' ? req.body.loginid.trim() : '';
      if (!loginid) {
        res.status(400).json({ error: 'Missing target loginid.' });
        return;
      }
      const snapshot = await bridge.switchAccount(loginid);
      const memory = await activateAccountMemory(bridge);
      res.json({ snapshot, memory });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Account switch failed.' });
    }
  });

  app.get('/api/deriv/notouch-universe', requireSession, async (req: Request, res: Response) => {
    try {
      const bridge = (req as Request & { bridge: ReturnType<typeof SESSION_MANAGER.createSession> }).bridge;
      const specs = await bridge.scanNotouchUniverse(100);
      res.json({ contracts: specs });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to scan NOTOUCH universe.' });
    }
  });

  app.post('/api/deriv/proposals', requireSession, async (req: Request, res: Response) => {
    try {
      const bridge = (req as Request & { bridge: ReturnType<typeof SESSION_MANAGER.createSession> }).bridge;
      const symbol = typeof req.body?.symbol === 'string' ? req.body.symbol.trim() : '';
      const stake = Number(req.body?.stake ?? 10);
      const barriers = Array.isArray(req.body?.barriers)
        ? (req.body.barriers as unknown[]).map((b) => String(b).trim()).filter(Boolean).slice(0, 8)
        : [];
      const durations = Array.isArray(req.body?.durations)
        ? (req.body.durations as { duration: number; durationUnit: string }[]).slice(0, 6)
        : [{ duration: 2, durationUnit: 'm' }];
      const contractType = req.body?.contractType ? normalizeContractType(req.body.contractType) : undefined;
      const pairs = Array.isArray(req.body?.pairs)
        ? (req.body.pairs as {
            contractType?: ContractTypeId;
            barrier: string;
            barrier2?: string;
            growthRate?: number;
            duration: number;
            durationUnit: string;
          }[])
            .filter((p) => p && (typeof p.barrier === 'string' || p.contractType === 'ACCU' || contractType === 'ACCU') && Number(p.duration) > 0)
            .slice(0, 12)
        : undefined;

      if (!symbol || !/^[A-Za-z0-9_.-]{2,32}$/.test(symbol)) {
        res.status(400).json({ error: 'Invalid Deriv symbol.' });
        return;
      }
      if (Number.isNaN(stake) || stake < 0.35 || stake > 50000) {
        res.status(400).json({ error: 'Stake must be between 0.35 and 50000.' });
        return;
      }
      if (barriers.length === 0 && (!pairs || pairs.length === 0) && contractType !== 'ACCU') {
        res.status(400).json({ error: 'Provide at least one barrier offset.' });
        return;
      }

      const quotes = await bridge.priceProposalMatrix({ symbol, stake, contractType, barriers, durations, pairs });
      res.json({ quotes });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Proposal matrix failed.' });
    }
  });

  app.post('/api/deriv/buy', requireSession, async (req: Request, res: Response) => {
    try {
      const bridge = (req as Request & { bridge: ReturnType<typeof SESSION_MANAGER.createSession> }).bridge;
      const proposalId = typeof req.body?.proposalId === 'string' ? req.body.proposalId.trim() : '';
      const maxPrice = Number(req.body?.maxPrice ?? 0);
      if (!proposalId || Number.isNaN(maxPrice) || maxPrice <= 0) {
        res.status(400).json({ error: 'Invalid proposalId or maxPrice.' });
        return;
      }
      const bought = await bridge.buyContract(proposalId, maxPrice);
      res.json({ buy: bought, snapshot: bridge.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Buy failed.' });
    }
  });

  app.post('/api/deriv/sell', requireSession, async (req: Request, res: Response) => {
    try {
      const bridge = (req as Request & { bridge: ReturnType<typeof SESSION_MANAGER.createSession> }).bridge;
      const contractId = Number(req.body?.contractId ?? 0);
      const minPrice = Number(req.body?.minPrice ?? 0);
      if (Number.isNaN(contractId) || contractId <= 0) {
        res.status(400).json({ error: 'Invalid contractId.' });
        return;
      }
      const sold = await bridge.sellContractEarly(contractId, Number.isNaN(minPrice) ? 0 : minPrice);
      res.json({ sell: sold, snapshot: bridge.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Early sell failed.' });
    }
  });

  app.post('/api/deriv/ticks/subscribe', requireSession, async (req: Request, res: Response) => {
    try {
      const bridge = (req as Request & { bridge: ReturnType<typeof SESSION_MANAGER.createSession> }).bridge;
      const symbol = typeof req.body?.symbol === 'string' ? req.body.symbol.trim() : '';
      if (!symbol || !/^[A-Za-z0-9_.-]{2,32}$/.test(symbol)) {
        res.status(400).json({ error: 'Invalid symbol.' });
        return;
      }

      ensureBridgeTickIngestion(bridge);

      await bridge.subscribeTicks(symbol);
      res.json({ subscribed: symbol });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Tick subscription failed.' });
    }
  });

  app.use('/api', accountScoped);

  app.get('/api/learning/memory', (req: Request, res: Response) => {
    const requested = typeof req.query.account === 'string' ? req.query.account.trim() : '';
    res.json(ACCOUNT_MEMORY.getSummary(isValidLoginid(requested) ? requested : null));
  });

  app.post('/api/learning/memory/backfill', async (req: Request, res: Response) => {
    const sid = extractBearerSession(req);
    const bridge = sid ? SESSION_MANAGER.getSession(sid) : undefined;
    const loginid = bridge?.getActiveLoginid();
    if (!bridge || !isValidLoginid(loginid)) {
      res.status(401).json({ error: 'Connect a Deriv account first.' });
      return;
    }
    const result = await ACCOUNT_MEMORY.backfillDerivHistory(bridge, loginid, { force: true });
    res.json({ ...result, memory: ACCOUNT_MEMORY.getSummary(loginid) });
  });

  app.get('/api/matrix/chronometer', (req: Request, res: Response) => {
    const symbol = typeof req.query.symbol === 'string' ? req.query.symbol.trim() : 'R_100';
    const sid = extractBearerSession(req);
    const bridge = sid ? SESSION_MANAGER.getSession(sid) : undefined;
    const ctrlSnap = WAR_ROOM_MANAGER.getController(sid, bridge).getSnapshot();
    const windowToggles = resolveWindowToggles(ctrlSnap.settings, req.query as Record<string, unknown>);
    const chrono = getChronometerState(undefined, windowToggles);
    const recon = RECON_TRACKER.summarizeWithCarryover(symbol, chrono.windowId, windowToggles.allowFull5mWindow);
    res.json({ chrono, recon, allowFull5mWindow: windowToggles.allowFull5mWindow, windowToggles });
  });

  app.post('/api/matrix/evaluate', (req: Request, res: Response) => {
    try {
      const symbol = typeof req.body?.symbol === 'string' ? req.body.symbol.trim() : 'R_100';
      const sid = extractBearerSession(req);
      const bridge = sid ? SESSION_MANAGER.getSession(sid) : undefined;
      const ctrlSnap = WAR_ROOM_MANAGER.getController(sid, bridge).getSnapshot();
      const windowToggles = resolveWindowToggles(ctrlSnap.settings, req.body as Record<string, unknown>);
      const contractToggles = resolveContractToggles(ctrlSnap.settings, req.body as Record<string, unknown>);
      const quotes = Array.isArray(req.body?.quotes)
        ? (req.body.quotes as {
            contractType?: ContractTypeId | string;
            barrier: string;
            barrier2?: string;
            growthRate?: number;
            duration: number;
            durationUnit: string;
            spot: number;
            askPrice: number;
            payout: number;
          }[])
        : [];
      const chrono = getChronometerState(undefined, windowToggles);
      const recon = RECON_TRACKER.summarizeWithCarryover(symbol, chrono.windowId, windowToggles.allowFull5mWindow);

      const cells: MatrixCellEvaluation[] = quotes
        .filter((q) => q && q.askPrice > 0 && q.payout > 0)
        .map((q) => {
          const ct = normalizeContractType(q.contractType ?? 'NOTOUCH');
          const direction = ct === 'PUTE' || String(q.barrier).startsWith('-') ? 'LOWER' : 'UPPER';
          const durSec = durationToSeconds(Number(q.duration), String(q.durationUnit));
          const horizonRecon =
            durSec > 300
              ? RECON_TRACKER.summarizeForHorizon(symbol, chrono.windowId, durSec, windowToggles.allowFull5mWindow)
              : recon;
          const rawBucket = LEARNING_ENGINE.buildBucketKey(symbol, chrono.elapsedSec, direction, horizonRecon.volRatio, durSec);
          const bucket = ct === 'NOTOUCH' ? rawBucket : `${ct}:${rawBucket}`;
          const posterior = LEARNING_ENGINE.getPosterior(bucket);
          const cell = evaluateMatrixCell({
            chrono,
            recon: horizonRecon,
            symbol,
            contractType: ct,
            barrier: String(q.barrier),
            barrier2: q.barrier2 !== undefined ? String(q.barrier2) : undefined,
            growthRate: q.growthRate !== undefined ? Number(q.growthRate) : undefined,
            durationVal: Number(q.duration),
            durationUnit: String(q.durationUnit),
            spot: Number(q.spot || horizonRecon.currentPrice || 100),
            askPrice: Number(q.askPrice),
            payout: Number(q.payout),
            posteriorProb: posterior.mean,
          });
          DATA_COLLECTOR.recordMatrixSnapshot({
            windowId: cell.windowId,
            symbol: cell.symbol,
            elapsedSec: cell.elapsedSec,
            durationStr: `${cell.durationVal}${cell.durationUnit}`,
            durationSec: cell.durationSecEquiv,
            barrier: cell.barrier,
            direction: cell.direction,
            spot: cell.spot,
            askPrice: cell.askPrice,
            payout: cell.payout,
            yieldPct: cell.yieldPct,
            fptProb: cell.fptSurvivalProb,
            posteriorProb: cell.posteriorSurvivalProb,
            evPct: cell.expectedValuePerDollar,
            context: {
              elapsedSec: cell.elapsedSec,
              volRatio: horizonRecon.volRatio,
              hurst: horizonRecon.hurstExponent,
              fptProb: cell.fptSurvivalProb,
              yieldNorm: cell.yieldPct / 100,
              contractType: ct,
              barrier2: cell.barrier2,
              growthRate: cell.growthRate,
            },
          });
          return cell;
        })
        .sort((a, b) => b.score - a.score);

      res.json({ chrono, recon, cells, windowToggles, contractToggles });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Matrix evaluation error.' });
    }
  });

  app.get('/api/learning/markets', (_req, res) => {
    res.json({ ...getMarketPolicy(), ...getMarketRankings() });
  });

  app.post('/api/learning/markets', (req, res) => {
    try {
      res.json(saveMarketPolicy({ learnAllMarkets: req.body?.learnAllMarkets }));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid learning scope.' });
    }
  });

  app.get('/api/learning/state', (_req: Request, res: Response) => {
    const base = LEARNING_ENGINE.getStateSummary();
    res.json({
      ...base,
      learningAgent: LEARNING_AGENT.getDiagnostics().config,
      ledger: TRADE_LEDGER.getStats(),
      lab: { arms: MATRIX_LAB.getSummary().arms, shadowOpen: MATRIX_LAB.getSummary().shadowOpen },
      lessons: LESSON_STORE.getCounts(),
    });
  });

  app.post('/api/learning/replay', async (req: Request, res: Response) => {
    const chrono = getChronometerState();
    const windowId = Number(req.body?.windowId || chrono.windowId);
    const symbol = typeof req.body?.symbol === 'string' ? req.body.symbol.trim() : 'R_100';
    const replay = await LEARNING_ENGINE.runCounterfactualReplayAsync(windowId, symbol);
    res.json({ replay, state: LEARNING_ENGINE.getStateSummary() });
  });

  app.post('/api/agents/evaluate', (req: Request, res: Response) => {
    try {
      const cell = req.body?.cell as MatrixCellEvaluation | undefined;
      const stake = Number(req.body?.stake ?? 10);
      if (!cell || typeof cell.symbol !== 'string') {
        res.status(400).json({ error: 'Missing MatrixCellEvaluation payload.' });
        return;
      }
      const sid = extractBearerSession(req);
      const bridge = sid ? SESSION_MANAGER.getSession(sid) : undefined;
      const snap = bridge?.getSnapshot();
      const ctrlSnap = WAR_ROOM_MANAGER.getController(sid, bridge).getSnapshot();
      const windowToggles = resolveWindowToggles(ctrlSnap.settings, req.body as Record<string, unknown>);
      const contractToggles = resolveContractToggles(ctrlSnap.settings, req.body as Record<string, unknown>);

      const chrono = getChronometerState(undefined, windowToggles);
      const durSec =
        cell.durationSecEquiv || durationToSeconds(Number(cell.durationVal || 2), String(cell.durationUnit || 'm'));
      const recon = RECON_TRACKER.summarizeForHorizon(
        cell.symbol,
        chrono.windowId,
        durSec,
        windowToggles.allowFull5mWindow
      );
      const evaluation = evaluateAll20Agents({
        chrono,
        recon,
        cell,
        wsPingMs: snap?.latencyMs ?? 42.0,
        oauthValid: Boolean(snap?.connected && snap?.activeLoginid),
        accountBalance: snap?.activeAccount?.balance ?? 0,
        stake,
        windowToggles,
        contractToggles,
      });

      res.json({
        chrono,
        recon,
        allowFull5mWindow: windowToggles.allowFull5mWindow,
        windowToggles,
        contractToggles,
        ...evaluation,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '20-Agent evaluation error.' });
    }
  });

  app.get('/api/war-room/state', (req: Request, res: Response) => {
    const sid = extractBearerSession(req);
    const bridge = sid ? SESSION_MANAGER.getSession(sid) : undefined;
    if (sid && !bridge) {
      res.json({
        ...WAR_ROOM_MANAGER.getController(null, undefined).getSnapshot(),
        sessionExpired: true,
      });
      return;
    }
    const ctrl = WAR_ROOM_MANAGER.getController(sid, bridge);
    res.json(ctrl.getSnapshot());
  });

  app.post('/api/war-room/config', (req: Request, res: Response) => {
    const sid = extractBearerSession(req);
    const bridge = sid ? SESSION_MANAGER.getSession(sid) : undefined;
    if (sid && !bridge) {
      res.status(401).json({ error: 'Deriv session expired on server. Please reconnect your account in Deriv Bridge.' });
      return;
    }
    const ctrl = WAR_ROOM_MANAGER.getController(sid, bridge);
    try {
      if (req.body?.autoTradeMarkets !== undefined) {
        saveMarketPolicy({ autoTradeMarkets: req.body.autoTradeMarkets });
        ctrl.reloadMarketPolicy();
      }
      const next = ctrl.updateSettings(req.body ?? {});
      res.json(next);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid War Room settings.' });
    }
  });

  app.post('/api/war-room/pulse', async (req: Request, res: Response) => {
    try {
      const sid = extractBearerSession(req);
      const bridge = sid ? SESSION_MANAGER.getSession(sid) : undefined;
      if (sid && !bridge) {
        res.status(401).json({ error: 'Deriv session expired on server. Please reconnect your account in Deriv Bridge.' });
        return;
      }
      const ctrl = WAR_ROOM_MANAGER.getController(sid, bridge);
      const snap = await ctrl.runSingleCycle(true);
      res.json(snap);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'War Room cycle failed.' });
    }
  });

  app.get('/api/war-room/logs', (req: Request, res: Response) => {
    const sid = extractBearerSession(req);
    const bridge = sid ? SESSION_MANAGER.getSession(sid) : undefined;
    const ctrl = WAR_ROOM_MANAGER.getController(sid, bridge);
    const limit = Math.max(1, Math.min(250, Number(req.query.limit ?? 150) || 150));
    const snap = ctrl.getSnapshot();
    res.json({
      mode: snap.settings.mode,
      running: snap.running,
      sessionExpired: Boolean(sid && !bridge),
      logs: ctrl.getSystemLogs(limit),
      serverTs: Date.now(),
    });
  });

  app.post('/api/war-room/logs/clear', (req: Request, res: Response) => {
    const sid = extractBearerSession(req);
    const bridge = sid ? SESSION_MANAGER.getSession(sid) : undefined;
    const ctrl = WAR_ROOM_MANAGER.getController(sid, bridge);
    ctrl.clearSystemLogs();
    res.json({ cleared: true });
  });

  app.get('/api/brain/diagnostics', (_req: Request, res: Response) => {
    res.json(BRAIN_ROUTER.getDiagnostics());
  });

  app.post('/api/brain/test', async (req: Request, res: Response) => {
    try {
      const payload = req.body as Last3MinEvaluationInput;
      const tier = req.body?.tier === 'fast' || req.body?.tier === 'deep' ? req.body.tier : 'tactical';
      if (!payload || typeof payload.symbol !== 'string') {
        res.status(400).json({ error: 'Invalid Last-3-Minutes evaluation payload.' });
        return;
      }
      const outcome = await BRAIN_ROUTER.evaluateLast3MinCandidate(payload, tier);
      res.json(outcome);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'BrainRouter evaluation error.' });
    }
  });

  app.get('/api/learning/agent', (_req: Request, res: Response) => {
    res.json(LEARNING_AGENT.getDiagnostics());
  });

  app.post('/api/learning/agent', (req: Request, res: Response) => {
    const enabled = req.body?.enabled;
    if (typeof enabled !== 'boolean') {
      res.status(400).json({ error: 'Body must include { enabled: boolean }.' });
      return;
    }
    const config = LEARNING_AGENT.setEnabled(enabled);
    const diagnostics = LEARNING_AGENT.getDiagnostics();
    WAR_ROOM_MANAGER.notifyAccountState(diagnostics.account);
    res.json({ config, diagnostics });
  });

  app.get('/api/learning/ledger', (req: Request, res: Response) => {
    const limit = Math.max(1, Math.min(200, Number(req.query.limit ?? 50) || 50));
    const mode = req.query.mode === 'live' || req.query.mode === 'shadow' ? req.query.mode : undefined;
    const rows = TRADE_LEDGER.getRecent(limit, mode).map((row) => {
      let context: unknown = null;
      try {
        context = row.context_json ? JSON.parse(String(row.context_json)) : null;
      } catch {
        context = null;
      }
      const { context_json: _omit, ...rest } = row;
      return { ...rest, context };
    });
    res.json({ stats: TRADE_LEDGER.getStats(), trades: rows });
  });

  app.get('/api/learning/lab', (req: Request, res: Response) => {
    const symbol = typeof req.query.symbol === 'string' ? req.query.symbol.trim() : '';
    res.json({
      summary: MATRIX_LAB.getSummary(),
      arms: symbol ? MATRIX_LAB.getArmStats(symbol, 25) : [],
    });
  });

  app.get('/api/learning/patterns', (_req: Request, res: Response) => {
    res.json(PATTERN_LAB.getSummary());
  });

  app.get('/api/learning/strategies', (_req: Request, res: Response) => {
    res.json(STRATEGY_DISCOVERY.getSummary());
  });

  app.get('/api/learning/rl', (_req: Request, res: Response) => {
    res.json(RL_POLICY.getSummary());
  });

  app.get('/api/learning/lessons', (req: Request, res: Response) => {
    const limit = Math.max(1, Math.min(100, Number(req.query.limit ?? 25) || 25));
    res.json({ lessons: LESSON_STORE.getRecent(limit), counts: LESSON_STORE.getCounts() });
  });

  app.get('/api/learning/research', (_req: Request, res: Response) => {
    res.json({ sources: LESSON_STORE.getResearch(20), allowlist: LESSON_STORE.getAllowlist() });
  });

  app.post('/api/learning/research', async (req: Request, res: Response) => {
    const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!url) {
      res.status(400).json({ error: 'Body must include { url }.' });
      return;
    }
    try {
      const source = await LESSON_STORE.ingestUrl(url);
      res.json({ source, allowlist: LESSON_STORE.getAllowlist() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Research ingestion failed.' });
    }
  });

  app.post('/api/learning/research/status', (req: Request, res: Response) => {
    const id = typeof req.body?.id === 'string' ? req.body.id.trim() : '';
    const status = req.body?.status;
    if (!id || (status !== 'validated' && status !== 'rejected' && status !== 'unverified')) {
      res.status(400).json({ error: 'Body must include { id, status: validated|rejected|unverified }.' });
      return;
    }
    LESSON_STORE.setResearchStatus(id, status);
    res.json({ sources: LESSON_STORE.getResearch(20) });
  });

  app.get('/api/learning/worker', (_req: Request, res: Response) => {
    res.json(LEARNING_ORCHESTRATOR.getStats());
  });

  app.get('/api/learning/stack', (_req: Request, res: Response) => {
    res.json(LEARNING_ORCHESTRATOR.getDiagnostics());
  });

  if (IS_PROD) {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    if (!process.env.DISABLE_HMR) {
      process.env.DISABLE_HMR = 'true';
    }
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
        watch: null,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

  const heartbeatInterval = setInterval(() => {
    for (const client of wss.clients) {
      const ws = client as WebSocket & { isAlive?: boolean };
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 25000);
  heartbeatInterval.unref();

  wss.on('close', () => {
    clearInterval(heartbeatInterval);
  });

  wss.on('connection', (clientWs: WebSocket, req) => {
    let warRoomControllerScoped: ReturnType<typeof WAR_ROOM_MANAGER.getController> | null = null;
    const wsWithAlive = clientWs as WebSocket & { isAlive?: boolean };
    wsWithAlive.isAlive = true;
    clientWs.on('pong', () => {
      wsWithAlive.isAlive = true;
    });

    const reqUrl = new URL(req.url || '/ws', 'http://localhost');
    const sessionId = reqUrl.searchParams.get('sessionId') || '';
    const bridge = SESSION_MANAGER.getSession(sessionId);

    if (!bridge) {
      clientWs.send(JSON.stringify({ type: 'error', data: { message: 'Invalid or expired sessionId' } }));
      clientWs.close();
      return;
    }

    // Everything this socket triggers runs in the connected Deriv account's scope.
    const loginid = bridge.getActiveLoginid();
    runWithAccount(isValidLoginid(loginid) ? loginid : resolveRequestAccount({ headers: req.headers, query: Object.fromEntries(reqUrl.searchParams) }), () => {
      warRoomControllerScoped = WAR_ROOM_MANAGER.getController(sessionId, bridge);
    });
    const warRoomCtrl = warRoomControllerScoped!;
    clientWs.send(JSON.stringify({ type: 'snapshot', data: bridge.getSnapshot() }));
    clientWs.send(JSON.stringify({ type: 'war_room_state', data: warRoomCtrl.getSnapshot() }));

    const unsubscribe = bridge.subscribeListener((event) => {
      if (clientWs.readyState !== WebSocket.OPEN) return;
      if (event.type === 'tick' && event.data && typeof event.data === 'object') {
        const t = event.data as Record<string, unknown>;
        const sym = String(t.symbol || t.underlying_symbol || '');
        const quote = Number(t.quote ?? 0);
        const epoch = Number(t.epoch ?? Date.now() / 1000);
        if (sym && quote > 0) {
          clientWs.send(JSON.stringify({ type: 'tick', data: { symbol: sym, quote, epoch } }));
        }
        return;
      }
      clientWs.send(JSON.stringify(event));
    });

    const unsubWarRoom = warRoomCtrl.subscribe((state) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify({ type: 'war_room_state', data: state }));
      }
    });

    clientWs.on('close', () => {
      unsubscribe();
      unsubWarRoom();
    });
  });

  server.on('error', (err) => {
    console.error('[HTTP Server] Listen error:', err instanceof Error ? err.stack || err.message : err);
  });

  server.listen(PORT, HOST, () => {
    console.log(`NOTOUCH Syndicate Full System (Phases 1-4) listening on port ${PORT}`);
  });

  void bootstrapCloudAndLearning();
}

void startServer().catch((err) => {
  console.error('[Startup Fatal]', err instanceof Error ? err.stack || err.message : err);
  process.exit(1);
});
