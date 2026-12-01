import { DATA_COLLECTOR } from './dataCollector.ts';
import { currentAccount, sqliteScope, writeAccount } from './accountScope.ts';

/**
 * Way 10 — Pattern / digit / sequence intelligence lab (falsification-first).
 *
 * Deriv synthetic indices are pseudo-random, so a digit bias is expected to be
 * ~zero. This lab measures it honestly (chi-square with multiple-testing awareness),
 * measures direction/run persistence (Wald–Wolfowitz runs test, Markov transitions),
 * and only surfaces a "candidate" edge — never a live one. Anything it finds is
 * re-tested in the matrix lab before it can influence a decision.
 */

export interface PatternRow {
  account?: string;
  symbol: string;
  bucket: string;
  statKey: string;
  value: number;
  samples: number;
  chiSquare: number | null;
  pValue: number | null;
  verdict: 'NO_EDGE' | 'CANDIDATE' | 'CONFIRMED';
  updatedAt: number;
}

function erf(x: number): number {
  const sign = x >= 0 ? 1 : -1;
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) *
      Math.exp(-a * a);
  return sign * y;
}

function normCdf(x: number): number {
  return 0.5 * (1 + erf(x / Math.SQRT2));
}

/** Wilson–Hilferty chi-square tail approximation. */
export function chiSquarePValue(chi2: number, df: number): number {
  if (df <= 0 || !Number.isFinite(chi2) || chi2 < 0) return 1;
  const k = df;
  const z = (Math.cbrt(chi2 / k) - (1 - 2 / (9 * k))) / Math.sqrt(2 / (9 * k));
  return Math.max(0, Math.min(1, 1 - normCdf(z)));
}

/** Wald–Wolfowitz runs test on the sign sequence; returns two-sided p-value. */
export function runsTestPValue(ups: number, downs: number, runs: number): number {
  const n = ups + downs;
  if (n < 20 || ups === 0 || downs === 0) return 1;
  const expected = (2 * ups * downs) / n + 1;
  const variance = (2 * ups * downs * (2 * ups * downs - n)) / (n * n * (n - 1));
  if (variance <= 0) return 1;
  const z = (runs - expected) / Math.sqrt(variance);
  return Math.max(0, Math.min(1, 2 * (1 - normCdf(Math.abs(z)))));
}

export class PatternLab {
  private initialized = false;
  private lastAnalysis: { symbol: string; windowId: number; samples: number; at: number } | null = null;

  public init(): void {
    if (this.initialized) return;
    DATA_COLLECTOR.getDb().exec(`
      CREATE TABLE IF NOT EXISTS pattern_stats (
        account TEXT NOT NULL DEFAULT '__system__',
        symbol TEXT NOT NULL,
        bucket TEXT NOT NULL,
        stat_key TEXT NOT NULL,
        value REAL NOT NULL,
        samples INTEGER NOT NULL,
        chi_square REAL,
        p_value REAL,
        verdict TEXT NOT NULL,
        updated_at REAL NOT NULL,
        PRIMARY KEY (account, symbol, bucket, stat_key)
      );
    `);
    this.initialized = true;
  }

