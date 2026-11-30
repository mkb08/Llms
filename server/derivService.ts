import crypto from 'node:crypto';
import WebSocket from 'ws';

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
  barrier: string;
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
}

export interface DerivSessionSnapshot {
  connected: boolean;
  appId: string;
  latencyMs: number;
  activeLoginid: string | null;
  activeAccount: DerivAccountPublic | null;
  accounts: DerivAccountPublic[];
  openContracts: Record<string, unknown>[];
  transactions: Record<string, unknown>[];
  email?: string;
  fullname?: string;
}

export function buildDerivOAuthUrl(params: {
  appId?: string;
  redirectUri?: string;
  language?: string;
  brand?: string;
}): string {
  const baseUrl = (process.env.DERIV_OAUTH_URL || 'https://oauth.deriv.com/oauth2/authorize').trim();
  const appId = (params.appId || process.env.DERIV_APP_ID || '1089').trim();
  const search = new URLSearchParams({
    app_id: appId,
    l: params.language || 'EN',
    brand: params.brand || 'deriv',
  });
  if (params.redirectUri) {
    search.set('redirect_uri', params.redirectUri.trim());
  }
  return `${baseUrl}?${search.toString()}`;
}

export function parseDerivOAuthInput(rawInput: string): DerivAccountInternal[] {
  const cleaned = rawInput.trim();
  if (!cleaned) {
    throw new Error('OAuth redirect URL or token string cannot be empty.');
  }

  let queryStr = '';
  if (cleaned.includes('?')) {
    const idx = cleaned.indexOf('?');
    queryStr = cleaned.slice(idx + 1).split('#')[0];
  } else if (cleaned.includes('acct1=') || cleaned.includes('token1=')) {
    queryStr = cleaned.replace(/^\?/, '').split('#')[0];
  } else {
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(cleaned)) {
      throw new Error('Unrecognized Deriv OAuth redirect URL or API token format.');
    }
    return [
      {
        loginid: 'PENDING_DISCOVERY',
        token: cleaned,
        currency: 'USD',
        isVirtual: false,
        accountType: 'pending',
        balance: 0,
        landingCompany: '',
      },
    ];
  }

  const params = new URLSearchParams(queryStr);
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

  if (accounts.length === 0) {
    throw new Error('No valid acctN/tokenN pairs found in Deriv OAuth redirect URL.');
  }
  return accounts;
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
  private transactions: Record<string, unknown>[] = [];
  private email?: string;
  private fullname?: string;
  private listeners = new Set<SessionEventListener>();
  private activeTickSubId: string | null = null;

  constructor(sessionId: string, appId?: string) {
    this.sessionId = sessionId;
    this.appId = (appId || process.env.DERIV_APP_ID || '1089').trim();
  }

  public subscribeListener(listener: SessionEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(type: string, data: unknown): void {
    for (const listener of this.listeners) {
      try {
        listener({ type, data });
      } catch {
        // Ignore broken downstream listener
      }
    }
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
      hasToken: Boolean(acc.token),
    }));
    const activeAccount = accountsList.find((a) => a.isActive) || null;
    return {
      connected: this.connected,
      appId: this.appId,
      latencyMs: this.latencyMs,
      activeLoginid: this.activeLoginid,
      activeAccount,
      accounts: accountsList,
      openContracts: Array.from(this.openContracts.values()),
      transactions: this.transactions.slice(0, 50),
      email: this.email,
      fullname: this.fullname,
    };
  }

  public async connect(appId?: string): Promise<void> {
    if (appId && appId.trim()) {
      const nextAppId = appId.trim();
      if (nextAppId !== this.appId && this.ws) {
        await this.disconnectWsOnly();
      }
      this.appId = nextAppId;
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return;
    }

    this.closing = false;
    const base = (process.env.DERIV_WS_URL || 'wss://ws.derivws.com/websockets/v3').trim();
    const url = `${base}?app_id=${encodeURIComponent(this.appId)}`;

    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(url);
      let settled = false;

      socket.once('open', () => {
        settled = true;
        this.ws = socket;
        this.connected = true;
        this.startPingLoop();
        this.emit('connection', { connected: true, appId: this.appId });
        resolve();
      });

      socket.once('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      socket.on('message', (raw) => {
        this.handleRawMessage(raw.toString());
      });

      socket.on('close', () => {
        this.connected = false;
        this.stopPingLoop();
        this.rejectAllPending(new Error('Deriv WebSocket connection closed.'));
        this.emit('connection', { connected: false, appId: this.appId });
        if (!this.closing && this.activeLoginid) {
          this.scheduleReconnect();
        }
      });
    });
  }

  private async disconnectWsOnly(): Promise<void> {
    this.stopPingLoop();
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
      this.ws = null;
    }
    this.connected = false;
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
        await this.request({ ping: 1 }, 8000);
        this.latencyMs = Math.round((performance.now() - t0) * 100) / 100;
        this.emit('latency', { latencyMs: this.latencyMs });
      } catch {
        // Ignore transient ping timeout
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
        await this.connect(this.appId);
        const active = this.activeLoginid ? this.accounts.get(this.activeLoginid) : undefined;
        if (active?.token) {
          await this.authorizeToken(active.token);
        }
      } catch {
        this.scheduleReconnect();
      }
    }, 2500);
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
      const loginid = typeof bal.loginid === 'string' ? bal.loginid : '';
      if (loginid && this.accounts.has(loginid)) {
        const acc = this.accounts.get(loginid)!;
        acc.balance = Number(bal.balance ?? acc.balance);
        if (typeof bal.currency === 'string') acc.currency = bal.currency;
      }
      this.emit('balance', bal);
      this.emit('snapshot', this.getSnapshot());
    } else if (msgType === 'transaction' && msg.transaction && typeof msg.transaction === 'object') {
      const tx = msg.transaction as Record<string, unknown>;
      this.transactions.unshift(tx);
      this.transactions = this.transactions.slice(0, 60);
      this.emit('transaction', tx);
      this.emit('snapshot', this.getSnapshot());
    } else if (msgType === 'proposal_open_contract' && msg.proposal_open_contract && typeof msg.proposal_open_contract === 'object') {
      const poc = msg.proposal_open_contract as Record<string, unknown>;
      const cid = Number(poc.contract_id);
      if (!Number.isNaN(cid) && cid > 0) {
        if (Number(poc.is_sold) === 1 || poc.status !== 'open') {
          this.openContracts.delete(cid);
        } else {
          this.openContracts.set(cid, poc);
        }
      }
      this.emit('proposal_open_contract', poc);
      this.emit('snapshot', this.getSnapshot());
    } else if (msgType === 'tick' && msg.tick && typeof msg.tick === 'object') {
      const sub = msg.subscription as Record<string, unknown> | undefined;
      if (sub && typeof sub.id === 'string') {
        this.activeTickSubId = sub.id;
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
    // Prefer Demo if available? Keep user's first returned account (usually primary selected) or Real/Demo switchable
    return await this.authorizeToken(accounts[0].token);
  }

  public async authorizeToken(token: string): Promise<DerivSessionSnapshot> {
    await this.connect(this.appId);
    for (const stream of ['balance', 'transaction', 'proposal_open_contract']) {
      try {
        await this.request({ forget_all: stream }, 5000);
      } catch {
        // Ignore if no prior subscription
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
      this.request({ balance: 1, account: 'all', subscribe: 1 }),
      this.request({ transaction: 1, subscribe: 1 }),
      this.request({ proposal_open_contract: 1, subscribe: 1 }),
    ]);

    try {
      const portfolioRes = await this.request({ portfolio: 1 });
      const portfolio = (portfolioRes.portfolio as Record<string, unknown>) || {};
      const contracts = Array.isArray(portfolio.contracts) ? (portfolio.contracts as Record<string, unknown>[]) : [];
      for (const c of contracts) {
        const cid = Number(c.contract_id);
        if (!Number.isNaN(cid) && cid > 0) {
          this.openContracts.set(cid, c);
          await this.request({ proposal_open_contract: 1, contract_id: cid, subscribe: 1 });
        }
      }
    } catch {
      // Portfolio may be empty
    }

    try {
      const stmtRes = await this.request({ statement: 1, description: 1, limit: 20 });
      const stmt = (stmtRes.statement as Record<string, unknown>) || {};
      const txs = Array.isArray(stmt.transactions) ? (stmt.transactions as Record<string, unknown>[]) : [];
      if (txs.length > 0 && this.transactions.length === 0) {
        this.transactions = txs;
      }
    } catch {
      // Ignore statement read error if scope is limited
    }

    const snap = this.getSnapshot();
    this.emit('snapshot', snap);
    return snap;
  }

  public async switchAccount(targetLoginid: string): Promise<DerivSessionSnapshot> {
    const acc = this.accounts.get(targetLoginid);
    if (!acc) {
      throw new Error(`Account ${targetLoginid} not found in session.`);
    }
    if (!acc.token) {
      throw new Error(`No OAuth token stored for ${targetLoginid}. Re-authenticate with Deriv OAuth to unlock all accounts.`);
    }
    this.transactions = [];
    return await this.authorizeToken(acc.token);
  }

  public async scanNotouchUniverse(maxSymbols = 18): Promise<NotouchContractSpec[]> {
    const symRes = await this.request({ active_symbols: 'brief', product_type: 'basic' });
    const allSymbols = Array.isArray(symRes.active_symbols) ? (symRes.active_symbols as Record<string, unknown>[]) : [];
    // Prioritize synthetic volatility / 1s / jump indices first, then forex
    const sorted = allSymbols
      .filter((s) => Number(s.exchange_is_open ?? 1) === 1)
      .sort((a, b) => {
        const ma = String(a.market || '');
        const mb = String(b.market || '');
        if (ma === 'synthetic_index' && mb !== 'synthetic_index') return -1;
        if (mb === 'synthetic_index' && ma !== 'synthetic_index') return 1;
        return 0;
      })
      .slice(0, maxSymbols);

    const currency = this.activeLoginid ? this.accounts.get(this.activeLoginid)?.currency || 'USD' : 'USD';
    const discovered: NotouchContractSpec[] = [];

    const chunkSize = 5;
    for (let i = 0; i < sorted.length; i += chunkSize) {
      const batch = sorted.slice(i, i + chunkSize);
      const batchResults = await Promise.all(
        batch.map(async (sym) => {
          const symbolCode = String(sym.symbol);
          try {
            const cfRes = await this.request(
              { contracts_for: symbolCode, currency, product_type: 'basic' },
              8000
            );
            const cf = (cfRes.contracts_for as Record<string, unknown>) || {};
            const avail = Array.isArray(cf.available) ? (cf.available as Record<string, unknown>[]) : [];
            return avail
              .filter((c) => c.contract_type === 'NOTOUCH')
              .map(
                (c): NotouchContractSpec => ({
                  symbol: symbolCode,
                  displayName: String(sym.display_name || symbolCode),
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

  public async priceProposalMatrix(params: {
    symbol: string;
    stake: number;
    barriers: string[];
    durations: { duration: number; durationUnit: string }[];
  }): Promise<ProposalQuote[]> {
    const currency = this.activeLoginid ? this.accounts.get(this.activeLoginid)?.currency || 'USD' : 'USD';
    const tasks: { barrier: string; duration: number; durationUnit: string }[] = [];
    for (const d of params.durations) {
      for (const b of params.barriers) {
        tasks.push({ barrier: b, duration: d.duration, durationUnit: d.durationUnit });
      }
    }

    const results: ProposalQuote[] = [];
    const chunkSize = 6;
    for (let i = 0; i < tasks.length; i += chunkSize) {
      const slice = tasks.slice(i, i + chunkSize);
      const quotes = await Promise.all(
        slice.map(async (cell): Promise<ProposalQuote> => {
          try {
            const res = await this.request(
              {
                proposal: 1,
                amount: Number(params.stake.toFixed(2)),
                basis: 'stake',
                contract_type: 'NOTOUCH',
                currency,
                duration: cell.duration,
                duration_unit: cell.durationUnit,
                symbol: params.symbol,
                barrier: cell.barrier,
              },
              9000
            );
            const p = res.proposal as Record<string, unknown>;
            const ask = Number(p.ask_price);
            const payout = Number(p.payout);
            return {
              proposalId: String(p.id),
              symbol: params.symbol,
              barrier: cell.barrier,
              duration: cell.duration,
              durationUnit: cell.durationUnit,
              askPrice: ask,
              payout,
              netProfit: Number((payout - ask).toFixed(4)),
              yieldPct: ask > 0 ? Number((((payout - ask) / ask) * 100).toFixed(2)) : 0,
              breakEvenWinProb: payout > 0 ? Number((ask / payout).toFixed(4)) : 1,
              spot: Number(p.spot || 0),
              longcode: String(p.longcode || ''),
            };
          } catch (err) {
            return {
              proposalId: '',
              symbol: params.symbol,
              barrier: cell.barrier,
              duration: cell.duration,
              durationUnit: cell.durationUnit,
              askPrice: 0,
              payout: 0,
              netProfit: 0,
              yieldPct: 0,
              breakEvenWinProb: 1,
              spot: 0,
              longcode: '',
              error: err instanceof Error ? err.message : 'Proposal failed',
            };
          }
        })
      );
      results.push(...quotes);
    }
    return results;
  }

  public async buyContract(proposalId: string, maxPrice: number): Promise<Record<string, unknown>> {
    const res = await this.request({ buy: proposalId, price: Number(maxPrice.toFixed(2)) });
    const bought = res.buy as Record<string, unknown>;
    const cid = Number(bought.contract_id);
    if (!Number.isNaN(cid) && cid > 0) {
      await this.request({ proposal_open_contract: 1, contract_id: cid, subscribe: 1 });
    }
    return bought;
  }

  public async sellContractEarly(contractId: number, minPrice = 0): Promise<Record<string, unknown>> {
    const res = await this.request({ sell: Number(contractId), price: Number(minPrice.toFixed(2)) });
    return res.sell as Record<string, unknown>;
  }

  public async subscribeTicks(symbol: string): Promise<void> {
    if (this.activeTickSubId) {
      try {
        await this.request({ forget: this.activeTickSubId }, 4000);
      } catch {
        // Ignore
      }
      this.activeTickSubId = null;
    }
    await this.request({ ticks: symbol, subscribe: 1 });
  }
}

class DerivSessionManager {
  private sessions = new Map<string, DerivSessionBridge>();
  private oneTimeCodes = new Map<string, string>();

  public createSession(appId?: string): DerivSessionBridge {
    const sessionId = crypto.randomBytes(24).toString('hex');
    const bridge = new DerivSessionBridge(sessionId, appId);
    this.sessions.set(sessionId, bridge);
    return bridge;
  }

  public getSession(sessionId: string): DerivSessionBridge | undefined {
    return this.sessions.get(sessionId);
  }

  public getOrCreateSession(sessionId?: string | null, appId?: string): DerivSessionBridge {
    if (sessionId && this.sessions.has(sessionId)) {
      return this.sessions.get(sessionId)!;
    }
    return this.createSession(appId);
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
