import crypto from 'node:crypto';
import WebSocket from 'ws';
import { runWithAccount } from './accountScope.ts';
import { normalizeContractType, type ContractTypeId } from './contractTypes.ts';

/** One settled contract from an account's Deriv profit table (history backfill). */
export interface DerivProfitRow {
  contract_id: string | number;
  buy_price?: number | string;
  sell_price?: number | string;
  profit?: number | string;
  payout?: number | string | null;
  symbol?: string | null;
  barrier?: number | string | null;
  longcode?: string | null;
  shortcode?: string | null;
  purchaseTime?: number | null;
  sellTime?: number | null;
  durationSec?: number | null;
}

export interface DerivAccountInternal {
  loginid: string;
  token: string;
  currency: string;
  isVirtual: boolean;
  accountType: 'real' | 'demo' | 'pending';
  balance: number;
  landingCompany: string;
}

export interface DerivAccountPublic {
  loginid: string;
  currency: string;
  isVirtual: boolean;
  accountType: 'real' | 'demo' | 'pending';
  balance: number;
  landingCompany: string;
  isActive: boolean;
  hasToken: boolean;
}

export interface NotouchContractSpec {
  symbol: string;
  displayName: string;
  market: string;
  submarket: string;
  contractType: 'NOTOUCH';
  barrierCategory: string;
  barriers: number;
  highBarrier?: string;
  lowBarrier?: string;
  barrier?: string;
  minContractDuration: string;
  maxContractDuration: string;
  expiryType: string;
}

export interface ProposalQuote {
  proposalId: string;
  symbol: string;
  contractType?: ContractTypeId;
  barrier: string;
  barrier2?: string;
  growthRate?: number;
  duration: number;
  durationUnit: string;
  askPrice: number;
  payout: number;
  netProfit: number;
  yieldPct: number;
  breakEvenWinProb: number;
  spot: number;
  longcode: string;
  error?: string;
  quotedAt?: number;
}

export interface DerivSessionSnapshot {
  connected: boolean;
  appId: string;
  latencyMs: number;
  activeLoginid: string | null;
  activeAccount: DerivAccountPublic | null;
  accounts: DerivAccountPublic[];
  openContracts: Record<string, unknown>[];
  closedContracts: Record<string, unknown>[];
  transactions: Record<string, unknown>[];
  email?: string;
  fullname?: string;
  serverTs?: number;
}

export type ParsedDerivFallback =
  | { kind: 'bearer'; token: string }
  | { kind: 'oauth_code'; code: string; state?: string }
  | { kind: 'legacy_accounts'; accounts: DerivAccountInternal[] };

const DERIV_API_REST_BASE = (process.env.DERIV_API_REST_URL || 'https://api.derivws.com').replace(/\/$/, '');
const DERIV_OAUTH_AUTH_BASE = (process.env.DERIV_OAUTH_URL || 'https://auth.deriv.com/oauth2/auth').trim();
const DERIV_OAUTH_TOKEN_URL = (process.env.DERIV_OAUTH_TOKEN_URL || 'https://auth.deriv.com/oauth2/token').trim();
const DERIV_WS_HEADERS = {
  Origin: 'https://developers.deriv.com',
  'User-Agent': 'Mozilla/5.0 (compatible; NOTOUCH-Syndicate/1.0)',
};

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export function isValidDerivAppId(appId: string): boolean {
  return /^[A-Za-z0-9_-]{2,64}$/.test(appId.trim());
}

export function parseDerivFallbackInput(rawInput: string): ParsedDerivFallback {
  const cleaned = rawInput.trim();
  if (!cleaned) {
    throw new Error('OAuth redirect URL or Personal Access Token cannot be empty.');
  }

  // Check if pasted string is a URL or query string
  if (cleaned.includes('?') || cleaned.includes('code=') || cleaned.includes('acct1=') || cleaned.includes('token1=')) {
    const queryStr = cleaned.includes('?')
      ? cleaned.slice(cleaned.indexOf('?') + 1).split('#')[0]
      : cleaned.replace(/^\?/, '').split('#')[0];
    const params = new URLSearchParams(queryStr);

    const oauthErr = params.get('error_description') || params.get('error');
    if (oauthErr) {
      throw new Error(`Deriv OAuth returned an error: ${oauthErr}`);
    }

    const code = (params.get('code') || '').trim();
    if (code) {
      const state = (params.get('state') || '').trim() || undefined;
      return { kind: 'oauth_code', code, state };
    }

    const accounts: DerivAccountInternal[] = [];
    let idx = 1;
    while (params.has(`token${idx}`) || params.has(`acct${idx}`)) {
      const loginid = (params.get(`acct${idx}`) || '').trim();
      const token = (params.get(`token${idx}`) || '').trim();
      const currency = (params.get(`cur${idx}`) || 'USD').trim().toUpperCase();
      if (loginid && token) {
        const isVirtual = loginid.toUpperCase().startsWith('VRT');
        accounts.push({
          loginid,
          token,
          currency,
          isVirtual,
          accountType: isVirtual ? 'demo' : 'real',
          balance: 0,
          landingCompany: '',
        });
      }
      idx += 1;
    }
    if (accounts.length > 0) {
      return { kind: 'legacy_accounts', accounts };
    }
    throw new Error('No authorization code or acctN/tokenN pairs found in pasted URL.');
  }

  // Direct Personal Access Token (pat_...) or OAuth Bearer token / JWT
  const strippedBearer = cleaned.replace(/^Bearer\s+/i, '').trim();
  const normalizedToken = /^pat_/i.test(strippedBearer)
    ? strippedBearer.replace(/\s+/g, '')
    : strippedBearer;
  if (!/^[A-Za-z0-9._-]{10,4096}$/.test(normalizedToken)) {
    throw new Error('Unrecognized Deriv token or redirect URL format.');
  }
  return { kind: 'bearer', token: normalizedToken };
}

async function extractDerivRestError(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      const first = parsed.errors[0] as Record<string, unknown>;
      return String(first.message || first.code || `HTTP ${res.status}`);
    }
    if (typeof parsed.error_description === 'string') return parsed.error_description;
    if (typeof parsed.message === 'string') return parsed.message;
    if (typeof parsed.error === 'string') return parsed.error;
  } catch {
    // Plain text response
  }
  return text.trim() || `Deriv HTTP ${res.status}`;
}

