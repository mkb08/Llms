import { learningMarketFilter } from './marketPolicy.ts';
import crypto from 'node:crypto';
import { DATA_COLLECTOR } from './dataCollector.ts';
import { TRADE_LEDGER, type TradeRow } from './tradeLedger.ts';
import { sqliteScope, writeAccount } from './accountScope.ts';

/**
 * Way 7 — Lesson artifacts + curated research ingestion (provenance & falsification).
 *
 * After every closed trade the system writes a structured lesson
 * `{condition, action, expected_effect, support, effect_size, confidence}`.
 * Rolling lessons aggregate many trades so a single outlier cannot create a rule.
 *
 * Internet material is only accepted from an allowlist, is stored with URL,
 * publisher, timestamp and excerpt, and enters as an UNVERIFIED hypothesis. It
 * never becomes a model input until the matrix lab validates it.
 */

export interface LessonArtifact {
  id: string;
  account?: string;
  kind: 'trade' | 'rolling' | 'research' | 'agent';
  condition: Record<string, unknown>;
  action: string;
  expectedEffect: number;
  support: number;
  effectSize: number;
  confidence: number;
  evidence: Record<string, unknown>;
  source: string;
  status: 'open' | 'validated' | 'rejected';
  createdAt: number;
}

export interface ResearchSource {
  id: string;
  url: string;
  title: string;
  publisher: string;
  excerpt: string;
  fetchedAt: number;
  status: 'unverified' | 'validated' | 'rejected';
  claimsJson: string;
}

const DEFAULT_ALLOWLIST = [
  'deriv.com',
  'developers.deriv.com',
  'api.deriv.com',
  'investopedia.com',
  'wikipedia.org',
];

