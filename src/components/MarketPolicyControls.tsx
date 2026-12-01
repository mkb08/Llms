import { useEffect, useState } from 'react';

type Rank = { symbol: string; entrySec: number | null; trials: number; wins: number; score: number };
type MarketData = { autoTradeMarkets: string[]; learnAllMarkets: boolean; markets: Rank[]; entries: Rank[]; error?: string };

export default function MarketPolicyControls({ learning = false, sessionId }: { learning?: boolean; sessionId?: string | null }) {
  const [data, setData] = useState<MarketData>();
  const [draft, setDraft] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [entries, setEntries] = useState(false);
  const [visible, setVisible] = useState(20);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const res = await fetch('/api/learning/markets');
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
  }, []);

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
          : { autoTradeMarkets: (draft ?? data.autoTradeMarkets.join(', ')).split(/[,\s]+/).filter(Boolean) }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Market settings could not be saved.');
      const refresh = await fetch('/api/learning/markets');
      if (!refresh.ok) throw new Error('Saved, but could not refresh market settings.');
      setData(await refresh.json());
      setDraft(null);
      setNotice('Market settings saved.');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Market settings could not be saved.');
    } finally { setBusy(false); }
  };

  const rows = entries ? data?.entries : data?.markets;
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
        <p>Enter Deriv symbols separated by commas or spaces. Autopilot can buy only on these saved markets. An empty list blocks all new Autopilot trades.</p>
        <label className="block">Allowed markets
          <input className="block w-full rounded-lg border border-slate-400 bg-transparent p-2 font-mono" placeholder="R_100, 1HZ75V"
            disabled={!data || busy} value={draft ?? data?.autoTradeMarkets.join(', ') ?? ''} onChange={(e) => setDraft(e.target.value)} />
        </label>
        <button type="button" className={button} disabled={draft === null || busy} onClick={() => void save()}>Save Autopilot Markets</button>
      </>}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
