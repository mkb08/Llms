import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import type { NotouchContractSpec } from '../types/syndicate';

type Rank = { symbol: string; entrySec: number | null; trials: number; wins: number; score: number };
type MarketData = { autoTradeMarkets: string[]; learnAllMarkets: boolean; markets: Rank[]; entries: Rank[]; error?: string };
type MarketOption = { symbol: string; displayName: string };

const FALLBACK_MARKETS: MarketOption[] = [
  { symbol: 'R_100', displayName: 'Volatility 100 Index' },
  { symbol: '1HZ100V', displayName: 'Volatility 100 (1s) Index' },
  { symbol: 'R_75', displayName: 'Volatility 75 Index' },
  { symbol: '1HZ75V', displayName: 'Volatility 75 (1s) Index' },
  { symbol: 'R_50', displayName: 'Volatility 50 Index' },
  { symbol: '1HZ50V', displayName: 'Volatility 50 (1s) Index' },
  { symbol: 'R_25', displayName: 'Volatility 25 Index' },
  { symbol: '1HZ25V', displayName: 'Volatility 25 (1s) Index' },
  { symbol: 'R_10', displayName: 'Volatility 10 Index' },
  { symbol: '1HZ10V', displayName: 'Volatility 10 (1s) Index' },
  { symbol: '1HZ15V', displayName: 'Volatility 15 (1s) Index' },
  { symbol: '1HZ30V', displayName: 'Volatility 30 (1s) Index' },
  { symbol: '1HZ90V', displayName: 'Volatility 90 (1s) Index' },
  { symbol: 'RDBEAR', displayName: 'Bear Market Index' },
  { symbol: 'RDBULL', displayName: 'Bull Market Index' },
];

