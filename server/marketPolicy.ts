import { DATA_COLLECTOR } from './dataCollector.ts';
import { sqliteScope } from './accountScope.ts';

const KEY = 'market_policy';

type StoredMarketPolicy = {
  autoTradeMarkets?: unknown;
  learnAllMarkets?: unknown;
  learnAllMarketsExplicit?: unknown;
};

function readStoredMarketPolicy(): {
  autoTradeMarkets: string[];
  learnAllMarkets: boolean;
  learnAllMarketsExplicit: boolean;
} {
  const saved = DATA_COLLECTOR.loadSystemSetting<StoredMarketPolicy>(KEY);
  const autoTradeMarkets = Array.isArray(saved?.autoTradeMarkets)
    ? saved.autoTradeMarkets.filter((m): m is string => typeof m === 'string')
    : [];
  const explicit = saved?.learnAllMarketsExplicit === true;
  const learnAllMarkets = explicit && saved?.learnAllMarkets === true;
  return {
    autoTradeMarkets,
    learnAllMarkets,
    learnAllMarketsExplicit: explicit,
  };
}

export function getMarketPolicy(): { autoTradeMarkets: string[]; learnAllMarkets: boolean } {
  const { autoTradeMarkets, learnAllMarkets } = readStoredMarketPolicy();
  return { autoTradeMarkets, learnAllMarkets };
}

export function saveMarketPolicy(update: { autoTradeMarkets?: unknown; learnAllMarkets?: unknown }) {
  const current = readStoredMarketPolicy();
  const next = {
    autoTradeMarkets: [...current.autoTradeMarkets],
    learnAllMarkets: current.learnAllMarkets,
    learnAllMarketsExplicit: current.learnAllMarketsExplicit,
  };
  if (update.autoTradeMarkets !== undefined) {
    const markets = update.autoTradeMarkets;
    if (!Array.isArray(markets) || markets.length > 35 || markets.some(
      (m) => typeof m !== 'string' || !/^[A-Za-z0-9_.-]{2,32}$/.test(m.trim())
    )) throw new Error('Enter up to 35 valid Deriv market symbols.');
    next.autoTradeMarkets = [...new Set(markets.map((m: string) => m.trim()))];
  }
  if (update.learnAllMarkets !== undefined) {
    if (typeof update.learnAllMarkets !== 'boolean') throw new Error('Learn from all markets must be a boolean.');
    next.learnAllMarkets = update.learnAllMarkets;
    next.learnAllMarketsExplicit = true;
  }
  DATA_COLLECTOR.saveSystemSetting(KEY, next);
  return {
    autoTradeMarkets: next.autoTradeMarkets,
    learnAllMarkets: next.learnAllMarketsExplicit && next.learnAllMarkets,
  };
}

export function canAutoTradeMarket(symbol: string, policy = getMarketPolicy()) {
  return policy.autoTradeMarkets.includes(symbol);
}

/**
 * The only universe the War Room may stream, scan, quote, or execute.
 * Manual preview narrows the saved selection to one market; automatic modes use
 * the whole selection. Unknown/stale manual symbols and empty selections fail closed.
 */
export function getSelectedMarketUniverse(
  symbol: string,
  autoSelectMarket: boolean,
  policy = getMarketPolicy()
): string[] {
  if (autoSelectMarket) return [...policy.autoTradeMarkets];
  return policy.autoTradeMarkets.includes(symbol) ? [symbol] : [];
}

export function canLearnMarket(symbol: string, policy = getMarketPolicy()) {
  return policy.learnAllMarkets || policy.autoTradeMarkets.includes(symbol);
}

/** SQL filter for training inputs, applied before any LIMIT. */
export function learningMarketFilter() {
  const policy = getMarketPolicy();
  const params = policy.learnAllMarkets ? [] : policy.autoTradeMarkets;
  const sql = policy.learnAllMarkets ? '' : params.length
    ? ` AND symbol IN (${params.map(() => '?').join(',')})` : ' AND 0';
  return { sql, params };
}

export function winConfidence(wins: number, trials: number) {
  if (!trials) return 0;
  const p = wins / trials;
  const z = 1.96;
  return (p + z*z/(2*trials) - z*Math.sqrt((p*(1-p) + z*z/(4*trials))/trials)) / (1 + z*z/trials);
}

/** Defer only to a better-scoring future bucket with settled evidence, in this window. */
export function shouldPreferLaterEntry<T extends { entrySec: number | null; score: number; trials: number }>(entries: T[], elapsed: number, isExecutable: (sec: number) => boolean) {
  const current = Math.floor(elapsed / 10) * 10;
  const currentScore = entries.find((row) => row.entrySec === current)?.score ?? 0;
  return entries.some((row) => row.entrySec !== null && row.entrySec > current &&
    isExecutable(row.entrySec) && row.trials >= 5 && row.score > currentScore);
}

export function getMarketRankings() {
  const { sql, params } = learningMarketFilter();
  const scope = sqliteScope();
  const db = DATA_COLLECTOR.getDb();
  const read = (entry: boolean) => {
    const bucket = entry ? 'CAST(entry_elapsed / 10 AS INTEGER) * 10' : 'NULL';
    const rows = db.prepare(`SELECT symbol, ${bucket} AS entrySec, COUNT(*) AS trials,
      SUM(outcome = 'win') AS wins FROM trades WHERE status = 'closed'
      AND outcome IN ('win', 'loss') ${sql}${scope.sql}
      ${entry ? 'AND entry_elapsed >= 0 AND entry_elapsed < 300' : ''}
      GROUP BY symbol${entry ? ', entrySec' : ''}`).all(...params, ...scope.params) as unknown as {
        symbol: string; entrySec: number | null; trials: number; wins: number;
      }[];
    return rows.map((row) => ({ ...row, score: winConfidence(row.wins, row.trials) }))
      .sort((a, b) => b.score - a.score || b.wins - a.wins || a.symbol.localeCompare(b.symbol) || (a.entrySec ?? 0) - (b.entrySec ?? 0));
  };
  return { markets: read(false), entries: read(true) };
}