  public async initPostgres(): Promise<void> {
    const pool = DATA_COLLECTOR.getPgPoolIfReady();
    if (!pool) return;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS pattern_stats (
        account TEXT NOT NULL DEFAULT '__system__',
        symbol TEXT NOT NULL,
        bucket TEXT NOT NULL,
        stat_key TEXT NOT NULL,
        value DOUBLE PRECISION NOT NULL,
        samples INTEGER NOT NULL,
        chi_square DOUBLE PRECISION,
        p_value DOUBLE PRECISION,
        verdict TEXT NOT NULL,
        updated_at DOUBLE PRECISION NOT NULL,
        PRIMARY KEY (account, symbol, bucket, stat_key)
      );
    `);
  }

  private save(row: PatternRow): void {
    const account = writeAccount();
    DATA_COLLECTOR.getDb()
      .prepare(
        `INSERT INTO pattern_stats (account, symbol, bucket, stat_key, value, samples, chi_square, p_value, verdict, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account, symbol, bucket, stat_key) DO UPDATE SET
           value = excluded.value,
           samples = excluded.samples,
           chi_square = excluded.chi_square,
           p_value = excluded.p_value,
           verdict = excluded.verdict,
           updated_at = excluded.updated_at`
      )
      .run(account, row.symbol, row.bucket, row.statKey, row.value, row.samples, row.chiSquare, row.pValue, row.verdict, row.updatedAt);
    DATA_COLLECTOR.mirrorWrite(
      `INSERT INTO pattern_stats (account, symbol, bucket, stat_key, value, samples, chi_square, p_value, verdict, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (account, symbol, bucket, stat_key) DO UPDATE SET
         value = EXCLUDED.value,
         samples = EXCLUDED.samples,
         chi_square = EXCLUDED.chi_square,
         p_value = EXCLUDED.p_value,
         verdict = EXCLUDED.verdict,
         updated_at = EXCLUDED.updated_at`,
      [account, row.symbol, row.bucket, row.statKey, row.value, row.samples, row.chiSquare, row.pValue, row.verdict, row.updatedAt]
    );
  }

  /** Latest measurement for one statistic: the account's own, else the inherited system one. */
  private readStat(
    symbol: string,
    bucket: string,
    statKey: string
  ): { value: number; samples: number; verdict: string; p_value: number | null } | null {
    const scope = sqliteScope();
    const row = DATA_COLLECTOR.getDb()
      .prepare(
        `SELECT value, samples, verdict, p_value FROM pattern_stats
         WHERE symbol = ? AND bucket = ? AND stat_key = ?${scope.sql}
         ORDER BY (account = ?) DESC, updated_at DESC LIMIT 1`
      )
      .get(symbol, bucket, statKey, ...scope.params, currentAccount()) as
      | { value: number; samples: number; verdict: string; p_value: number | null }
      | undefined;
    return row ?? null;
  }

  public analyzeWindow(windowId: number, symbol: string): PatternRow[] {
    this.init();
    const rows = DATA_COLLECTOR.getTicksForWindow(windowId, symbol);
    const quotes = rows.map((r) => Number(r.quote)).filter((q) => Number.isFinite(q) && q > 0);
    if (quotes.length < 30) return [];

    const updatedAt = Date.now() / 1000;
    const out: PatternRow[] = [];

    // 1) Last-digit distribution (falsification of the "digit strategy" myth)
    const digits = new Array(10).fill(0) as number[];
    for (const q of quotes) {
      const str = q.toFixed(4);
      const lastDigit = Number(str[str.length - 1]);
      if (Number.isFinite(lastDigit)) digits[lastDigit] += 1;
    }
    const n = digits.reduce((a, b) => a + b, 0);
    const expected = n / 10;
    const chi2 = digits.reduce((sum, o) => sum + (o - expected) ** 2 / Math.max(1e-9, expected), 0);
    const digitP = chiSquarePValue(chi2, 9);
    // Multiple-testing aware: 6 deep symbols x 10 digits cells ≈ 60 tests; require p < 0.01/60.
    const digitVerdict: PatternRow['verdict'] = digitP < 0.01 / 60 ? 'CANDIDATE' : 'NO_EDGE';
    const maxDeviation = Math.max(...digits.map((d) => Math.abs(d / Math.max(1, n) - 0.1)));
    const digitRow: PatternRow = {
      symbol,
      bucket: 'digit',
      statKey: 'last_digit_uniformity',
      value: Number(maxDeviation.toFixed(4)),
      samples: n,
      chiSquare: Number(chi2.toFixed(3)),
      pValue: Number(digitP.toFixed(6)),
      verdict: digitVerdict,
      updatedAt,
    };
    this.save(digitRow);
    out.push(digitRow);

    // 2) Direction persistence: runs test + Markov continuation probability
    let ups = 0;
    let downs = 0;
    let runs = 0;
    let prevSign = 0;
    let upUp = 0;
    let upDown = 0;
    let downUp = 0;
    let downDown = 0;
    for (let i = 1; i < quotes.length; i++) {
      const sign = Math.sign(quotes[i] - quotes[i - 1]);
      if (sign === 0) continue;
      if (sign > 0) ups += 1;
      else downs += 1;
      if (sign !== prevSign) {
        runs += 1;
        if (prevSign > 0) upDown += 1;
        if (prevSign < 0) downUp += 1;
      } else {
        if (sign > 0) upUp += 1;
        else downDown += 1;
      }
      prevSign = sign;
    }
    const runsP = runsTestPValue(ups, downs, runs);
    const upContinuation = upUp + upDown > 0 ? upUp / (upUp + upDown) : 0.5;
    const downContinuation = downDown + downUp > 0 ? downDown / (downDown + downUp) : 0.5;

    const runsRow: PatternRow = {
      symbol,
      bucket: 'sequence',
      statKey: 'direction_runs_pvalue',
      value: Number(Math.abs(upContinuation - downContinuation).toFixed(4)),
      samples: ups + downs,
      chiSquare: null,
      pValue: Number(runsP.toFixed(6)),
      verdict: runsP < 0.01 ? 'CANDIDATE' : 'NO_EDGE',
      updatedAt,
    };
    this.save(runsRow);
    out.push(runsRow);

    this.save({
      symbol,
      bucket: 'sequence',
      statKey: 'p_continue_up',
      value: Number(upContinuation.toFixed(4)),
      samples: upUp + upDown,
      chiSquare: null,
      pValue: null,
      verdict: 'NO_EDGE',
      updatedAt,
    });
    this.save({
      symbol,
      bucket: 'sequence',
      statKey: 'p_continue_down',
      value: Number(downContinuation.toFixed(4)),
      samples: downDown + downUp,
      chiSquare: null,
      pValue: null,
      verdict: 'NO_EDGE',
      updatedAt,
    });

    this.lastAnalysis = { symbol, windowId, samples: quotes.length, at: Date.now() };
    return out;
  }

  /**
   * Continuation edge for a NOTOUCH direction in [-1, 1]. Positive means the
   * measured short-horizon persistence favours staying away from the barrier.
   */
  public getPatternScore(symbol: string, direction: 'UPPER' | 'LOWER'): number {
    this.init();
    const range = (stat: string): number => {
      const row = this.readStat(symbol, 'sequence', stat);
      if (!row || Number(row.samples) < 40) return 0.5;
      return Number(row.value);
    };
    const pUp = range('p_continue_up');
    const pDown = range('p_continue_down');
    const edge = direction === 'UPPER' ? pDown - pUp : pUp - pDown;
    return Number(Math.max(-1, Math.min(1, edge * 2)).toFixed(4));
  }

  /** Digit "edge" stays 0 unless a candidate survives multiple-testing. */
  public getDigitEdge(symbol: string): number {
    this.init();
    const row = this.readStat(symbol, 'digit', 'last_digit_uniformity');
    if (!row || row.verdict !== 'CANDIDATE') return 0;
    return Number(Math.min(0.25, Number(row.value)).toFixed(4));
  }

  public getSummary(): {
    stats: PatternRow[];
    lastAnalysis: { symbol: string; windowId: number; samples: number; at: number } | null;
    verdicts: Record<string, number>;
    note: string;
  } {
    this.init();
    const scope = sqliteScope();
    const activeAcct = currentAccount();
    const rows = DATA_COLLECTOR.getDb()
      .prepare(
        `SELECT * FROM pattern_stats WHERE 1 = 1${scope.sql}
         ORDER BY CASE WHEN account = ? THEN 0 ELSE 1 END ASC, updated_at DESC`
      )
      .all(...scope.params, activeAcct) as Record<string, unknown>[];

    const dedupedMap = new Map<string, Record<string, unknown>>();
    for (const r of rows) {
      const k = `${String(r.symbol)}|${String(r.bucket)}|${String(r.stat_key)}`;
      if (!dedupedMap.has(k)) {
        dedupedMap.set(k, r);
      }
    }
    const uniqueRows = Array.from(dedupedMap.values())
      .sort((a, b) => Number(b.updated_at) - Number(a.updated_at))
      .slice(0, 40);

    const verdicts: Record<string, number> = {};
    for (const r of uniqueRows) {
      const v = String(r.verdict);
      verdicts[v] = (verdicts[v] ?? 0) + 1;
    }
    return {
      stats: uniqueRows.map((r) => ({
        account: String(r.account),
        symbol: String(r.symbol),
        bucket: String(r.bucket),
        statKey: String(r.stat_key),
        value: Number(r.value),
        samples: Number(r.samples),
        chiSquare: r.chi_square !== null ? Number(r.chi_square) : null,
        pValue: r.p_value !== null ? Number(r.p_value) : null,
        verdict: String(r.verdict) as PatternRow['verdict'],
        updatedAt: Number(r.updated_at),
      })),
      lastAnalysis: this.lastAnalysis,
      verdicts,
      note: 'Digit bias is measured, not assumed. Candidates must survive the matrix lab before influencing a decision.',
    };
  }
}

export const PATTERN_LAB = new PatternLab();
