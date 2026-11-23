import { Link } from 'react-router-dom';
import type { MarketQuote } from '@ct/shared';
import { api } from '../../lib/api';
import { useResource } from '../../lib/hooks';
import { useLiveQuotes, type Breadth, type IndexItem, type MarketMeta } from '../../lib/market';
import { fmtDateTime, fmtPx } from '../../lib/format';
import { Panel } from '../ui';
import { Change, Freshness, MarketHeaderBadges, toneOf } from './MarketUI';
import { BreadthBar, IndexCard } from './Blocks';
import type { WatchlistDto } from '../../pages/market/Watchlists';

const DASH_INDICES = ['NIFTY50', 'SENSEX', 'BANKNIFTY'];

/**
 * Market section of the dashboard. Self-contained: every request fails independently and can never
 * affect the copy-trading widgets around it.
 */
export function DashboardMarket() {
  // Index cards: one REST snapshot (refetched on socket reconnect) + live ticks from the shared
  // subscription the market worker always holds for them (system:index-cards). No per-card polling.
  const idx = useResource(() => api.list<IndexItem>('/market/indices', { scope: 'overview' }) as unknown as Promise<{ data: IndexItem[]; meta: MarketMeta }>, [], { topics: ['resync'] });
  const nifty = useResource(() => api.get<{ breadth: Breadth }>('/market/indices/NIFTY50'), [], { intervalMs: 60_000 });
  const wl = useResource(() => api.get<WatchlistDto[]>('/watchlists'), [], { intervalMs: 60_000 });
  const gainers = useResource(() => api.get<MarketQuote[]>('/market/gainers', { index: 'NIFTY50', limit: 4 }), [], { intervalMs: 60_000 });
  const losers = useResource(() => api.get<MarketQuote[]>('/market/losers', { index: 'NIFTY50', limit: 4 }), [], { intervalMs: 60_000 });
  const hist = useResource(() => api.get<Array<{ id: string; message: string; triggeredAt: string; readAt: string | null }>>('/market-alerts/history', { pageSize: 4 }), [], { topics: ['market.alert'] });

  const meta = idx.data?.meta;
  const cards = (idx.data?.data ?? []).filter((i) => DASH_INDICES.includes(i.key)).sort((a, b) => DASH_INDICES.indexOf(a.key) - DASH_INDICES.indexOf(b.key));
  const watch = (wl.data?.[0]?.stocks ?? []).slice(0, 6);
  const live = useLiveQuotes([...cards.map((c) => c.quote), ...watch.map((w) => w.quote)], meta?.market);
  const liveCards = cards.map((c, i) => ({ ...c, quote: live[i] ?? null }));
  const liveWatch = watch.map((w, i) => ({ ...w, quote: live[cards.length + i] ?? null }));

  if (idx.error && !idx.data) return null; // market module unavailable — dashboard continues without it
  const n = liveCards.find((c) => c.key === 'NIFTY50')?.quote;
  const b = nifty.data?.breadth;
  const trend = n?.changePct == null ? null : n.changePct > 0.25 && (!b || b.advances >= b.declines) ? 'Positive' : n.changePct < -0.25 && (!b || b.declines >= b.advances) ? 'Negative' : 'Mixed';

  return (
    <section className="mb-6" aria-label="Market">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400">Market</h2>
        <MarketHeaderBadges meta={meta} />
      </div>
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        {liveCards.map((c) => (
          <IndexCard key={c.key} item={c} status={meta?.market} />
        ))}
        <div className="rounded-xl border border-ink-700 bg-ink-900 p-3 shadow-panel">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Market trend</div>
          <div className={`mt-0.5 text-xl font-semibold ${trend === 'Positive' ? 'text-emerald-400' : trend === 'Negative' ? 'text-rose-400' : 'text-slate-300'}`}>{trend ?? '—'}</div>
          <div className="mb-2 text-[11px] text-slate-500">NIFTY 50 change and breadth (informational)</div>
          {b ? <BreadthBar {...b} /> : <div className="text-xs text-slate-500">No breadth data</div>}
        </div>
      </div>
      <div className="mt-3 grid gap-3 lg:grid-cols-3">
        <Panel title={wl.data?.[0] ? `Watchlist · ${wl.data[0].name}` : 'Watchlist'} actions={<Link to="/market/watchlists" className="text-xs text-sky-300 hover:underline">Open →</Link>}>
          {liveWatch.length === 0 ? (
            <div className="text-sm text-slate-500">
              No stocks yet. <Link to="/market/watchlists" className="text-sky-300 hover:underline">Create a watchlist</Link>
            </div>
          ) : (
            <ul className="space-y-1.5 text-sm">
              {liveWatch.map((w) => (
                <li key={w.id} className="flex items-center gap-2">
                  <Link to={`/market/stocks/${w.symbol}`} className="flex-1 font-mono text-xs font-semibold text-white hover:underline">
                    {w.symbol}
                  </Link>
                  <span className={`tabular-nums ${toneOf(w.quote?.changePct)}`}>{fmtPx(w.quote?.ltp)}</span>
                  {w.quote ? <Change change={w.quote.change} pct={w.quote.changePct} showAbs={false} className="w-16 text-right text-xs" /> : <span className="w-16 text-right text-xs text-slate-600">—</span>}
                  <Freshness quote={w.quote} status={meta?.market} compact />
                </li>
              ))}
            </ul>
          )}
        </Panel>
        <Panel title="NIFTY 50 movers" actions={<Link to="/market/movers" className="text-xs text-sky-300 hover:underline">All →</Link>}>
          {(gainers.data ?? []).length + (losers.data ?? []).length === 0 ? (
            <div className="text-sm text-slate-500">No movers yet — waiting for quotes from the latest session.</div>
          ) : (
            <div className="grid grid-cols-2 gap-3 text-sm">
              {[gainers.data ?? [], losers.data ?? []].map((list, k) => (
                <ul key={k} className="space-y-1.5">
                  <li className="text-[11px] uppercase tracking-wider text-slate-500">{k === 0 ? 'Gainers' : 'Losers'}</li>
                  {list.map((q) => (
                    <li key={q.symbol} className="flex justify-between gap-1">
                      <Link to={`/market/stocks/${q.symbol}`} className="truncate font-mono text-xs text-white hover:underline">
                        {q.symbol}
                      </Link>
                      <Change change={q.change} pct={q.changePct} showAbs={false} className="text-xs" />
                    </li>
                  ))}
                </ul>
              ))}
            </div>
          )}
        </Panel>
        <Panel title="Recent market alerts" actions={<Link to="/market/alerts" className="text-xs text-sky-300 hover:underline">Manage →</Link>}>
          {(hist.data ?? []).length === 0 ? (
            <div className="text-sm text-slate-500">No alerts have triggered.</div>
          ) : (
            <ul className="space-y-2 text-sm">
              {hist.data!.map((h) => (
                <li key={h.id}>
                  <div className={h.readAt ? 'text-slate-300' : 'text-amber-200'}>{h.message}</div>
                  <div className="text-[11px] text-slate-500">{fmtDateTime(h.triggeredAt)}</div>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </section>
  );
}
