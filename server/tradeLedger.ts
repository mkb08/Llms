import { learningMarketFilter } from './marketPolicy.ts';
import crypto from 'node:crypto';
import { DATA_COLLECTOR } from './dataCollector.ts';

/**
 * Way 1 — Event-sourced trade ledger.
 *
 * Every contract the system ever decides on or executes (live on Deriv or paper
 * in the background lab) is stored here with its complete decision context, a
 * state-machine event trail, and its settlement. The ledger is the single source
 * of truth the learning agent trains on.
 */

export type TradeMode = 'live' | 'shadow';
export type TradeStatus = 'blocked' | 'open' | 'closed';
export type TradeOutcome = 'win' | 'loss' | 'void';

export interface AgentDecisionRecord {
  verdict: 'APPROVE' | 'HOLD' | 'VETO';
  pWin: number;
  confidence: number;
  modelVersion: string;
  rationale: string;
  /** Hedge/model expert probabilities recorded at decision time. */
  experts?: Record<string, number>;
}

export interface TradeContext {
  windowId?: number;
  entryElapsedSec?: number;
  volRatio?: number;
  hurst?: number;
  driftPerSec?: number;
  tickVelocity?: number;
  reconHigh?: number;
  reconLow?: number;
  approvals?: number;
  hardVetoes?: number;
  weightedSurvivalProb?: number;
  linucbScore?: number;
  armWinRate?: number;
  armTrials?: number;
  patternScore?: number;
  digitEdge?: number;
  researchPrior?: number;
  agent?: AgentDecisionRecord;
  /** Per-agent survival probabilities recorded at decision time (Hedge learning). */
  agentVotes?: Record<number, number>;
  extra?: Record<string, unknown>;
}

export interface TradeRecordInput {
  mode: TradeMode;
  account?: string | null;
  contractId?: string | null;
  symbol: string;
  direction?: string | null;
  barrier?: string | null;
  barrierLevel?: number | null;
  durationSec?: number | null;
  stake: number;
  ask?: number | null;
  payout?: number | null;
  yieldPct?: number | null;
  breakEven?: number | null;
  fptProb?: number | null;
  posteriorProb?: number | null;
  blendedProb?: number | null;
  ev?: number | null;
  kelly?: number | null;
  councilVerdict?: string | null;
  councilApprovals?: number | null;
  councilVetoes?: number | null;
  armKey?: string | null;
  context?: TradeContext;
  status?: TradeStatus;
  windowId?: number | null;
  entryElapsedSec?: number | null;
}

export interface TradeRow extends Record<string, unknown> {
  id: string;
  mode: TradeMode;
  symbol: string;
  status: TradeStatus;
  stake: number;
}

const nowSec = (): number => Date.now() / 1000;

