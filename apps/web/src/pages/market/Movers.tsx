import { useSearchParams } from 'react-router-dom';
import type { MarketQuote } from '@ct/shared';
import { api } from '../../lib/api';
import { useResource } from '../../lib/hooks';
import { LIST_INDICES, useLiveQuotes, type MarketMeta, type StockRow } from '../../lib/market';
import { ErrorBanner, Loading, PageHeader, Panel, Select, Tabs } from '../../components/ui';
import { FeedBanner, MarketHeaderBadges, Stamp } from '../../components/market/MarketUI';
import { QuoteTable, type QuoteCol } from '../../components/market/Blocks';

type Tab = 'gainers' | 'losers' | 'volume' | 'value';

export function MoversPage() {
  const [sp, setSp] = useSearchParams();
  const tab = (sp.get('tab') as Tab) ?? 'gainers';
  const index = sp.get('index') ?? 'NIFTY500';
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(sp);
    n.set(k, v);
    setSp(n, { replace: true });
  };
  const url = tab === 'gainers' ? '/market/gainers' : tab === 'losers' ? '/market/losers' : '/market/most-active';
  const r = useResource(
    () => api.list<MarketQuote>(url, { index, limit: 25, ...(tab === 'volume' || tab === 'value' ? { by: tab } : {}) }) as unknown as Promise<{ data: MarketQuote[]; meta: MarketMeta & { sessionDate: string | null; universe: number; priced: number } }>,
    [tab, index],
    { intervalMs: 15_000 },
  );
  const meta = r.data?.meta;
  const quotes = r.data?.data ?? [];
  const live = useLiveQuotes(quotes, meta?.market, { universe: true });
  const rows: StockRow[] = live.map((q) => ({ symbol: q.symbol, name: q.name, exchange: q.exchange, token: q.token, sector: q.sector ?? null, quote: q }));
  const cols: QuoteCol[] = tab === 'volume' ? ['ltp', 'changePct', 'volume', 'tradedValue', 'vwap', 'updated'] : tab === 'value' ? ['ltp', 'changePct', 'tradedValue', 'volume', 'vwap', 'updated'] : ['ltp', 'change', 'changePct', 'high', 'low', 'volume', 'updated'];

  return (
    <>
      <PageHeader title="Top Gainers & Losers" subtitle="Ranked from quotes of the latest trading session. Rankings refresh every 15 s; prices update live." actions={<MarketHeaderBadges meta={meta} />} />
      <FeedBanner feed={meta?.feed} status={meta?.market} className="mb-4" />
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <Tabs
          value={tab}
          onChange={(v) => set('tab', v)}
          items={[
            { value: 'gainers', label: 'Top gainers' },
            { value: 'losers', label: 'Top losers' },
            { value: 'volume', label: 'Most active · volume' },
            { value: 'value', label: 'Most active · value' },
          ]}
        />
        <Select value={index} onChange={(e) => set('index', e.target.value)} className="w-48" aria-label="Universe">
          {LIST_INDICES.map((i) => (
            <option key={i.key} value={i.key}>
              {i.label}
            </option>
          ))}
        </Select>
      </div>
      <ErrorBanner error={r.error} className="mb-3" />
      <Panel bodyClass="p-0" subtitle={meta && <>Session {meta.sessionDate ?? '—'} · {meta.priced} of {meta.universe} constituents priced{tab === 'value' && ' · value ≈ volume × VWAP'}</>}>
        {r.loading && !r.data ? <Loading /> : <QuoteTable rows={rows} status={meta?.market} cols={cols} rank sort={{ key: '_server', dir: 'desc' }} onSort={() => undefined} empty="No ranked instruments yet — waiting for quotes from the latest session." />}
      </Panel>
      <Stamp className="mt-2 block" at={meta?.feed.lastTickAt ?? meta?.feed.lastRestAt} label="Last market update" />
    </>
  );
}