type PendingResolver = {
  resolve: (val: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
};

export type SessionEventListener = (event: { type: string; data: unknown }) => void;

export class DerivSessionBridge {
  public readonly sessionId: string;
  private appId: string;
  private ws: WebSocket | null = null;
  private wsUrlOverride: string | null = null;
  private bearerToken: string | null = null;
  private reqCounter = 0;
  private pending = new Map<number, PendingResolver>();
  private pingInterval: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private closing = false;
  private connected = false;
  private latencyMs = 0;
  private accounts = new Map<string, DerivAccountInternal>();
  private activeLoginid: string | null = null;
  private openContracts = new Map<number, Record<string, unknown>>();
  private closedContracts = new Map<number, Record<string, unknown>>();
  private transactions: Record<string, unknown>[] = [];
  private email?: string;
  private fullname?: string;
  private listeners = new Set<SessionEventListener>();
  private activeTickSubId: string | null = null;
  private tickSubscriptions = new Map<string, string>();
  private cachedNotouchSymbols: { symbols: string[]; fetchedAt: number } | null = null;
  private connectInFlight: Promise<void> | null = null;
  private lastPortfolioSyncAt = 0;
  private consecutivePingFailures = 0;
  private autoReconnect = false;
  private proposalTimestamps: number[] = [];
  private proposalCooldownUntil = 0;
  private consecutiveRateLimits = 0;
  private proposalCache = new Map<string, ProposalQuote>();

  private appIdExplicit = false;

  constructor(sessionId: string, appId?: string) {
    this.sessionId = sessionId;
    const envAppId = (process.env.DERIV_APP_ID || '').trim();
    const cleanPassed = (appId || '').trim();
    const explicit = cleanPassed || (envAppId && envAppId !== '1089' ? envAppId : '');
    this.appIdExplicit = Boolean(explicit);
    this.appId = (explicit || envAppId || '1089').trim();
  }

  public getAppId(): string {
    return this.appId;
  }

  public setAppId(appId?: string): void {
    if (appId && appId.trim() && isValidDerivAppId(appId)) {
      this.appId = appId.trim();
      this.appIdExplicit = this.appId !== '1089';
    }
  }

  public setAutoReconnect(enabled: boolean): void {
    this.autoReconnect = Boolean(enabled);
  }

  public getProposalRateLimitStatus(): {
    limited: boolean;
    remainingSec: number;
    callsLastMin: number;
    budgetPerMin: number;
  } {
    const now = Date.now();
    this.proposalTimestamps = this.proposalTimestamps.filter((ts) => now - ts < 60_000);
    const remMs = Math.max(0, this.proposalCooldownUntil - now);
    return {
      limited: remMs > 0 || this.proposalTimestamps.length >= 20,
      remainingSec: Math.ceil(remMs / 1000),
      callsLastMin: this.proposalTimestamps.length,
      budgetPerMin: 20,
    };
  }

  public subscribeListener(listener: SessionEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Every downstream consumer (war room, tick ingestion → learning labs) runs in
   * the scope of the account this bridge is authorised for, so whatever they
   * learn lands in that account's memory.
   */
  private emit(type: string, data: unknown): void {
    const account = this.activeLoginid;
    for (const listener of this.listeners) {
      try {
        runWithAccount(account, () => listener({ type, data }));
      } catch {
        // Ignore broken downstream listener
      }
    }
  }

  /** The Deriv loginid (demo or real) this session is currently authorised for. */
  public getActiveLoginid(): string | null {
    return this.activeLoginid;
  }

  public getAccount(loginid: string): DerivAccountInternal | undefined {
    return this.accounts.get(loginid);
  }

  public getSnapshot(): DerivSessionSnapshot {
    const accountsList = Array.from(this.accounts.values()).map((acc) => ({
      loginid: acc.loginid,
      currency: acc.currency,
      isVirtual: acc.isVirtual,
      accountType: acc.accountType,
      balance: acc.balance,
      landingCompany: acc.landingCompany,
      isActive: acc.loginid === this.activeLoginid,
      hasToken: Boolean(this.bearerToken || acc.token),
    }));
    const activeAccount = accountsList.find((a) => a.isActive) || null;
    const closedList = Array.from(this.closedContracts.values()).sort(
      (a, b) => Number(b.sell_time ?? b.purchase_time ?? 0) - Number(a.sell_time ?? a.purchase_time ?? 0)
    );
    return {
      connected: this.connected,
      appId: this.appId,
      latencyMs: this.latencyMs,
      activeLoginid: this.activeLoginid,
      activeAccount,
      accounts: accountsList,
      openContracts: Array.from(this.openContracts.values()),
      closedContracts: closedList.slice(0, 30),
      transactions: this.transactions.slice(0, 50),
      email: this.email,
      fullname: this.fullname,
      serverTs: Date.now(),
    };
  }

  private buildDerivHeaders(token: string, includeAppId = true): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    };
    if (includeAppId && this.appId) {
      headers['Deriv-App-ID'] = this.appId;
    }
    return headers;
  }

  public async authorizeBearerToken(bearerToken: string, appId?: string): Promise<DerivSessionSnapshot> {
    if (appId) this.setAppId(appId);
    const token = bearerToken.trim().replace(/^Bearer\s+/i, '').trim();
    if (!token) {
      throw new Error('Bearer / Personal Access Token is required.');
    }

    const isPat = token.startsWith('pat_');
    if (isPat && !this.appIdExplicit) {
      throw new Error(
        'Deriv App ID required for Personal Access Token (pat_...). Enter your registered App ID from developers.deriv.com before connecting.'
      );
    }

    let res = await fetch(`${DERIV_API_REST_BASE}/trading/v1/options/accounts`, {
      method: 'GET',
      headers: this.buildDerivHeaders(token, isPat || this.appIdExplicit),
    });

    // OAuth 2.0 tokens already carry their client_id; retry without Deriv-App-ID if a header mismatch occurred.
    if (!res.ok && !isPat && res.status === 401 && this.appIdExplicit) {
      res = await fetch(`${DERIV_API_REST_BASE}/trading/v1/options/accounts`, {
        method: 'GET',
        headers: this.buildDerivHeaders(token, false),
      });
    }

    if (!res.ok) {
      const msg = await extractDerivRestError(res);
      if (isPat && /invalid application/i.test(msg)) {
        throw new Error(
          `Deriv rejected App ID "${this.appId}" (401: Invalid application). Check that "${this.appId}" is your registered Application ID on developers.deriv.com for this Personal Access Token.`
        );
      }
      throw new Error(`Deriv authentication rejected (${res.status}): ${msg}`);
    }

    const payload = (await res.json()) as Record<string, unknown>;
    const rawList = Array.isArray(payload.data)
      ? (payload.data as Record<string, unknown>[])
      : Array.isArray(payload)
        ? (payload as unknown as Record<string, unknown>[])
        : [];

    if (rawList.length === 0) {
      throw new Error(
        'Authenticated with Deriv, but no Options accounts were returned. Create a Demo or Real Options account in Deriv Trader Hub first.'
      );
    }

    this.bearerToken = token;
    this.accounts.clear();

    for (const item of rawList) {
      const loginid = String(item.account_id ?? item.id ?? item.loginid ?? '').trim();
      if (!loginid) continue;
      const rawType = String(item.account_type ?? item.type ?? '').toLowerCase();
      const isVirtual =
        rawType === 'demo' ||
        rawType === 'virtual' ||
        Number(item.is_virtual ?? 0) === 1 ||
        loginid.toUpperCase().startsWith('VRT');
      const currency = String(item.currency ?? 'USD').toUpperCase();
      const balance = Number(item.balance ?? 0);
      const landingCompany = String(item.group ?? item.landing_company_name ?? '');

      this.accounts.set(loginid, {
        loginid,
        token,
        currency,
        isVirtual,
        accountType: isVirtual ? 'demo' : 'real',
        balance: Number.isNaN(balance) ? 0 : balance,
        landingCompany,
      });
    }

    const allAccounts = Array.from(this.accounts.values());
    if (allAccounts.length === 0) {
      throw new Error('Deriv returned account records without valid account IDs.');
    }

    // Default to Demo account first when available for immediate safe verification
    const preferred = allAccounts.find((a) => a.isVirtual) || allAccounts[0];
    return await this.connectAccountViaOtp(preferred.loginid);
  }

  public async connectAccountViaOtp(targetLoginid: string): Promise<DerivSessionSnapshot> {
    if (!this.bearerToken) {
      throw new Error('No Deriv session token found. Please sign in again.');
    }
    const acc = this.accounts.get(targetLoginid);
    if (!acc) {
      throw new Error(`Account ${targetLoginid} not found.`);
    }

    const otpRes = await fetch(
      `${DERIV_API_REST_BASE}/trading/v1/options/accounts/${encodeURIComponent(targetLoginid)}/otp`,
      {
        method: 'POST',
        headers: this.buildDerivHeaders(this.bearerToken),
      }
    );

    if (!otpRes.ok) {
      const msg = await extractDerivRestError(otpRes);
      throw new Error(`Failed to open WebSocket OTP for ${targetLoginid}: ${msg}`);
    }

    const otpJson = (await otpRes.json()) as { data?: { url?: string }; url?: string };
    const wsUrl = (otpJson?.data?.url || otpJson?.url || '').trim();
    if (!wsUrl || !wsUrl.startsWith('wss://')) {
      throw new Error('Deriv OTP endpoint did not return a valid wss:// WebSocket URL.');
    }

    await this.disconnectWsOnly();
    this.wsUrlOverride = wsUrl;
    this.activeLoginid = targetLoginid;
    this.openContracts.clear();
    this.closedContracts.clear();
    this.transactions = [];
    this.tickSubscriptions.clear();
    this.activeTickSubId = null;

    await this.connectSocketUrl(wsUrl);

    await Promise.allSettled([
      this.request({ balance: 1, subscribe: 1 }, 8000),
      this.request({ transaction: 1, subscribe: 1 }, 8000),
      this.request({ proposal_open_contract: 1, subscribe: 1 }, 8000),
    ]);

    await this.syncPortfolioAndHistory(true);

    const snap = this.getSnapshot();
    this.emit('snapshot', snap);
    return snap;
  }

  private dedupeTransactions(list: Record<string, unknown>[]): Record<string, unknown>[] {
    const seen = new Set<string>();
    const out: Record<string, unknown>[] = [];
    for (const tx of list) {
      const txId = tx.transaction_id;
      const key =
        txId !== undefined && txId !== null && String(txId).trim() !== ''
          ? `id:${String(txId).trim()}`
          : `fallback:${String(tx.action ?? '')}:${String(tx.contract_id ?? '')}:${String(tx.transaction_time ?? '')}:${String(tx.amount ?? '')}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(tx);
      if (out.length >= 60) break;
    }
    return out;
  }

  public async syncPortfolioAndHistory(force = false): Promise<void> {
    if (!this.connected || !this.activeLoginid) return;
    if (!force && Date.now() - this.lastPortfolioSyncAt < 4500) return;
    this.lastPortfolioSyncAt = Date.now();

    try {
      const portfolioRes = await this.request({ portfolio: 1 }, 8000);
      const portfolio = (portfolioRes.portfolio as Record<string, unknown>) || {};
      const contracts = Array.isArray(portfolio.contracts) ? (portfolio.contracts as Record<string, unknown>[]) : [];
      const liveIds = new Set<number>();

      const pendingPocSubs: number[] = [];
      for (const c of contracts) {
        const cid = Number(c.contract_id);
        if (!Number.isNaN(cid) && cid > 0) {
          liveIds.add(cid);
          const alreadyTracked = this.openContracts.has(cid);
          const existing = this.openContracts.get(cid);
          const merged = existing
            ? {
                ...c,
                ...existing,
                date_expiry: existing.date_expiry ?? c.expiry_time ?? c.date_expiry,
                expiry_time: existing.expiry_time ?? c.expiry_time ?? c.date_expiry,
                date_start: existing.date_start ?? c.date_start ?? existing.purchase_time ?? c.purchase_time,
              }
            : c;
          this.openContracts.set(cid, merged);
          if (!alreadyTracked) {
            pendingPocSubs.push(cid);
          }
        }
      }
      if (pendingPocSubs.length > 0) {
        await Promise.allSettled(
          pendingPocSubs.map((cid) =>
            this.request({ proposal_open_contract: 1, contract_id: cid, subscribe: 1 }, 4000).catch(() => undefined)
          )
        );
      }

      for (const existingCid of Array.from(this.openContracts.keys())) {
        if (!liveIds.has(existingCid)) {
          this.openContracts.delete(existingCid);
        }
      }
    } catch {
      // Portfolio unsupported or transiently busy
    }

    try {
      const ptRes = await this.request({ profit_table: 1, description: 1, limit: 25 }, 8000);
      const pt = (ptRes.profit_table as Record<string, unknown>) || {};
      const rows = Array.isArray(pt.transactions) ? (pt.transactions as Record<string, unknown>[]) : [];
      for (const row of rows) {
        const cid = Number(row.contract_id);
        if (!Number.isNaN(cid) && cid > 0) {
          const buyP = Number(row.buy_price ?? 0);
          const sellP = Number(row.sell_price ?? 0);
          const profit = Number((sellP - buyP).toFixed(2));
          const existing = this.closedContracts.get(cid) || {};
          this.closedContracts.set(cid, {
            ...existing,
            ...row,
            contract_id: cid,
            buy_price: buyP,
            sell_price: sellP,
            profit,
            status: profit >= 0 ? 'won' : 'lost',
          });
        }
      }
    } catch {
      // Profit table unavailable
    }

    try {
      const stmtRes = await this.request({ statement: 1, description: 1, limit: 25 }, 8000);
      const stmt = (stmtRes.statement as Record<string, unknown>) || {};
      const txs = Array.isArray(stmt.transactions) ? (stmt.transactions as Record<string, unknown>[]) : [];
      if (txs.length > 0) {
        this.transactions = this.dedupeTransactions(txs);
      }
    } catch {
      // Ignore statement limitation
    }
  }

  /**
   * Page through the account's profit table (newest first) so the ledger can
   * import every contract ever traded on this account — including manual trades
   * made outside the app. Stops at the first short/failed page.
   */
  public async fetchProfitTableHistory(params: { pageSize?: number; maxPages?: number } = {}): Promise<{
    rows: DerivProfitRow[];
    pages: number;
    truncated: boolean;
  }> {
    const pageSize = Math.max(10, Math.min(200, params.pageSize ?? 100));
    const maxPages = Math.max(1, Math.min(100, params.maxPages ?? 25));
    const rows: DerivProfitRow[] = [];
    let pages = 0;
    let truncated = false;
    for (let page = 0; page < maxPages; page++) {
      let res: Record<string, unknown>;
      try {
        res = await this.request(
          { profit_table: 1, description: 1, limit: pageSize, offset: page * pageSize },
          12000
        );
      } catch {
        if (page === 0) throw new Error('Deriv profit table is unavailable for this account.');
        truncated = true;
        break;
      }
      const pt = (res.profit_table as Record<string, unknown>) || {};
      const transactions = Array.isArray(pt.transactions) ? (pt.transactions as Record<string, unknown>[]) : [];
      pages += 1;
      for (const t of transactions) {
        const cid = String(t.contract_id ?? '').trim();
        if (!cid || cid === '0') continue;
        const purchaseTime = Number(t.purchase_time ?? 0);
        const sellTime = Number(t.sell_time ?? 0);
        rows.push({
          contract_id: cid,
          buy_price: t.buy_price as number | string | undefined,
          sell_price: t.sell_price as number | string | undefined,
          profit: t.profit as number | string | undefined,
          payout: (t.payout as number | string | null | undefined) ?? null,
          symbol: symbolFromContractText(t),
          barrier: (t.barrier as number | string | null | undefined) ?? null,
          longcode: typeof t.longcode === 'string' ? t.longcode : null,
          shortcode: typeof t.shortcode === 'string' ? t.shortcode : null,
          purchaseTime: Number.isFinite(purchaseTime) && purchaseTime > 0 ? purchaseTime : null,
          sellTime: Number.isFinite(sellTime) && sellTime > 0 ? sellTime : null,
          durationSec:
            Number.isFinite(purchaseTime) && Number.isFinite(sellTime) && purchaseTime > 0 && sellTime > purchaseTime
              ? Math.round(sellTime - purchaseTime)
              : null,
        });
      }
      if (transactions.length < pageSize) break;
      if (page === maxPages - 1) truncated = true;
    }
    return { rows, pages, truncated };
  }

  public async connect(appId?: string): Promise<void> {
    if (appId && appId.trim()) {
      const nextAppId = appId.trim();
      if (nextAppId !== this.appId && this.ws && !this.wsUrlOverride) {
        await this.disconnectWsOnly();
      }
      this.appId = nextAppId;
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return;
    }

    if (this.connectInFlight) {
      await this.connectInFlight;
      return;
    }

    this.connectInFlight = (async () => {
      if (this.bearerToken && this.activeLoginid) {
        await this.connectAccountViaOtp(this.activeLoginid);
        return;
      }

      // Default to new Deriv Options public WS if no authenticated OTP session is active
      const publicBase = (
        process.env.DERIV_WS_URL || 'wss://api.derivws.com/trading/v1/options/ws/public'
      ).trim();
      const url = publicBase.includes('/trading/v1/options/')
        ? publicBase
        : `${publicBase}?app_id=${encodeURIComponent(this.appId)}`;
      await this.connectSocketUrl(url);
    })();

    try {
      await this.connectInFlight;
    } finally {
      this.connectInFlight = null;
    }
  }

  private async connectSocketUrl(url: string): Promise<void> {
    this.closing = false;

    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(url, { headers: DERIV_WS_HEADERS });
      let settled = false;

      socket.once('open', () => {
        settled = true;
        this.ws = socket;
        this.connected = true;
        this.consecutivePingFailures = 0;
        this.startPingLoop();
        this.emit('connection', { connected: true, appId: this.appId });
        resolve();
      });

      socket.once('unexpected-response', (_req, res) => {
        if (!settled) {
          settled = true;
          reject(new Error(`Unexpected Deriv WebSocket response: HTTP ${res.statusCode}`));
        }
      });

      socket.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          console.error('[DerivSessionBridge] Runtime WebSocket error:', err.message);
        }
      });

      socket.on('message', (raw) => {
        this.handleRawMessage(raw.toString());
      });

      socket.on('close', () => {
        this.connected = false;
        this.wsUrlOverride = null;
        this.tickSubscriptions.clear();
        this.activeTickSubId = null;
        this.stopPingLoop();
        this.rejectAllPending(new Error('Deriv WebSocket connection closed.'));
        this.emit('connection', { connected: false, appId: this.appId });
        if (!this.closing && (this.activeLoginid || this.autoReconnect)) {
          this.scheduleReconnect();
        }
      });
    });
  }

  private async disconnectWsOnly(): Promise<void> {
    this.stopPingLoop();
    if (this.ws) {
      this.ws.removeAllListeners();
      try {
        this.ws.close();
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
    this.connected = false;
    this.tickSubscriptions.clear();
    this.activeTickSubId = null;
  }

  public async close(): Promise<void> {
    this.closing = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    await this.disconnectWsOnly();
  }

  private startPingLoop(): void {
    this.stopPingLoop();
    const runPing = async () => {
      if (!this.connected) return;
      const t0 = performance.now();
      try {
        await this.request({ ping: 1 }, 5000);
        this.consecutivePingFailures = 0;
        this.latencyMs = Math.round((performance.now() - t0) * 100) / 100;
        this.emit('latency', { latencyMs: this.latencyMs });
      } catch {
        this.consecutivePingFailures += 1;
        if (this.consecutivePingFailures >= 2 && this.ws && (this.activeLoginid || this.autoReconnect)) {
          this.consecutivePingFailures = 0;
          try {
            this.ws.terminate();
          } catch {
            // Ignore terminate error
          }
        }
      }
    };
    void runPing();
    this.pingInterval = setInterval(() => {
      void runPing();
    }, 15000);
  }

  private stopPingLoop(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.closing) return;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      try {
        if (this.bearerToken && this.activeLoginid) {
          await this.connectAccountViaOtp(this.activeLoginid);
          return;
        }
        await this.connect(this.appId);
        const active = this.activeLoginid ? this.accounts.get(this.activeLoginid) : undefined;
        if (active?.token && !this.bearerToken) {
          await this.authorizeToken(active.token);
        }
      } catch {
        this.scheduleReconnect();
      }
    }, 3000);
  }

  private rejectAllPending(err: Error): void {
    for (const [id, item] of this.pending.entries()) {
      clearTimeout(item.timer);
      item.reject(err);
      this.pending.delete(id);
    }
  }

  private handleRawMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    const reqId = typeof msg.req_id === 'number' ? msg.req_id : undefined;
    if (reqId !== undefined && this.pending.has(reqId)) {
      const waiter = this.pending.get(reqId)!;
      this.pending.delete(reqId);
      clearTimeout(waiter.timer);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as Record<string, unknown>;
        waiter.reject(new Error(`Deriv API [${errObj.code ?? 'ERR'}]: ${errObj.message ?? 'Unknown error'}`));
      } else {
        waiter.resolve(msg);
      }
    }

    const msgType = typeof msg.msg_type === 'string' ? msg.msg_type : '';
    if (msgType === 'balance' && msg.balance && typeof msg.balance === 'object') {
      const bal = msg.balance as Record<string, unknown>;
      const loginid = String(bal.account_id || bal.loginid || this.activeLoginid || '');
      if (loginid && this.accounts.has(loginid)) {
        const acc = this.accounts.get(loginid)!;
        acc.balance = Number(bal.balance ?? acc.balance);
        if (typeof bal.currency === 'string') acc.currency = bal.currency;
      }
      this.emit('balance', bal);
      this.emit('snapshot', this.getSnapshot());
    } else if (msgType === 'transaction' && msg.transaction && typeof msg.transaction === 'object') {
      const tx = msg.transaction as Record<string, unknown>;
      this.transactions = this.dedupeTransactions([tx, ...this.transactions]);
      this.emit('transaction', tx);
      this.emit('snapshot', this.getSnapshot());
    } else if (msgType === 'proposal_open_contract' && msg.proposal_open_contract && typeof msg.proposal_open_contract === 'object') {
      const poc = msg.proposal_open_contract as Record<string, unknown>;
      const cid = Number(poc.contract_id);
      if (!Number.isNaN(cid) && cid > 0) {
        if (Number(poc.is_sold) === 1 || (poc.status && poc.status !== 'open')) {
          this.openContracts.delete(cid);
          this.closedContracts.set(cid, poc);
        } else {
          this.openContracts.set(cid, poc);
        }
      }
      this.emit('proposal_open_contract', poc);
      this.emit('snapshot', this.getSnapshot());
    } else if (msgType === 'tick' && msg.tick && typeof msg.tick === 'object') {
      const sub = msg.subscription as Record<string, unknown> | undefined;
      const tickObj = msg.tick as Record<string, unknown>;
      const sym = String(tickObj.symbol || tickObj.underlying_symbol || '');
      if (sub && typeof sub.id === 'string') {
        this.activeTickSubId = sub.id;
        if (sym) {
          this.tickSubscriptions.set(sym, sub.id);
        }
      }
      this.emit('tick', msg.tick);
    }
  }

  public async request(payload: Record<string, unknown>, timeoutMs = 15000): Promise<Record<string, unknown>> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      await this.connect(this.appId);
    }
    const socket = this.ws!;
    const reqId = ++this.reqCounter;
    const body = JSON.stringify({ ...payload, req_id: reqId });

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`Deriv request timeout (${Object.keys(payload)[0] ?? 'unknown'})`));
      }, timeoutMs);

      this.pending.set(reqId, { resolve, reject, timer });
      socket.send(body, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(reqId);
          reject(err);
        }
      });
    });
  }

  public async registerOAuthAccounts(accounts: DerivAccountInternal[]): Promise<DerivSessionSnapshot> {
    for (const acc of accounts) {
      if (acc.loginid !== 'PENDING_DISCOVERY') {
        this.accounts.set(acc.loginid, acc);
      }
    }
    return await this.authorizeToken(accounts[0].token);
  }

  public async authorizeToken(token: string): Promise<DerivSessionSnapshot> {
    if (token.startsWith('pat_') || token.includes('.')) {
      return await this.authorizeBearerToken(token);
    }

    // Legacy WS v3 authorize fallback if legacy a1- token is provided
    await this.connect(this.appId);
    for (const stream of ['balance', 'transaction', 'proposal_open_contract']) {
      try {
        await this.request({ forget_all: stream }, 4000);
      } catch {
        // Ignore
      }
    }

    const authRes = await this.request({ authorize: token });
    const auth = authRes.authorize as Record<string, unknown>;
    const loginid = String(auth.loginid);
    const currency = String(auth.currency || 'USD');
    const isVirtual = Number(auth.is_virtual || 0) === 1;
    const balance = Number(auth.balance || 0);
    this.email = typeof auth.email === 'string' ? auth.email : undefined;
    this.fullname = typeof auth.fullname === 'string' ? auth.fullname : undefined;

    this.accounts.set(loginid, {
      loginid,
      token,
      currency,
      isVirtual,
      accountType: isVirtual ? 'demo' : 'real',
      balance,
      landingCompany: String(auth.landing_company_name || ''),
    });
    this.activeLoginid = loginid;

    const accountList = Array.isArray(auth.account_list) ? (auth.account_list as Record<string, unknown>[]) : [];
    for (const item of accountList) {
      const lid = String(item.loginid || '');
      if (lid && !this.accounts.has(lid)) {
        const virt = Number(item.is_virtual || 0) === 1;
        this.accounts.set(lid, {
          loginid: lid,
          token: '',
          currency: String(item.currency || 'USD'),
          isVirtual: virt,
          accountType: virt ? 'demo' : 'real',
          balance: 0,
          landingCompany: String(item.landing_company_name || ''),
        });
      }
    }

    this.openContracts.clear();
    await Promise.allSettled([
      this.request({ balance: 1, subscribe: 1 }),
      this.request({ transaction: 1, subscribe: 1 }),
      this.request({ proposal_open_contract: 1, subscribe: 1 }),
    ]);

    const snap = this.getSnapshot();
    this.emit('snapshot', snap);
    return snap;
  }

  public async switchAccount(targetLoginid: string): Promise<DerivSessionSnapshot> {
    const acc = this.accounts.get(targetLoginid);
    if (!acc) {
      throw new Error(`Account ${targetLoginid} not found in session.`);
    }
    if (this.bearerToken) {
      return await this.connectAccountViaOtp(targetLoginid);
    }
    if (!acc.token) {
      throw new Error(`No token stored for ${targetLoginid}. Re-authenticate with Deriv to unlock all accounts.`);
    }
    this.transactions = [];
    return await this.authorizeToken(acc.token);
  }

  public async scanNotouchUniverse(maxSymbols = 18): Promise<NotouchContractSpec[]> {
    const symRes = await this.request({ active_symbols: 'brief' });
    const allSymbols = Array.isArray(symRes.active_symbols) ? (symRes.active_symbols as Record<string, unknown>[]) : [];
    const sorted = allSymbols
      .filter((s) => Number(s.exchange_is_open ?? 1) === 1 && Number(s.is_trading_suspended ?? 0) === 0)
      .sort((a, b) => {
        const ma = String(a.market || '');
        const mb = String(b.market || '');
        if (ma === 'synthetic_index' && mb !== 'synthetic_index') return -1;
        if (mb === 'synthetic_index' && ma !== 'synthetic_index') return 1;
        return 0;
      })
      .slice(0, maxSymbols);

    const discovered: NotouchContractSpec[] = [];
    const chunkSize = 5;

    for (let i = 0; i < sorted.length; i += chunkSize) {
      const batch = sorted.slice(i, i + chunkSize);
      const batchResults = await Promise.all(
        batch.map(async (sym) => {
          const symbolCode = String(sym.underlying_symbol || sym.symbol || '');
          if (!symbolCode) return [];
          try {
            const cfRes = await this.request({ contracts_for: symbolCode }, 8000);
            const cf = (cfRes.contracts_for as Record<string, unknown>) || {};
            const avail = Array.isArray(cf.available) ? (cf.available as Record<string, unknown>[]) : [];
            return avail
              .filter((c) => c.contract_type === 'NOTOUCH')
              .map(
                (c): NotouchContractSpec => ({
                  symbol: symbolCode,
                  displayName: String(sym.underlying_symbol_name || sym.display_name || symbolCode),
                  market: String(sym.market_display_name || sym.market || ''),
                  submarket: String(sym.submarket_display_name || sym.submarket || ''),
                  contractType: 'NOTOUCH',
                  barrierCategory: String(c.barrier_category || ''),
                  barriers: Number(c.barriers || 1),
                  highBarrier: typeof c.high_barrier === 'string' ? c.high_barrier : undefined,
                  lowBarrier: typeof c.low_barrier === 'string' ? c.low_barrier : undefined,
                  barrier: typeof c.barrier === 'string' ? c.barrier : undefined,
                  minContractDuration: String(c.min_contract_duration || '2m'),
                  maxContractDuration: String(c.max_contract_duration || '365d'),
                  expiryType: String(c.expiry_type || 'intraday'),
                })
              );
          } catch {
            return [];
          }
        })
      );
      for (const list of batchResults) {
        discovered.push(...list);
      }
    }

    return discovered;
  }

  public async discoverNotouchIntradaySymbols(maxSymbols = 35): Promise<string[]> {
    if (
      this.cachedNotouchSymbols &&
      Date.now() - this.cachedNotouchSymbols.fetchedAt < 10 * 60 * 1000 &&
      this.cachedNotouchSymbols.symbols.length > 0
    ) {
      return this.cachedNotouchSymbols.symbols.slice(0, maxSymbols);
    }

    const fallback = [
      'R_100', '1HZ100V', 'R_75', '1HZ75V', 'R_50', '1HZ50V',
      'R_25', '1HZ25V', 'R_10', '1HZ10V', '1HZ15V', '1HZ30V',
      '1HZ90V', 'RDBEAR', 'RDBULL',
    ];
    try {
      const symRes = await this.request({ active_symbols: 'brief' }, 10000);
      const allSymbols = Array.isArray(symRes.active_symbols)
        ? (symRes.active_symbols as Record<string, unknown>[])
        : [];
      const openSymbols = allSymbols.filter(
        (s) => Number(s.exchange_is_open ?? 1) === 1 && Number(s.is_trading_suspended ?? 0) === 0
      );

      const priorityList = [
        'R_100', '1HZ100V', 'R_75', '1HZ75V', 'R_50', '1HZ50V',
        'R_25', '1HZ25V', 'R_10', '1HZ10V', '1HZ15V', '1HZ30V',
        '1HZ90V', 'RDBEAR', 'RDBULL',
      ];
      const ordered = openSymbols
        .map((s) => ({
          code: String(s.underlying_symbol || s.symbol || ''),
          market: String(s.market || ''),
        }))
        .filter((s) => Boolean(s.code))
        .sort((a, b) => {
          const ia = priorityList.indexOf(a.code);
          const ib = priorityList.indexOf(b.code);
          if (ia !== -1 && ib !== -1) return ia - ib;
          if (ia !== -1) return -1;
          if (ib !== -1) return 1;
          const synA = a.market.includes('synthetic') ? 0 : 1;
          const synB = b.market.includes('synthetic') ? 0 : 1;
          return synA - synB;
        });

      const verified: string[] = [];
      const batchSize = 10;
      for (let i = 0; i < ordered.length; i += batchSize) {
        const batch = ordered.slice(i, i + batchSize);
        const checks = await Promise.all(
          batch.map(async (item) => {
            try {
              const cfRes = await this.request({ contracts_for: item.code }, 6000);
              const cf = (cfRes.contracts_for as Record<string, unknown>) || {};
              const avail = Array.isArray(cf.available) ? (cf.available as Record<string, unknown>[]) : [];
              const hasNotouchIntraday = avail.some(
                (c) => c.contract_type === 'NOTOUCH' && String(c.expiry_type || '') === 'intraday'
              );
              return hasNotouchIntraday ? item.code : null;
            } catch {
              return null;
            }
          })
        );
        for (const sym of checks) {
          if (sym && !verified.includes(sym)) {
            verified.push(sym);
          }
        }
      }

      if (verified.length > 0) {
        this.cachedNotouchSymbols = { symbols: verified, fetchedAt: Date.now() };
        return verified.slice(0, maxSymbols);
      }
    } catch {
      // Use reliable volatility fallback
    }

    return fallback.slice(0, maxSymbols);
  }

  public async priceProposalMatrix(params: {
    symbol: string;
    stake: number;
    contractType?: ContractTypeId;
    barriers: string[];
    durations: { duration: number; durationUnit: string }[];
    pairs?: {
      contractType?: ContractTypeId;
      barrier: string;
      barrier2?: string;
      growthRate?: number;
      takeProfit?: number;
      duration: number;
      durationUnit: string;
    }[];
    forceFresh?: boolean;
  }): Promise<ProposalQuote[]> {
    const currency = this.activeLoginid ? this.accounts.get(this.activeLoginid)?.currency || 'USD' : 'USD';
    const stakeNorm = Number(params.stake.toFixed(2));
    const defaultCt = normalizeContractType(params.contractType ?? 'NOTOUCH');
    type ProposalTask = {
      contractType: ContractTypeId;
      barrier: string;
      barrier2?: string;
      growthRate?: number;
      takeProfit?: number;
      duration: number;
      durationUnit: string;
    };
    const tasks: ProposalTask[] = [];
    if (Array.isArray(params.pairs) && params.pairs.length > 0) {
      for (const pair of params.pairs) {
        tasks.push({
          contractType: normalizeContractType(pair.contractType ?? defaultCt),
          barrier: pair.barrier,
          barrier2: pair.barrier2,
          growthRate: pair.growthRate,
          takeProfit: pair.takeProfit,
          duration: pair.duration,
          durationUnit: pair.durationUnit,
        });
      }
    } else {
      for (const d of params.durations) {
        for (const b of params.barriers) {
          tasks.push({
            contractType: defaultCt,
            barrier: b,
            duration: d.duration,
            durationUnit: d.durationUnit,
          });
        }
      }
    }

    const now = Date.now();
    this.proposalTimestamps = this.proposalTimestamps.filter((ts) => now - ts < 60_000);
    const cacheTtlMs = params.forceFresh ? 2000 : 10_000;
    const results: ProposalQuote[] = [];
    const pendingTasks: (ProposalTask & { cacheKey: string })[] = [];

    for (const cell of tasks) {
      const cacheKey = `${currency}:${params.symbol}:${stakeNorm}:${cell.contractType}:${cell.duration}${cell.durationUnit}:${cell.barrier}:${cell.barrier2 ?? ''}:${cell.growthRate ?? ''}`;
      const cached = this.proposalCache.get(cacheKey);
      if (cached && cached.quotedAt && now - cached.quotedAt <= cacheTtlMs && cached.proposalId) {
        results.push(cached);
      } else {
        pendingTasks.push({ ...cell, cacheKey });
      }
    }

    if (pendingTasks.length === 0) {
      return results;
    }

    if (now < this.proposalCooldownUntil) {
      const remSec = Math.max(1, Math.ceil((this.proposalCooldownUntil - now) / 1000));
      if (results.length > 0) return results;
      return [
        {
          proposalId: '',
          symbol: params.symbol,
          contractType: pendingTasks[0].contractType,
          barrier: pendingTasks[0].barrier,
          barrier2: pendingTasks[0].barrier2,
          growthRate: pendingTasks[0].growthRate,
          duration: pendingTasks[0].duration,
          durationUnit: pendingTasks[0].durationUnit,
          askPrice: 0,
          payout: 0,
          netProfit: 0,
          yieldPct: 0,
          breakEvenWinProb: 1,
          spot: 0,
          longcode: '',
          error: `Proposal rate-limit cooldown (${remSec}s left — letting Deriv bucket recover)`,
        },
      ];
    }

    const maxBudget = params.forceFresh ? 26 : 20;
    const availableBudget = Math.max(0, maxBudget - this.proposalTimestamps.length);
    if (availableBudget === 0) {
      if (results.length > 0) return results;
      return [
        {
          proposalId: '',
          symbol: params.symbol,
          contractType: pendingTasks[0].contractType,
          barrier: pendingTasks[0].barrier,
          barrier2: pendingTasks[0].barrier2,
          growthRate: pendingTasks[0].growthRate,
          duration: pendingTasks[0].duration,
          durationUnit: pendingTasks[0].durationUnit,
          askPrice: 0,
          payout: 0,
          netProfit: 0,
          yieldPct: 0,
          breakEvenWinProb: 1,
          spot: 0,
          longcode: '',
          error: `Local proposal throttle (${this.proposalTimestamps.length}/${maxBudget} calls/min) preventing Deriv RateLimit`,
        },
      ];
    }

    const throttledTasks = pendingTasks.slice(0, availableBudget);
    const chunkSize = 4;
    let rateLimitHit = false;

    for (let i = 0; i < throttledTasks.length; i += chunkSize) {
      if (rateLimitHit) break;
      const slice = throttledTasks.slice(i, i + chunkSize);
      const reqNow = Date.now();
      for (let k = 0; k < slice.length; k++) {
        this.proposalTimestamps.push(reqNow);
      }
      const quotes = await Promise.all(
        slice.map(async (cell): Promise<ProposalQuote> => {
          try {
            const ct = cell.contractType;
            const reqPayload: Record<string, unknown> = {
              proposal: 1,
              amount: stakeNorm,
              basis: 'stake',
              contract_type: ct,
              currency,
              underlying_symbol: params.symbol,
            };
            if (ct === 'ACCU') {
              const gRate = Number(Math.max(0.01, Math.min(0.05, cell.growthRate ?? 0.02)).toFixed(2));
              reqPayload.growth_rate = gRate;
              if (cell.takeProfit && cell.takeProfit > 0) {
                reqPayload.limit_order = { take_profit: Number(cell.takeProfit.toFixed(2)) };
              }
            } else {
              reqPayload.duration = cell.duration;
              reqPayload.duration_unit = cell.durationUnit;
              reqPayload.barrier = cell.barrier;
              if (ct === 'RANGE' || ct === 'UPORDOWN' || ct === 'EXPIRYRANGE' || ct === 'EXPIRYMISS') {
                const absStr = cell.barrier.replace(/^[+-]/, '');
                reqPayload.barrier2 = cell.barrier2 ?? `-${absStr}`;
              }
            }

            const res = await this.request(reqPayload, 4000);
            const p = res.proposal as Record<string, unknown>;
            const ask = Number(p.ask_price);
            const targetAccuYield =
              ct === 'ACCU'
                ? Math.pow(1 + (cell.growthRate ?? 0.02), Math.max(4, Math.min(25, Math.round(cell.duration || 8)))) - 1
                : 0;
            const rawPayout = Number(p.payout ?? 0);
            const payout =
              ct === 'ACCU'
                ? cell.takeProfit && cell.takeProfit > 0
                  ? Number((ask + cell.takeProfit).toFixed(2))
                  : Number((ask * (1 + targetAccuYield)).toFixed(2))
                : rawPayout;
            this.consecutiveRateLimits = 0;
            const quote: ProposalQuote = {
              proposalId: String(p.id),
              symbol: params.symbol,
              contractType: ct,
              barrier: cell.barrier,
              barrier2: reqPayload.barrier2 ? String(reqPayload.barrier2) : cell.barrier2,
              growthRate: ct === 'ACCU' ? Number(reqPayload.growth_rate) : undefined,
              duration: cell.duration,
              durationUnit: cell.durationUnit,
              askPrice: ask,
              payout,
              netProfit: Number((payout - ask).toFixed(4)),
              yieldPct: ask > 0 ? Number((((payout - ask) / ask) * 100).toFixed(2)) : 0,
              breakEvenWinProb: payout > 0 ? Number((ask / payout).toFixed(4)) : 1,
              spot: Number(p.spot || 0),
              longcode: String(p.longcode || ''),
              quotedAt: Date.now(),
            };
            this.proposalCache.set(cell.cacheKey, quote);
            return quote;
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : 'Proposal failed';
            if (/RateLimit|TooManyRequests|rate limit/i.test(errMsg)) {
              rateLimitHit = true;
            }
            return {
              proposalId: '',
              symbol: params.symbol,
              contractType: cell.contractType,
              barrier: cell.barrier,
              barrier2: cell.barrier2,
              growthRate: cell.growthRate,
              duration: cell.duration,
              durationUnit: cell.durationUnit,
              askPrice: 0,
              payout: 0,
              netProfit: 0,
              yieldPct: 0,
              breakEvenWinProb: 1,
              spot: 0,
              longcode: '',
              error: errMsg,
            };
          }
        })
      );
      results.push(...quotes);
    }

    if (rateLimitHit) {
      this.consecutiveRateLimits += 1;
      const cooldownMs = Math.min(60_000, 22_000 + (this.consecutiveRateLimits - 1) * 15_000);
      this.proposalCooldownUntil = Date.now() + cooldownMs;
    }

    if (this.proposalCache.size > 400) {
      const cutoff = Date.now() - 25_000;
      for (const [k, q] of this.proposalCache.entries()) {
        if (!q.quotedAt || q.quotedAt < cutoff) this.proposalCache.delete(k);
      }
    }

    return results;
  }

  public async buyContract(
    proposalId: string,
    maxPrice: number,
    meta?: {
      symbol?: string;
      contractType?: ContractTypeId;
      barrier?: string;
      barrier2?: string;
      growthRate?: number;
      durationSec?: number;
      spot?: number;
    }
  ): Promise<Record<string, unknown>> {
    // Allow up to 1.5% positive slippage on max_price so micro-tick ask movements don't reject valid instant fills
    const guardedMaxPrice = Number((maxPrice * 1.015).toFixed(2));
    const res = await this.request({ buy: proposalId, price: guardedMaxPrice }, 10000);
    const bought = res.buy as Record<string, unknown>;
    const cid = Number(bought.contract_id);
    if (!Number.isNaN(cid) && cid > 0) {
      const nowSec = Math.floor(Date.now() / 1000);
      const purchaseTime = Number(bought.purchase_time ?? nowSec) || nowSec;
      const dateStart = Number(bought.start_time ?? bought.date_start ?? purchaseTime) || purchaseTime;
      let dateExpiry = Number(bought.date_expiry ?? bought.expiry_time ?? 0) || undefined;
      if (!dateExpiry && typeof bought.shortcode === 'string') {
        const epochs = bought.shortcode
          .split('_')
          .map((t) => Number(t))
          .filter((n) => Number.isInteger(n) && n >= 1_500_000_000 && n <= 3_000_000_000);
        if (epochs.length >= 2 && epochs[epochs.length - 1] > epochs[epochs.length - 2]) {
          dateExpiry = epochs[epochs.length - 1];
        }
      }
      const resolvedCt = normalizeContractType(bought.contract_type ?? meta?.contractType ?? 'NOTOUCH');
      if (!dateExpiry && resolvedCt !== 'ACCU' && meta?.durationSec && meta.durationSec > 0) {
        dateExpiry = Math.round(dateStart + meta.durationSec);
      }
      const spotNum = Number(bought.spot ?? meta?.spot ?? 0);
      const resolveBarrier = (rawB?: string) => {
        if (!rawB) return undefined;
        if ((rawB.startsWith('+') || rawB.startsWith('-')) && spotNum > 0) {
          const offset = Number(rawB);
          if (Number.isFinite(offset)) {
            return String(Number((spotNum + offset).toFixed(4)));
          }
        }
        return rawB;
      };

      this.openContracts.set(cid, {
        contract_id: cid,
        underlying_symbol: bought.underlying_symbol ?? meta?.symbol,
        contract_type: resolvedCt,
        barrier: bought.barrier ?? resolveBarrier(meta?.barrier),
        barrier2: bought.high_barrier ? undefined : bought.barrier2 ?? resolveBarrier(meta?.barrier2),
        growth_rate: bought.growth_rate ?? meta?.growthRate,
        buy_price: Number(bought.buy_price ?? maxPrice),
        payout: Number(bought.payout ?? 0),
        longcode: bought.longcode,
        shortcode: bought.shortcode,
        purchase_time: purchaseTime,
        date_start: dateStart,
        date_expiry: dateExpiry,
        expiry_time: dateExpiry,
        status: 'open',
      });
      // Fire-and-forget subscription so buyContract returns immediately
      void this.request({ proposal_open_contract: 1, contract_id: cid, subscribe: 1 }, 5000).catch(() => undefined);
    }
    void this.syncPortfolioAndHistory(true);
    this.emit('snapshot', this.getSnapshot());
    return bought;
  }

  public async sellContractEarly(contractId: number, minPrice = 0): Promise<Record<string, unknown>> {
    const res = await this.request({ sell: Number(contractId), price: Number(minPrice.toFixed(2)) });
    void this.syncPortfolioAndHistory(true);
    return res.sell as Record<string, unknown>;
  }

  public async subscribeTicks(symbol: string): Promise<void> {
    await this.subscribeMultipleTicks([symbol]);
  }

  public async subscribeMultipleTicks(symbols: string[], limit = 35): Promise<void> {
    const cleanSymbols = Array.from(
      new Set(
        symbols
          .map((s) => s.trim())
          .filter((s) => /^[A-Za-z0-9_.-]{2,32}$/.test(s))
      )
    ).slice(0, limit);

    // Unsubscribe any streams not in the target set. An empty target is
    // intentional: clearing the market allowlist must forget every old stream.
    for (const [subSym, subId] of Array.from(this.tickSubscriptions.entries())) {
      if (!cleanSymbols.includes(subSym)) {
        try {
          await this.request({ forget: subId }, 4000);
        } catch {
          // Ignore stale sub id
        }
        this.tickSubscriptions.delete(subSym);
      }
    }

    const toSubscribe = cleanSymbols.filter((sym) => !this.tickSubscriptions.has(sym));
    for (let i = 0; i < toSubscribe.length; i += 8) {
      const batch = toSubscribe.slice(i, i + 8);
      await Promise.allSettled(
        batch.map((sym) =>
          this.request({ ticks: sym, subscribe: 1 }, 7000).catch(() => undefined)
        )
      );
    }
  }
}

const KNOWN_SYMBOL_RE = /(R_\d{2,5}|\d{1,3}HZ\d{2,5}V|RDBEAR|RDBULL|BOOM_?\d{2,3}|CRASH_?\d{2,3}|JD\d{2,3}|stp[A-Z]{3,10}|OTC_[A-Z0-9]{3,10})/i;

/** Best-effort underlying symbol from a profit-table row (explicit fields → shortcode → longcode). */
export function symbolFromContractText(row: Record<string, unknown>): string | null {
  for (const key of ['underlying_symbol', 'symbol', 'underlying', 'market']) {
    const v = row[key];
    if (typeof v === 'string' && /^[A-Za-z0-9_.-]{2,32}$/.test(v.trim())) return v.trim();
  }
  const shortcode = typeof row.shortcode === 'string' ? row.shortcode : '';
  if (shortcode) {
    const tokens = shortcode.split('_').filter(Boolean);
    for (const token of tokens.slice(1)) {
      if (KNOWN_SYMBOL_RE.test(token) || /^[A-Za-z0-9-]{3,20}$/.test(token)) return token;
    }
  }
  const longcode = typeof row.longcode === 'string' ? row.longcode : '';
  const match = longcode.match(KNOWN_SYMBOL_RE);
  return match ? match[1] : null;
}

interface PendingOAuthState {
  codeVerifier: string;
  appId: string;
  redirectUri: string;
  scope: string;
  createdAt: number;
}

const SESSION_TTL_MS = 4 * 60 * 60 * 1000;
const MAX_SESSIONS = 100;

class DerivSessionManager {
  private sessions = new Map<string, { bridge: DerivSessionBridge; lastAccessedAt: number }>();
  private oneTimeCodes = new Map<string, string>();
  private oauthStates = new Map<string, PendingOAuthState>();
  private activeSessionCheck: ((sessionId: string) => boolean) | null = null;

  constructor() {
    const gcTimer = setInterval(() => {
      this.evictExpiredSessions();
    }, 5 * 60 * 1000);
    gcTimer.unref();
  }

  public setActiveSessionCheck(fn: (sessionId: string) => boolean): void {
    this.activeSessionCheck = fn;
  }

  private evictExpiredSessions(): void {
    const now = Date.now();
    for (const [sid, entry] of this.sessions.entries()) {
      if (this.activeSessionCheck?.(sid)) {
        entry.lastAccessedAt = now;
        continue;
      }
      if (now - entry.lastAccessedAt > SESSION_TTL_MS) {
        this.sessions.delete(sid);
        void entry.bridge.close();
      }
    }
  }

  public createSession(appId?: string): DerivSessionBridge {
    if (this.sessions.size >= MAX_SESSIONS) {
      this.evictExpiredSessions();
      if (this.sessions.size >= MAX_SESSIONS) {
        let oldestKey: string | null = null;
        let oldestTime = Infinity;
        for (const [sid, entry] of this.sessions.entries()) {
          if (this.activeSessionCheck?.(sid)) continue;
          if (entry.lastAccessedAt < oldestTime) {
            oldestTime = entry.lastAccessedAt;
            oldestKey = sid;
          }
        }
        if (oldestKey) {
          const evicted = this.sessions.get(oldestKey);
          this.sessions.delete(oldestKey);
          if (evicted) void evicted.bridge.close();
        }
      }
    }
    const sessionId = crypto.randomBytes(24).toString('hex');
    const bridge = new DerivSessionBridge(sessionId, appId);
    this.sessions.set(sessionId, { bridge, lastAccessedAt: Date.now() });
    return bridge;
  }

  public getSession(sessionId: string): DerivSessionBridge | undefined {
    const entry = this.sessions.get(sessionId);
    if (!entry) return undefined;
    if (Date.now() - entry.lastAccessedAt > SESSION_TTL_MS && !this.activeSessionCheck?.(sessionId)) {
      this.sessions.delete(sessionId);
      void entry.bridge.close();
      return undefined;
    }
    entry.lastAccessedAt = Date.now();
    return entry.bridge;
  }

  public getOrCreateSession(sessionId?: string | null, appId?: string): DerivSessionBridge {
    if (sessionId) {
      const existing = this.getSession(sessionId);
      if (existing) {
        if (appId) existing.setAppId(appId);
        return existing;
      }
    }
    return this.createSession(appId);
  }

  public issueOAuthUrl(params: {
    appId?: string;
    redirectUri: string;
    scope?: string;
  }): { url: string; appId: string; redirectUri: string; state: string } {
    const appId = (params.appId || process.env.DERIV_APP_ID || '1089').trim();
    if (!isValidDerivAppId(appId)) {
      throw new Error('Invalid Deriv App ID format.');
    }
    const scope = (params.scope || 'trade').trim() || 'trade';
    const state = crypto.randomBytes(16).toString('hex');
    const codeVerifier = base64Url(crypto.randomBytes(48));
    const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());

    this.oauthStates.set(state, {
      codeVerifier,
      appId,
      redirectUri: params.redirectUri.trim(),
      scope,
      createdAt: Date.now(),
    });
    setTimeout(() => {
      this.oauthStates.delete(state);
    }, 15 * 60 * 1000);

    const search = new URLSearchParams({
      response_type: 'code',
      client_id: appId,
      redirect_uri: params.redirectUri.trim(),
      scope,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    return {
      url: `${DERIV_OAUTH_AUTH_BASE}?${search.toString()}`,
      appId,
      redirectUri: params.redirectUri.trim(),
      state,
    };
  }

  public async exchangeOAuthCode(params: {
    code: string;
    state?: string;
    fallbackAppId?: string;
    fallbackRedirectUri?: string;
  }): Promise<{ accessToken: string; appId: string }> {
    const pending = params.state ? this.oauthStates.get(params.state) : undefined;
    if (params.state && pending) {
      this.oauthStates.delete(params.state);
    }

    const appId = pending?.appId || params.fallbackAppId || (process.env.DERIV_APP_ID || '1089').trim();
    const redirectUri = pending?.redirectUri || params.fallbackRedirectUri || '';

    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: appId,
      code: params.code,
    });
    if (pending?.codeVerifier) {
      form.set('code_verifier', pending.codeVerifier);
    }
    if (redirectUri) {
      form.set('redirect_uri', redirectUri);
    }

    const tokenRes = await fetch(DERIV_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
    });

    if (!tokenRes.ok) {
      const errMsg = await extractDerivRestError(tokenRes);
      throw new Error(`Deriv OAuth token exchange failed: ${errMsg}`);
    }

    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    const accessToken = (tokenJson.access_token || '').trim();
    if (!accessToken) {
      throw new Error('Deriv OAuth token endpoint did not return an access_token.');
    }
    return { accessToken, appId };
  }

  public issueOneTimeCode(sessionId: string): string {
    const code = crypto.randomBytes(16).toString('hex');
    this.oneTimeCodes.set(code, sessionId);
    setTimeout(() => {
      this.oneTimeCodes.delete(code);
    }, 120000);
    return code;
  }

  public consumeOneTimeCode(code: string): string | null {
    const sessionId = this.oneTimeCodes.get(code) || null;
    if (sessionId) {
      this.oneTimeCodes.delete(code);
    }
    return sessionId;
  }
}

export const SESSION_MANAGER = new DerivSessionManager();