function allowlist(): string[] {
  const env = (process.env.LEARNING_RESEARCH_ALLOWLIST || '').trim();
  if (!env) return DEFAULT_ALLOWLIST;
  return env
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function hostAllowed(host: string): boolean {
  const h = host.toLowerCase();
  return allowlist().some((domain) => h === domain || h.endsWith(`.${domain}`));
}

function stripHtml(html: string): { title: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = (titleMatch?.[1] ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
  return { title, text };
}

function lessonId(condition: string, action: string): string {
  return `ls_${crypto.createHash('sha1').update(`${condition}::${action}`).digest('hex').slice(0, 16)}`;
}

export class LessonStore {
  private initialized = false;
  private researchLog: number[] = [];

  public init(): void {
    if (this.initialized) return;
    DATA_COLLECTOR.getDb().exec(`
      CREATE TABLE IF NOT EXISTS lesson_artifacts (
        account TEXT NOT NULL DEFAULT '__system__',
        id TEXT NOT NULL,
        kind TEXT NOT NULL,
        condition_json TEXT NOT NULL,
        action TEXT NOT NULL,
        expected_effect REAL NOT NULL,
        support_n INTEGER NOT NULL,
        effect_size REAL NOT NULL,
        confidence REAL NOT NULL,
        evidence_json TEXT,
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at REAL NOT NULL,
        PRIMARY KEY (account, id)
      );
      CREATE TABLE IF NOT EXISTS research_sources (
        account TEXT NOT NULL DEFAULT '__system__',
        id TEXT NOT NULL,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        publisher TEXT NOT NULL,
        excerpt TEXT NOT NULL,
        fetched_at REAL NOT NULL,
        status TEXT NOT NULL,
        claims_json TEXT,
        PRIMARY KEY (account, id)
      );
    `);
    this.initialized = true;
  }

  public async initPostgres(): Promise<void> {
    const pool = DATA_COLLECTOR.getPgPoolIfReady();
    if (!pool) return;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS lesson_artifacts (
        account TEXT NOT NULL DEFAULT '__system__',
        id TEXT NOT NULL,
        kind TEXT NOT NULL,
        condition_json TEXT NOT NULL,
        action TEXT NOT NULL,
        expected_effect DOUBLE PRECISION NOT NULL,
        support_n INTEGER NOT NULL,
        effect_size DOUBLE PRECISION NOT NULL,
        confidence DOUBLE PRECISION NOT NULL,
        evidence_json TEXT,
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at DOUBLE PRECISION NOT NULL,
        PRIMARY KEY (account, id)
      );
      CREATE TABLE IF NOT EXISTS research_sources (
        account TEXT NOT NULL DEFAULT '__system__',
        id TEXT NOT NULL,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        publisher TEXT NOT NULL,
        excerpt TEXT NOT NULL,
        fetched_at DOUBLE PRECISION NOT NULL,
        status TEXT NOT NULL,
        claims_json TEXT,
        PRIMARY KEY (account, id)
      );
    `);
  }

  private upsertLesson(lesson: LessonArtifact): void {
    const account = writeAccount();
    DATA_COLLECTOR.getDb()
      .prepare(
        `INSERT INTO lesson_artifacts (
           account, id, kind, condition_json, action, expected_effect, support_n, effect_size,
           confidence, evidence_json, source, status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account, id) DO UPDATE SET
           kind = excluded.kind,
           expected_effect = excluded.expected_effect,
           support_n = excluded.support_n,
           effect_size = excluded.effect_size,
           confidence = excluded.confidence,
           evidence_json = excluded.evidence_json,
           status = excluded.status`
      )
      .run(
        account,
        lesson.id,
        lesson.kind,
        JSON.stringify(lesson.condition),
        lesson.action,
        lesson.expectedEffect,
        lesson.support,
        lesson.effectSize,
        lesson.confidence,
        JSON.stringify(lesson.evidence),
        lesson.source,
        lesson.status,
        lesson.createdAt
      );
    DATA_COLLECTOR.mirrorWrite(
      `INSERT INTO lesson_artifacts (
         account, id, kind, condition_json, action, expected_effect, support_n, effect_size,
         confidence, evidence_json, source, status, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (account, id) DO UPDATE SET
         kind = EXCLUDED.kind,
         expected_effect = EXCLUDED.expected_effect,
         support_n = EXCLUDED.support_n,
         effect_size = EXCLUDED.effect_size,
         confidence = EXCLUDED.confidence,
         evidence_json = EXCLUDED.evidence_json,
         status = EXCLUDED.status`,
      [
        account,
        lesson.id,
        lesson.kind,
        JSON.stringify(lesson.condition),
        lesson.action,
        lesson.expectedEffect,
        lesson.support,
        lesson.effectSize,
        lesson.confidence,
        JSON.stringify(lesson.evidence),
        lesson.source,
        lesson.status,
        lesson.createdAt,
      ]
    );
  }

  /** One structured lesson per closed trade — the per-trade "why" record. */
  public generateFromTrade(trade: TradeRow): LessonArtifact {
    this.init();
    const num = (v: unknown, f = 0) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : f;
    };
    let ctx: Record<string, unknown> = {};
    try {
      ctx = trade.context_json ? (JSON.parse(String(trade.context_json)) as Record<string, unknown>) : {};
    } catch {
      ctx = {};
    }
    const breakEven = num(trade.break_even, 0.7);
    const volRatio = num(ctx.volRatio, 1);
    const entryElapsed = num(ctx.entryElapsedSec ?? trade.entry_elapsed, 180);
    const profit = num(trade.profit, 0);
    const stake = Math.max(0.01, num(trade.stake, 1));
    const realizedReturn = profit / stake;
    const condition = {
      symbol: trade.symbol,
      mode: trade.mode,
      direction: trade.direction ?? 'UNKNOWN',
      barrierBand: trade.barrier ?? 'UNKNOWN',
      regime: volRatio < 0.85 ? 'COMPRESSED' : volRatio <= 1.25 ? 'NORMAL' : 'EXPANDING',
      phase:
        entryElapsed < 60
          ? 'OPEN_5M'
          : entryElapsed < 120
            ? 'BUILD_5M'
            : entryElapsed < 180
              ? 'EARLY'
              : entryElapsed < 240
                ? 'MID'
                : 'ULTRA',
    };
    const action = `${trade.outcome === 'win' ? 'REPEAT' : 'AVOID'} entry ${trade.barrier ?? ''} ${num(trade.duration_sec, 120)}s`;
    const lesson: LessonArtifact = {
      id: lessonId(JSON.stringify(condition), action),
      account: writeAccount(),
      kind: 'trade',
      condition,
      action,
      expectedEffect: Number(realizedReturn.toFixed(4)),
      support: 1,
      effectSize: Number((realizedReturn - (1 - breakEven)).toFixed(4)),
      confidence: 0.2,
      evidence: {
        tradeId: trade.id,
        contractId: trade.contract_id,
        stake,
        profit,
        breakEven,
        armKey: trade.arm_key,
        agentVerdict: trade.learning_verdict,
        agentProb: trade.learning_prob,
      },
      source: `trade:${trade.id}`,
      status: 'open',
      createdAt: Date.now() / 1000,
    };
    this.upsertLesson(lesson);
    return lesson;
  }

  /** Aggregate many trades into durable rules (support-weighted, no single-trade rules). */
  public buildRollingLessons(): LessonArtifact[] {
    this.init();
    const { sql, params } = learningMarketFilter();
    const scope = sqliteScope();
    const rows = DATA_COLLECTOR.getDb()
      .prepare(
        `SELECT symbol, direction, break_even, profit, stake, context_json, outcome
         FROM trades WHERE status = 'closed' AND outcome IN ('win','loss') ${sql}${scope.sql}
         ORDER BY closed_at DESC LIMIT 400`
      )
      .all(...params, ...scope.params) as {
      symbol: string;
      direction: string | null;
      break_even: number | null;
      profit: number;
      stake: number;
      context_json: string | null;
      outcome: string;
    }[];

    type Agg = { symbol: string; regime: string; phase: string; direction: string; n: number; wins: number; beSum: number; pnl: number };
    const groups = new Map<string, Agg>();
    for (const row of rows) {
      let ctx: Record<string, unknown> = {};
      try {
        ctx = row.context_json ? (JSON.parse(row.context_json) as Record<string, unknown>) : {};
      } catch {
        ctx = {};
      }
      const volRatio = Number(ctx.volRatio ?? 1);
      const entryElapsed = Number(ctx.entryElapsedSec ?? 180);
      const regime = volRatio < 0.85 ? 'COMPRESSED' : volRatio <= 1.25 ? 'NORMAL' : 'EXPANDING';
      const phase =
        entryElapsed < 60
          ? 'OPEN_5M'
          : entryElapsed < 120
            ? 'BUILD_5M'
            : entryElapsed < 180
              ? 'EARLY'
              : entryElapsed < 240
                ? 'MID'
                : 'ULTRA';
      const direction = String(row.direction ?? 'UNKNOWN');
      const key = `${row.symbol}|${regime}|${phase}|${direction}`;
      const agg = groups.get(key) ?? { symbol: row.symbol, regime, phase, direction, n: 0, wins: 0, beSum: 0, pnl: 0 };
      agg.n += 1;
      agg.wins += row.outcome === 'win' ? 1 : 0;
      agg.beSum += Number(row.break_even ?? 0.7);
      agg.pnl += Number(row.profit ?? 0);
      groups.set(key, agg);
    }

    const lessons: LessonArtifact[] = [];
    for (const agg of groups.values()) {
      if (agg.n < 12) continue;
      const winRate = agg.wins / agg.n;
      const breakEven = agg.beSum / agg.n;
      const effect = winRate - breakEven;
      if (Math.abs(effect) < 0.05) continue;
      const condition = { symbol: agg.symbol, regime: agg.regime, phase: agg.phase, direction: agg.direction };
      const action = effect > 0 ? 'FAVOR this regime/direction' : 'AVOID this regime/direction';
      const lesson: LessonArtifact = {
        id: lessonId(JSON.stringify(condition), action),
        kind: 'rolling',
        condition,
        action,
        expectedEffect: Number(effect.toFixed(4)),
        support: agg.n,
        effectSize: Number((effect * Math.sqrt(agg.n)).toFixed(4)),
        confidence: Number(Math.min(0.95, 0.4 + Math.sqrt(agg.n) / 12).toFixed(4)),
        evidence: {
          winRate: Number(winRate.toFixed(4)),
          breakEven: Number(breakEven.toFixed(4)),
          pnl: Number(agg.pnl.toFixed(2)),
        },
        source: 'rolling-aggregate',
        status: 'open',
        createdAt: Date.now() / 1000,
      };
      this.upsertLesson(lesson);
      lessons.push(lesson);
    }
    return lessons;
  }

  public getRecent(limit = 25): LessonArtifact[] {
    this.init();
    const scope = sqliteScope();
    const rows = DATA_COLLECTOR.getDb()
      .prepare(`SELECT * FROM lesson_artifacts WHERE 1 = 1${scope.sql} ORDER BY created_at DESC LIMIT ?`)
      .all(...scope.params, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      account: String(r.account),
      kind: String(r.kind) as LessonArtifact['kind'],
      condition: JSON.parse(String(r.condition_json)) as Record<string, unknown>,
      action: String(r.action),
      expectedEffect: Number(r.expected_effect),
      support: Number(r.support_n),
      effectSize: Number(r.effect_size),
      confidence: Number(r.confidence),
      evidence: r.evidence_json ? (JSON.parse(String(r.evidence_json)) as Record<string, unknown>) : {},
      source: String(r.source),
      status: String(r.status) as LessonArtifact['status'],
      createdAt: Number(r.created_at),
    }));
  }

  public getCounts(): { lessons: number; research: number } {
    this.init();
    const db = DATA_COLLECTOR.getDb();
    const scope = sqliteScope();
    const l = (
      db.prepare(`SELECT COUNT(*) AS c FROM lesson_artifacts WHERE 1 = 1${scope.sql}`).get(...scope.params) as { c: number }
    ).c;
    const r = (
      db.prepare(`SELECT COUNT(*) AS c FROM research_sources WHERE 1 = 1${scope.sql}`).get(...scope.params) as { c: number }
    ).c;
    return { lessons: Number(l), research: Number(r) };
  }

  /** Curated internet ingestion: allowlist-only, stored with provenance, never auto-trusted. */
  public async ingestUrl(rawUrl: string): Promise<ResearchSource> {
    this.init();
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new Error('Invalid URL.');
    }
    if (url.protocol !== 'https:') throw new Error('Only https:// sources are accepted.');
    if (!hostAllowed(url.hostname)) {
      throw new Error(
        `Source ${url.hostname} is not on the curated allowlist (${allowlist().join(', ')}). Add it via LEARNING_RESEARCH_ALLOWLIST after review.`
      );
    }
    const now = Date.now();
    this.researchLog = this.researchLog.filter((t) => now - t < 3600_000);
    if (this.researchLog.length >= 10) {
      throw new Error('Research ingestion rate limit reached (10 sources/hour).');
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12_000);
    let html = '';
    try {
      const res = await fetch(url.toString(), {
        signal: controller.signal,
        headers: { 'User-Agent': 'NotouchSyndicateLearningBot/1.0 (+research; contact: operator)' },
      });
      if (!res.ok) throw new Error(`Source responded HTTP ${res.status}.`);
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('text/html') && !contentType.includes('text/plain')) {
        throw new Error(`Unsupported content type: ${contentType || 'unknown'}.`);
      }
      const raw = await res.text();
      html = raw.slice(0, 400_000);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith('Source ') || message.startsWith('Unsupported')) throw err;
      throw new Error(`Could not fetch the source (${message}). Check outbound network access on the server.`);
    } finally {
      clearTimeout(timeout);
    }
    this.researchLog.push(now);

    const parsed = contentTypeIsHtml(html) ? stripHtml(html) : { title: url.pathname, text: html.replace(/\s+/g, ' ') };
    const excerpt = parsed.text.slice(0, 4000);
    const id = `rs_${crypto.createHash('sha1').update(url.toString()).digest('hex').slice(0, 16)}`;
    const claims = extractClaims(excerpt);
    const source: ResearchSource = {
      id,
      url: url.toString(),
      title: parsed.title || url.hostname,
      publisher: url.hostname,
      excerpt,
      fetchedAt: now / 1000,
      status: 'unverified',
      claimsJson: JSON.stringify(claims),
    };
    const account = writeAccount();
    DATA_COLLECTOR.getDb()
      .prepare(
        `INSERT INTO research_sources (account, id, url, title, publisher, excerpt, fetched_at, status, claims_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account, id) DO UPDATE SET
           title = excluded.title, excerpt = excluded.excerpt, fetched_at = excluded.fetched_at, claims_json = excluded.claims_json`
      )
      .run(account, source.id, source.url, source.title, source.publisher, source.excerpt, source.fetchedAt, source.status, source.claimsJson);
    DATA_COLLECTOR.mirrorWrite(
      `INSERT INTO research_sources (account, id, url, title, publisher, excerpt, fetched_at, status, claims_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (account, id) DO UPDATE SET
         title = EXCLUDED.title, excerpt = EXCLUDED.excerpt, fetched_at = EXCLUDED.fetched_at, claims_json = EXCLUDED.claims_json`,
      [account, source.id, source.url, source.title, source.publisher, source.excerpt, source.fetchedAt, source.status, source.claimsJson]
    );

    this.upsertLesson({
      id: lessonId(`research:${source.id}`, 'RESEARCH_HYPOTHESIS'),
      kind: 'research',
      condition: { source: source.publisher, url: source.url, title: source.title },
      action: 'RESEARCH_HYPOTHESIS',
      expectedEffect: 0,
      support: 0,
      effectSize: 0,
      confidence: 0,
      evidence: { claims, status: 'unverified', note: 'Must be validated by the matrix lab before use' },
      source: `research:${source.id}`,
      status: 'open',
      createdAt: now / 1000,
    });
    return source;
  }

  public getResearch(limit = 15): ResearchSource[] {
    this.init();
    const scope = sqliteScope();
    const rows = DATA_COLLECTOR.getDb()
      .prepare(`SELECT * FROM research_sources WHERE 1 = 1${scope.sql} ORDER BY fetched_at DESC LIMIT ?`)
      .all(...scope.params, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      url: String(r.url),
      title: String(r.title),
      publisher: String(r.publisher),
      excerpt: String(r.excerpt),
      fetchedAt: Number(r.fetched_at),
      status: String(r.status) as ResearchSource['status'],
      claimsJson: String(r.claims_json ?? '[]'),
    }));
  }

  public setResearchStatus(id: string, status: ResearchSource['status']): void {
    this.init();
    const account = writeAccount();
    DATA_COLLECTOR.getDb()
      .prepare('UPDATE research_sources SET status = ? WHERE id = ? AND account = ?')
      .run(status, id, account);
    DATA_COLLECTOR.mirrorWrite('UPDATE research_sources SET status = $1 WHERE id = $2 AND account = $3', [
      status,
      id,
      account,
    ]);
  }

  public getAllowlist(): string[] {
    return allowlist();
  }
}

function contentTypeIsHtml(body: string): boolean {
  return /<html|<body|<div|<p[\s>]/i.test(body.slice(0, 2000));
}

/** Rule-based claim extraction — no LLM, fully auditable. */
export function extractClaims(text: string): { keyword: string; sentence: string }[] {
  const keywords = ['barrier', 'volatility', 'notouch', 'no touch', 'payout', 'win rate', 'risk', 'strategy'];
  const sentences = text.split(/(?<=[.!?])\s+/);
  const claims: { keyword: string; sentence: string }[] = [];
  for (const sentence of sentences) {
    const lower = sentence.toLowerCase();
    for (const keyword of keywords) {
      if (lower.includes(keyword) && sentence.length > 30 && sentence.length < 320) {
        claims.push({ keyword, sentence: sentence.trim() });
        break;
      }
    }
    if (claims.length >= 8) break;
  }
  return claims;
}

export const LESSON_STORE = new LessonStore();
