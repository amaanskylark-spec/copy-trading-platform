import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api';
import { useResource } from '../../lib/hooks';
import { useLiveQuotes, type Breadth, type IndexItem, type MarketMeta, type StockRow } from '../../lib/market';
import type { MarketQuote } from '@ct/shared';
import { ErrorBanner, Loading, PageHeader, Panel } from '../../components/ui';
import { FeedBanner, MarketHeaderBadges, Change, Stamp, SymbolSearch } from '../../components/market/MarketUI';
import { BreadthBar, IndexCard, QuoteTable } from '../../components/market/Blocks';
import { PriceChart } from '../../components/market/PriceChart';

interface SectorItem {
  key: string;
  name: string;
  rank: number | null;
  quote: MarketQuote | null;
  breadth: Breadth;
}

export function MarketOverviewPage() {
  const indices = useResource(() => api.list<IndexItem>('/market/indices', { scope: 'overview' }) as unknown as Promise<{ data: IndexItem[]; meta: MarketMeta }>, [], { intervalMs: 30_000 });
  const nifty = useResource(() => api.get<{ breadth: Breadth; quote: MarketQuote | null }>('/market/indices/NIFTY50'), [], { intervalMs: 30_000 });
  const gainers = useResource(() => api.list<MarketQuote>('/market/gainers', { index: 'NIFTY50', limit: 5 }), [], { intervalMs: 20_000 });
  const losers = useResource(() => api.list<MarketQuote>('/market/losers', { index: 'NIFTY50', limit: 5 }), [], { intervalMs: 20_000 });
  const sectors = useResource(() => api.get<SectorItem[]>('/market/sectors'), [], { intervalMs: 30_000 });
  const [selected, setSelected] = useState('NIFTY50');

  const meta = indices.data?.meta;
  const items = indices.data?.data ?? [];
  const live = useLiveQuotes(items.map((i) => i.quote), meta?.market);
  const liveItems = items.map((i, n) => ({ ...i, quote: live[n] ?? null }));
  const sel = liveItems.find((i) => i.key === selected);

  if (indices.loading && !indices.data) return <Loading />;
  const toRows = (qs: MarketQuote[] | undefined): StockRow[] => (qs ?? []).map((q) => ({ symbol: q.symbol, name: q.name, exchange: q.exchange, token: q.token, sector: q.sector ?? null, quote: q }));

  return (
    <>
      <PageHeader title="Market Overview" subtitle="Indian equity indices from your authorised market-data source. Every value shows when it was received." actions={<div className="flex flex-wrap items-center gap-2"><MarketHeaderBadges meta={meta} /><SymbolSearch className="w-64" /></div>} />
      <ErrorBanner error={indices.error} className="mb-3" />
      <FeedBanner feed={meta?.feed} status={meta?.market} className="mb-4" />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-4">
        {liveItems.map((i) => (
          <IndexCard key={i.key} item={i} status={meta?.market} active={i.key === selected} onClick={() => setSelected(i.key)} />
        ))}
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-3">
        <Panel className="xl:col-span-2" title={sel ? sel.name : 'Chart'} subtitle={sel?.quote ? <Change change={sel.quote.change} pct={sel.quote.changePct} /> : undefined} actions={<Link to={`/market/indices/${selected}`} className="text-xs text-sky-300 hover:underline">Index details →</Link>}>
          <PriceChart key={selected} endpoint={`/market/indices/${selected}/history`} liveLtp={sel?.quote?.ltp} isOpen={meta?.market.isOpen} height={360} />
        </Panel>
        <div className="space-y-4">
          <Panel title="NIFTY 50 breadth" subtitle="Constituents with a quote from the latest session">
            {nifty.data ? <BreadthBar {...nifty.data.breadth} /> : <Loading />}
          </Panel>
          <Panel title="Sector performance" actions={<Link to="/market/sectors" className="text-xs text-sky-300 hover:underline">All sectors →</Link>}>
            <ul className="space-y-1.5">
              {(sectors.data ?? []).map((s) => (
                <li key={s.key} className="flex items-center gap-2 text-sm">
                  <span className="w-5 text-right text-[11px] text-slate-500">{s.rank ?? '–'}</span>
                  <span className="flex-1 text-slate-300">{s.name}</span>
                  {s.quote ? <Change change={s.quote.change} pct={s.quote.changePct} showAbs={false} className="text-xs" /> : <span className="text-xs text-slate-600">no data</span>}
                </li>
              ))}
            </ul>
          </Panel>
        </div>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Panel title="Top gainers · NIFTY 50" actions={<Link to="/market/movers" className="text-xs text-sky-300 hover:underline">All movers →</Link>} bodyClass="p-0">
          <QuoteTable rows={toRows(gainers.data?.data)} status={meta?.market} cols={['ltp', 'changePct', 'updated']} empty="No gainers (no data for the latest session yet)" />
        </Panel>
        <Panel title="Top losers · NIFTY 50" actions={<Link to="/market/movers?tab=losers" className="text-xs text-sky-300 hover:underline">All movers →</Link>} bodyClass="p-0">
          <QuoteTable rows={toRows(losers.data?.data)} status={meta?.market} cols={['ltp', 'changePct', 'updated']} empty="No losers (no data for the latest session yet)" />
        </Panel>
      </div>
      <Stamp className="mt-3 block" at={meta?.feed.lastTickAt ?? meta?.feed.lastRestAt} label="Last market update" source={meta?.feed.providerLabel} />
    </>
  );
}