export default function MarketPolicyControls({
  learning = false,
  sessionId,
  onMarketsSaved,
}: {
  learning?: boolean;
  sessionId?: string | null;
  onMarketsSaved?: (markets: string[]) => void;
}) {
  const [data, setData] = useState<MarketData>();
  const [draft, setDraft] = useState<string[] | null>(null);
  const [options, setOptions] = useState<MarketOption[]>(FALLBACK_MARKETS);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [entries, setEntries] = useState(false);
  const [visible, setVisible] = useState(20);
  const pickerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const headers: Record<string, string> = {};
        if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
        const res = await fetch('/api/learning/markets', { headers });
        if (!res.ok) throw new Error('Could not load market settings.');
        const result = await res.json() as MarketData;
        if (active) setData(result);
      } catch {
        if (active) setNotice('Could not load market settings.');
      }
    };
    void load();
    const timer = window.setInterval(load, 15_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [sessionId]);

  useEffect(() => {
    if (learning || !sessionId) {
      setOptions(FALLBACK_MARKETS);
      return;
    }
    let active = true;
    void (async () => {
      try {
        const res = await fetch('/api/deriv/notouch-universe', {
          headers: { Authorization: `Bearer ${sessionId}` },
        });
        if (!res.ok) return;
        const result = await res.json() as { contracts?: NotouchContractSpec[] };
        const discovered = Array.from(new Map(
          (result.contracts ?? []).map((contract) => [contract.symbol, {
            symbol: contract.symbol,
            displayName: contract.displayName || contract.symbol,
          }])
        ).values());
        if (active && discovered.length > 0) setOptions(discovered);
      } catch {
        // The known Deriv markets remain available if discovery is temporarily unavailable.
      }
    })();
    return () => { active = false; };
  }, [learning, sessionId]);

  useEffect(() => {
    if (!pickerOpen) return;
    const close = (event: MouseEvent) => {
      if (!pickerRef.current?.contains(event.target as Node)) setPickerOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPickerOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', escape);
    };
  }, [pickerOpen]);

  const save = async () => {
    if (!data || busy) return;
    setBusy(true);
    setNotice('');
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (sessionId) headers.Authorization = `Bearer ${sessionId}`;
      const response = await fetch(learning ? '/api/learning/markets' : '/api/war-room/config', {
        method: 'POST', headers,
        body: JSON.stringify(learning ? { learnAllMarkets: !data.learnAllMarkets }
          : { autoTradeMarkets: draft ?? data.autoTradeMarkets }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Market settings could not be saved.');
      const refreshHeaders: Record<string, string> = {};
      if (sessionId) refreshHeaders.Authorization = `Bearer ${sessionId}`;
      const refresh = await fetch('/api/learning/markets', { headers: refreshHeaders });
      if (!refresh.ok) throw new Error('Saved, but could not refresh market settings.');
      const refreshed = await refresh.json() as MarketData;
      setData(refreshed);
      setDraft(null);
      if (!learning) onMarketsSaved?.(refreshed.autoTradeMarkets);
      setNotice(learning ? 'Market learning settings saved.'
        : 'Market settings saved. Only the selected markets will be scanned and traded.');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Market settings could not be saved.');
    } finally { setBusy(false); }
  };

  const rows = entries ? data?.entries : data?.markets;
  const selected = draft ?? data?.autoTradeMarkets ?? [];
  const marketOptions = [...options];
  for (const symbol of selected) {
    if (!marketOptions.some((option) => option.symbol === symbol)) {
      marketOptions.push({ symbol, displayName: 'Saved market' });
    }
  }
  const toggleMarket = (symbol: string) => {
    const current = draft ?? data?.autoTradeMarkets ?? [];
    if (!current.includes(symbol) && current.length >= 35) {
      setNotice('Select up to 35 markets.');
      return;
    }
    setNotice('');
    setDraft(current.includes(symbol) ? current.filter((item) => item !== symbol) : [...current, symbol]);
  };
  const button = 'rounded-lg bg-sky-700 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50';
  return (
    <section className="space-y-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 text-sm">
      <h2 className="font-semibold">{learning ? 'Market learning & entry rankings' : 'Strict Autopilot Markets'}</h2>
      {learning ? <>
        <button type="button" role="switch" aria-checked={data?.learnAllMarkets ?? false} className={button}
          disabled={!data || busy} onClick={() => void save()}>
          Learn from all markets: {data ? (data.learnAllMarkets ? 'On' : 'Off') : 'Loading'}
        </button>
        <p>Off limits new learning to the saved Autopilot markets. Previously learned history is retained.</p>
        <p>Ranked by the sample-adjusted win rate of settled live and paper trades. Entry times are 10-second buckets from window open. Autopilot can wait for a better-scoring entry bucket later in the window when that bucket has at least five settled trades. Win rate does not measure profitability.</p>
        <label>Rank by{' '}
          <select className="rounded border border-slate-400 bg-transparent p-1" value={entries ? 'entry' : 'market'}
            onChange={(e) => { setEntries(e.target.value === 'entry'); setVisible(20); }}>
            <option value="market">Market</option><option value="entry">Market and entry time</option>
          </select>
        </label>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead><tr>{['Rank', 'Market', ...(entries ? ['Entry time'] : []), 'Wins / trades', 'Win rate', 'Ranking score'].map(h => <th className="p-2" key={h}>{h}</th>)}</tr></thead>
            <tbody>{rows?.slice(0, visible).map((r, i) => <tr className="border-t border-slate-200 dark:border-slate-800" key={`${r.symbol}:${r.entrySec}`}>
              <td className="p-2">{i + 1}</td><td className="p-2 font-mono">{r.symbol}{data?.autoTradeMarkets.includes(r.symbol) ? ' · Selected' : ''}</td>
              {entries && <td className="p-2">{r.entrySec}–{(r.entrySec ?? 0) + 9}s</td>}
              <td className="p-2">{r.wins} / {r.trials}</td><td className="p-2">{(100 * r.wins / r.trials).toFixed(1)}%</td><td className="p-2">{(100 * r.score).toFixed(1)}%</td>
            </tr>)}</tbody>
          </table>
        </div>
        {rows?.length === 0 && <p>No settled outcomes in this learning scope yet.</p>}
        {(rows?.length ?? 0) > visible && <button type="button" className={button} onClick={() => setVisible(visible + 20)}>Show more</button>}
      </> : <>
        <p>Choose markets from the dropdown. Only saved selections are streamed, scanned, ranked, and eligible for Autopilot execution. An empty selection blocks all new Autopilot trades.</p>
        <div className="relative" ref={pickerRef}>
          <span className="mb-1 block font-medium">Allowed markets</span>
          <button
            type="button"
            aria-haspopup="true"
            aria-expanded={pickerOpen}
            disabled={!data || busy}
            onClick={() => setPickerOpen((open) => !open)}
            className="flex w-full items-center justify-between gap-3 rounded-lg border border-slate-400 bg-slate-50 px-3 py-2 text-left dark:border-slate-600 dark:bg-slate-950 disabled:opacity-50"
          >
            <span className={selected.length ? 'font-medium' : 'text-slate-500'}>
              {selected.length ? `${selected.length} market${selected.length === 1 ? '' : 's'} selected` : 'Select markets'}
            </span>
            <ChevronDown className={`h-4 w-4 shrink-0 transition-transform ${pickerOpen ? 'rotate-180' : ''}`} />
          </button>
          {pickerOpen && (
            <div className="absolute z-30 mt-2 w-full min-w-72 overflow-hidden rounded-xl border border-slate-300 bg-white shadow-xl dark:border-slate-700 dark:bg-slate-950">
              <div className="flex items-center justify-between border-b border-slate-200 px-3 py-2 text-xs dark:border-slate-800">
                <span>Deriv NOTOUCH markets</span>
                <button type="button" className="font-semibold text-rose-600 disabled:opacity-50" disabled={selected.length === 0}
                  onClick={() => setDraft([])}>Clear</button>
              </div>
              <div className="max-h-80 overflow-y-auto p-2" role="group" aria-label="Allowed Deriv markets">
                {marketOptions.map((option) => {
                  const checked = selected.includes(option.symbol);
                  return (
                    <label key={option.symbol} className={`flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2 hover:bg-slate-100 dark:hover:bg-slate-900 ${checked ? 'bg-sky-50 dark:bg-sky-950/40' : ''}`}>
                      <input type="checkbox" className="sr-only" checked={checked} onChange={() => toggleMarket(option.symbol)} />
                      <span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border ${checked ? 'border-sky-600 bg-sky-600 text-white' : 'border-slate-400'}`}>
                        {checked && <Check className="h-3.5 w-3.5" />}
                      </span>
                      <span className="min-w-0">
                        <span className="block font-mono text-xs font-semibold">{option.symbol}</span>
                        <span className="block truncate text-xs text-slate-500 dark:text-slate-400">{option.displayName}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
              <div className="flex items-center justify-between border-t border-slate-200 px-3 py-2 text-xs dark:border-slate-800">
                <span>{selected.length}/35 selected</span>
                <button type="button" className="font-semibold text-sky-700 dark:text-sky-400" onClick={() => setPickerOpen(false)}>Done</button>
              </div>
            </div>
          )}
        </div>
        {selected.length > 0 && <p className="font-mono text-xs text-slate-600 dark:text-slate-300">{selected.join(' · ')}</p>}
        {!sessionId && <p className="text-xs text-slate-500">Connect your Deriv account to load every currently eligible NOTOUCH market into this dropdown.</p>}
        <button type="button" className={button} disabled={draft === null || busy} onClick={() => void save()}>Save Autopilot Markets</button>
      </>}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