function newId(): string {
  return `tr_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
}

export function computeOutcome(profit: number): TradeOutcome {
  if (!Number.isFinite(profit)) return 'void';
  return profit >= 0 ? 'win' : 'loss';
}

export class TradeLedger {
  private initialized = false;

  private get db() {
    return DATA_COLLECTOR.getDb();
  }

  public init(): void {
    if (this.initialized) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS trades (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        account TEXT,
        contract_id TEXT,
        symbol TEXT NOT NULL,
        direction TEXT,
        barrier TEXT,
        barrier_level REAL,
        duration_sec REAL,
        stake REAL NOT NULL,
        ask REAL,
        payout REAL,
        yield_pct REAL,
        break_even REAL,
        fpt_prob REAL,
        posterior_prob REAL,
        blended_prob REAL,
        ev REAL,
        kelly REAL,
        council_verdict TEXT,
        council_approvals INTEGER,
        council_vetoes INTEGER,
        learning_verdict TEXT,
        learning_prob REAL,
        learning_confidence REAL,
        agent_version TEXT,
        arm_key TEXT,
        window_id INTEGER,
        entry_elapsed REAL,
        context_json TEXT,
        status TEXT NOT NULL,
        outcome TEXT,
        buy_price REAL,
        sell_price REAL,
        profit REAL,
        settlement_source TEXT,
        opened_at REAL,
        closed_at REAL,
        learned_at REAL,
        created_at REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trades_status ON trades (status, created_at);
      CREATE INDEX IF NOT EXISTS idx_trades_symbol ON trades (symbol, created_at);
      CREATE INDEX IF NOT EXISTS idx_trades_mode ON trades (mode, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_trades_contract ON trades (mode, contract_id);

      CREATE TABLE IF NOT EXISTS trade_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trade_id TEXT NOT NULL,
        event TEXT NOT NULL,
        payload_json TEXT,
        created_at REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trade_events_trade ON trade_events (trade_id, id);
    `);
    this.initialized = true;
  }

  /** Creates the Postgres mirror schema (fire-and-forget, called once on boot). */
  public async initPostgres(): Promise<void> {
    const pool = DATA_COLLECTOR.getPgPoolIfReady();
    if (!pool) return;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS trades (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        account TEXT,
        contract_id TEXT,
        symbol TEXT NOT NULL,
        direction TEXT,
        barrier TEXT,
        barrier_level DOUBLE PRECISION,
        duration_sec DOUBLE PRECISION,
        stake DOUBLE PRECISION NOT NULL,
        ask DOUBLE PRECISION,
        payout DOUBLE PRECISION,
        yield_pct DOUBLE PRECISION,
        break_even DOUBLE PRECISION,
        fpt_prob DOUBLE PRECISION,
        posterior_prob DOUBLE PRECISION,
        blended_prob DOUBLE PRECISION,
        ev DOUBLE PRECISION,
        kelly DOUBLE PRECISION,
        council_verdict TEXT,
        council_approvals INTEGER,
        council_vetoes INTEGER,
        learning_verdict TEXT,
        learning_prob DOUBLE PRECISION,
        learning_confidence DOUBLE PRECISION,
        agent_version TEXT,
        arm_key TEXT,
        window_id BIGINT,
        entry_elapsed DOUBLE PRECISION,
        context_json TEXT,
        status TEXT NOT NULL,
        outcome TEXT,
        buy_price DOUBLE PRECISION,
        sell_price DOUBLE PRECISION,
        profit DOUBLE PRECISION,
        settlement_source TEXT,
        opened_at DOUBLE PRECISION,
        closed_at DOUBLE PRECISION,
        learned_at DOUBLE PRECISION,
        created_at DOUBLE PRECISION NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trades_status ON trades (status, created_at);
      CREATE INDEX IF NOT EXISTS idx_trades_symbol ON trades (symbol, created_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_trades_contract ON trades (mode, contract_id);

      CREATE TABLE IF NOT EXISTS trade_events (
        id BIGSERIAL PRIMARY KEY,
        trade_id TEXT NOT NULL,
        event TEXT NOT NULL,
        payload_json TEXT,
        created_at DOUBLE PRECISION NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trade_events_trade ON trade_events (trade_id, id);
    `);
  }

  private mirrorTrade(row: Record<string, unknown>): void {
    const cols = Object.keys(row);
    const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
    const updates = cols
      .filter((c) => c !== 'id')
      .map((c, i) => `${c} = $${cols.indexOf(c) + 1}`)
      .join(', ');
    DATA_COLLECTOR.mirrorWrite(
      `INSERT INTO trades (${cols.join(', ')}) VALUES (${placeholders})
       ON CONFLICT (id) DO UPDATE SET ${updates}`,
      cols.map((c) => row[c])
    );
  }

  private logEvent(tradeId: string, event: string, payload?: unknown): void {
    const createdAt = nowSec();
    this.db
      .prepare('INSERT INTO trade_events (trade_id, event, payload_json, created_at) VALUES (?, ?, ?, ?)')
      .run(tradeId, event, payload === undefined ? null : JSON.stringify(payload), createdAt);
    DATA_COLLECTOR.mirrorWrite(
      'INSERT INTO trade_events (trade_id, event, payload_json, created_at) VALUES ($1, $2, $3, $4)',
      [tradeId, event, payload === undefined ? null : JSON.stringify(payload), createdAt]
    );
  }

  /** Insert the decision + (optionally) the fill. Returns the ledger id. */
  public recordDecision(input: TradeRecordInput): string {
    this.init();
    const id = newId();
    const createdAt = nowSec();
    const ctx = input.context ?? {};
    const row = {
      id,
      mode: input.mode,
      account: input.account ?? null,
      contract_id: input.contractId ?? null,
      symbol: input.symbol,
      direction: input.direction ?? null,
      barrier: input.barrier ?? null,
      barrier_level: input.barrierLevel ?? null,
      duration_sec: input.durationSec ?? null,
      stake: input.stake,
      ask: input.ask ?? null,
      payout: input.payout ?? null,
      yield_pct: input.yieldPct ?? null,
      break_even: input.breakEven ?? null,
      fpt_prob: input.fptProb ?? null,
      posterior_prob: input.posteriorProb ?? null,
      blended_prob: input.blendedProb ?? null,
      ev: input.ev ?? null,
      kelly: input.kelly ?? null,
      council_verdict: input.councilVerdict ?? null,
      council_approvals: input.councilApprovals ?? null,
      council_vetoes: input.councilVetoes ?? null,
      learning_verdict: ctx.agent?.verdict ?? null,
      learning_prob: ctx.agent?.pWin ?? null,
      learning_confidence: ctx.agent?.confidence ?? null,
      agent_version: ctx.agent?.modelVersion ?? null,
      arm_key: input.armKey ?? null,
      window_id: input.windowId ?? ctx.windowId ?? null,
      entry_elapsed: input.entryElapsedSec ?? ctx.entryElapsedSec ?? null,
      context_json: JSON.stringify(ctx),
      status: input.status ?? 'open',
      outcome: null,
      buy_price: null,
      sell_price: null,
      profit: null,
      settlement_source: null,
      opened_at: input.status === 'blocked' ? null : createdAt,
      closed_at: null,
      learned_at: null,
      created_at: createdAt,
    };
    const cols = Object.keys(row);
    this.db
      .prepare(
        `INSERT INTO trades (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
      )
      .run(...(Object.values(row) as (string | number | null)[]));
    this.mirrorTrade(row);
    this.logEvent(id, input.status === 'blocked' ? 'BLOCKED' : 'DECIDED', {
      mode: input.mode,
      contractId: input.contractId ?? null,
      councilVerdict: input.councilVerdict ?? null,
      learningVerdict: ctx.agent?.verdict ?? null,
    });
    return id;
  }

  /** Attach the actual Deriv/virtual contract id to a decision row. */
  public attachContract(id: string, contractId: string): void {
    this.init();
    this.db.prepare('UPDATE trades SET contract_id = ?, status = ? WHERE id = ?').run(contractId, 'open', id);
    DATA_COLLECTOR.mirrorWrite('UPDATE trades SET contract_id = $1, status = $2 WHERE id = $3', [
      contractId,
      'open',
      id,
    ]);
    this.logEvent(id, 'BOUGHT', { contractId });
  }

  public findByContract(mode: TradeMode, contractId: string): TradeRow | null {
    this.init();
    const row = this.db
      .prepare('SELECT * FROM trades WHERE mode = ? AND contract_id = ?')
      .get(mode, contractId) as TradeRow | undefined;
    return row ?? null;
  }

  /**
   * Close a trade exactly once. Returns the closed row (null when it was already
   * closed, which keeps the learning pipeline idempotent).
   */
  public close(input: {
    mode: TradeMode;
    contractId: string;
    buyPrice?: number | null;
    sellPrice: number;
    profit: number;
    source: string;
    closedAt?: number;
  }): TradeRow | null {
    this.init();
    const existing = this.findByContract(input.mode, input.contractId);
    if (!existing) {
      return this.insertExternalSettlement(input);
    }
    if (existing.status === 'closed') return null;

    const closedAt = input.closedAt ?? nowSec();
    const outcome = computeOutcome(input.profit);
    this.db
      .prepare(
        `UPDATE trades SET status = 'closed', outcome = ?, buy_price = COALESCE(?, buy_price),
         sell_price = ?, profit = ?, settlement_source = ?, closed_at = ? WHERE id = ? AND status != 'closed'`
      )
      .run(outcome, input.buyPrice ?? null, input.sellPrice, input.profit, input.source, closedAt, existing.id);
    DATA_COLLECTOR.mirrorWrite(
      `UPDATE trades SET status = 'closed', outcome = $1, buy_price = COALESCE($2, buy_price),
       sell_price = $3, profit = $4, settlement_source = $5, closed_at = $6
       WHERE id = $7 AND status != 'closed'`,
      [
        outcome,
        input.buyPrice ?? null,
        input.sellPrice,
        input.profit,
        input.source,
        closedAt,
        existing.id,
      ]
    );
    this.logEvent(existing.id, 'SETTLED', { profit: input.profit, outcome, source: input.source });
    return this.getById(existing.id);
  }

  /** Contracts executed outside the app (manual Deriv trades) still get a row. */
  private insertExternalSettlement(input: {
    mode: TradeMode;
    contractId: string;
    buyPrice?: number | null;
    sellPrice: number;
    profit: number;
    source: string;
    closedAt?: number;
  }): TradeRow | null {
    const id = newId();
    const closedAt = input.closedAt ?? nowSec();
    const outcome = computeOutcome(input.profit);
    const stake = Number(input.buyPrice ?? 0) || Math.max(0.35, Number(input.sellPrice ?? 0) - input.profit);
    const row = {
      id,
      mode: input.mode,
      account: null,
      contract_id: input.contractId,
      symbol: 'UNKNOWN',
      direction: null,
      barrier: null,
      barrier_level: null,
      duration_sec: null,
      stake,
      ask: input.buyPrice ?? null,
      payout: null,
      yield_pct: null,
      break_even: null,
      fpt_prob: null,
      posterior_prob: null,
      blended_prob: null,
      ev: null,
      kelly: null,
      council_verdict: null,
      council_approvals: null,
      council_vetoes: null,
      learning_verdict: null,
      learning_prob: null,
      learning_confidence: null,
      agent_version: null,
      arm_key: null,
      window_id: null,
      entry_elapsed: null,
      context_json: JSON.stringify({ external: true, note: 'Settled on Deriv outside the app' }),
      status: 'closed',
      outcome,
      buy_price: input.buyPrice ?? null,
      sell_price: input.sellPrice,
      profit: input.profit,
      settlement_source: input.source,
      opened_at: null,
      closed_at: closedAt,
      learned_at: null,
      created_at: closedAt,
    };
    const cols = Object.keys(row);
    this.db
      .prepare(`INSERT OR IGNORE INTO trades (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
      .run(...(Object.values(row) as (string | number | null)[]));
    this.mirrorTrade(row);
    this.logEvent(id, 'EXTERNAL_SETTLEMENT', { contractId: input.contractId });
    return this.getById(id);
  }

  public getById(id: string): TradeRow | null {
    this.init();
    const row = this.db.prepare('SELECT * FROM trades WHERE id = ?').get(id) as TradeRow | undefined;
    return row ?? null;
  }

  /**
   * Paper contracts live in memory; after a restart they cannot settle truthfully,
   * so they are closed as void (no outcome, nothing learned) rather than guessed.
   */
  public abandonStaleShadowTrades(): number {
    this.init();
    const now = nowSec();
    const result = this.db
      .prepare(
        `UPDATE trades SET status = 'closed', outcome = 'void', settlement_source = 'server-restart',
         closed_at = ?, learned_at = ? WHERE mode = 'shadow' AND status = 'open'`
      )
      .run(now, now);
    DATA_COLLECTOR.mirrorWrite(
      `UPDATE trades SET status = 'closed', outcome = 'void', settlement_source = 'server-restart',
       closed_at = $1, learned_at = $1 WHERE mode = 'shadow' AND status = 'open'`,
      [now]
    );
    return Number((result as { changes?: number }).changes ?? 0);
  }

  public markLearned(id: string): void {
    this.init();
    const at = nowSec();
    this.db.prepare('UPDATE trades SET learned_at = ? WHERE id = ?').run(at, id);
    DATA_COLLECTOR.mirrorWrite('UPDATE trades SET learned_at = $1 WHERE id = $2', [at, id]);
    this.logEvent(id, 'LEARNED', null);
  }

  public getRecent(limit = 50, mode?: TradeMode): TradeRow[] {
    this.init();
    const rows = mode
      ? this.db.prepare('SELECT * FROM trades WHERE mode = ? ORDER BY created_at DESC LIMIT ?').all(mode, limit)
      : this.db.prepare('SELECT * FROM trades ORDER BY created_at DESC LIMIT ?').all(limit);
    return rows as TradeRow[];
  }

  /** Closed trades the learning pipeline has not consumed yet, oldest first. */
  public getUnlearnedClosed(limit = 200): TradeRow[] {
    const { sql, params } = learningMarketFilter();
    this.init();
    return this.db
      .prepare(
        `SELECT * FROM trades WHERE status = 'closed' AND learned_at IS NULL AND outcome IN ('win', 'loss') ${sql}
         ORDER BY closed_at ASC LIMIT ?`
      )
      .all(...params, limit) as TradeRow[];
  }

  public getStats(): {
    total: number;
    live: number;
    shadow: number;
    open: number;
    closed: number;
    wins: number;
    losses: number;
    liveProfit: number;
    shadowProfit: number;
    liveWinRate: number;
    shadowWinRate: number;
  } {
    this.init();
    const row = this.db
      .prepare(
        `SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN mode = 'live' THEN 1 ELSE 0 END) AS live,
          SUM(CASE WHEN mode = 'shadow' THEN 1 ELSE 0 END) AS shadow,
          SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open_count,
          SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END) AS closed_count,
          SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END) AS wins,
          SUM(CASE WHEN outcome = 'loss' THEN 1 ELSE 0 END) AS losses,
          COALESCE(SUM(CASE WHEN mode = 'live' AND outcome IS NOT NULL THEN profit ELSE 0 END), 0) AS live_profit,
          COALESCE(SUM(CASE WHEN mode = 'shadow' AND outcome IS NOT NULL THEN profit ELSE 0 END), 0) AS shadow_profit,
          COALESCE(SUM(CASE WHEN mode = 'live' AND outcome IN ('win','loss') THEN 1 ELSE 0 END), 0) AS live_settled,
          COALESCE(SUM(CASE WHEN mode = 'live' AND outcome = 'win' THEN 1 ELSE 0 END), 0) AS live_wins,
          COALESCE(SUM(CASE WHEN mode = 'shadow' AND outcome IN ('win','loss') THEN 1 ELSE 0 END), 0) AS shadow_settled,
          COALESCE(SUM(CASE WHEN mode = 'shadow' AND outcome = 'win' THEN 1 ELSE 0 END), 0) AS shadow_wins
        FROM trades`
      )
      .get() as Record<string, number>;
    const num = (v: unknown) => Number(v ?? 0);
    const liveSettled = num(row.live_settled);
    const shadowSettled = num(row.shadow_settled);
    return {
      total: num(row.total),
      live: num(row.live),
      shadow: num(row.shadow),
      open: num(row.open_count),
      closed: num(row.closed_count),
      wins: num(row.wins),
      losses: num(row.losses),
      liveProfit: Number(num(row.live_profit).toFixed(2)),
      shadowProfit: Number(num(row.shadow_profit).toFixed(2)),
      liveWinRate: liveSettled > 0 ? Number((num(row.live_wins) / liveSettled).toFixed(4)) : 0,
      shadowWinRate: shadowSettled > 0 ? Number((num(row.shadow_wins) / shadowSettled).toFixed(4)) : 0,
    };
  }

  /** Per-symbol shadow win rate, used as a prior feature for the learning agent. */
  public getSymbolPrior(
    symbol: string,
    mode: TradeMode = 'shadow',
    excludeTradeId?: string
  ): { winRate: number; samples: number } {
    this.init();
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END), 0) AS wins
         FROM trades WHERE mode = ? AND symbol = ? AND outcome IN ('win','loss') AND id != ?`
      )
      .get(mode, symbol, excludeTradeId ?? '') as { n: number; wins: number };
    const n = Number(row?.n ?? 0);
    return { winRate: n > 0 ? Number(row.wins) / n : 0.5, samples: n };
  }

  /** Record a decision that was intentionally not executed (agent/council/cap block). */
  public recordBlocked(input: TradeRecordInput & { reason: string }): string {
    return this.recordDecision({
      ...input,
      status: 'blocked',
      context: { ...(input.context ?? {}), extra: { ...(input.context?.extra ?? {}), blockReason: input.reason } },
    });
  }
}

export const TRADE_LEDGER = new TradeLedger();
