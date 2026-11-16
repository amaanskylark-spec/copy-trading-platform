import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../../lib/api';
import { useDebounced, useResource } from '../../lib/hooks';
import { LIST_INDICES, useLiveQuotes, type MarketMeta, type StockRow } from '../../lib/market';
import { ErrorBanner, Input, Loading, PageHeader, Pager, Panel, Select } from '../../components/ui';
import { FeedBanner, MarketHeaderBadges, Stamp } from '../../components/market/MarketUI';
import { QuoteTable, type SortState } from '../../components/market/Blocks';

export function StocksPage() {
  const [sp, setSp] = useSearchParams();
  const [q, setQ] = useState(sp.get('q') ?? '');
  const dq = useDebounced(q, 300);
  const index = sp.get('index') ?? 'NIFTY500';
  const sector = sp.get('sector') ?? '';
  const page = Number(sp.get('page') ?? 1);
  const [sort, setSort] = useState<SortState>({ key: 'symbol', dir: 'asc' });
  const pageSize = 50;
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(sp);
    if (v) n.set(k, v);
    else n.delete(k);
    if (k !== 'page') n.delete('page');
    setSp(n, { replace: true });
  };
  const r = useResource(
    () => api.list<StockRow>('/market/stocks', { index, sector: sector || undefined, q: dq || undefined, sort: sort.key, dir: sort.dir, page, pageSize }) as unknown as Promise<{ data: StockRow[]; meta: MarketMeta & { page: number; pageSize: number; total: number; sectors: string[] } }>,
    [index, sector, dq, sort.key, sort.dir, page],
    { intervalMs: 30_000 },
  );
  const meta = r.data?.meta;
  const rows = r.data?.data ?? [];
  // Live prices for the visible page; the universe flag keeps the constituent universe streaming while this page is open.
  const live = useLiveQuotes(rows.map((x) => x.quote), meta?.market, { universe: true });
  const liveRows = rows.map((x, i) => ({ ...x, quote: live[i] ?? null }));

  return (
    <>
      <PageHeader title="Stocks" subtitle="NSE cash-market equities. Filter by index membership or NSE industry; click a row for details." actions={<MarketHeaderBadges meta={meta} />} />
      <FeedBanner feed={meta?.feed} status={meta?.market} className="mb-4" />
      <div className="mb-3 flex flex-wrap items-end gap-2">
        <Input className="w-64" placeholder="Search symbol or company…" value={q} onChange={(e) => { setQ(e.target.value); set('page', ''); }} aria-label="Search stocks" />
        <Select value={index} onChange={(e) => set('index', e.target.value)} aria-label="Index filter" className="w-48">
          {LIST_INDICES.map((i) => (
            <option key={i.key} value={i.key}>
              {i.label}
            </option>
          ))}
          <option value="ALL">All NSE equities</option>
        </Select>
        <Select value={sector} onChange={(e) => set('sector', e.target.value)} aria-label="Sector filter" className="w-56">
          <option value="">All industries</option>
          {(meta?.sectors ?? []).map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </Select>
        <span className="ml-auto text-xs text-slate-500">{meta ? `${meta.total} instruments` : ''}</span>
      </div>
      <ErrorBanner error={r.error} className="mb-3" />
      <Panel bodyClass="p-0">
        {r.loading && !r.data ? (
          <Loading />
        ) : (
          <QuoteTable
            rows={liveRows}
            status={meta?.market}
            sort={sort}
            onSort={(s) => {
              setSort(s);
              set('page', '');
            }}
            cols={['ltp', 'change', 'changePct', 'open', 'high', 'low', 'prevClose', 'volume', 'vwap', 'updated']}
            empty={index === 'ALL' && !dq ? 'No instruments' : 'No matching stocks'}
          />
        )}
      </Panel>
      {meta && meta.total > pageSize && <div className="mt-3"><Pager page={page} pageSize={pageSize} total={meta.total} onPage={(p) => set('page', String(p))} /></div>}
      <Stamp className="mt-2 block" at={meta?.feed.lastTickAt ?? meta?.feed.lastRestAt} label="Last market update" source={index === 'ALL' ? 'Only instruments you have viewed, watch or alert on are priced outside the index universe' : undefined} />
    </>
  );
}
