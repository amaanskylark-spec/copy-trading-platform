import { Link, useParams } from 'react-router-dom';
import type { MarketQuote } from '@ct/shared';
import { api } from '../../lib/api';
import { useResource } from '../../lib/hooks';
import { useLiveQuotes, type Breadth, type IndexItem, type MarketMeta, type StockRow } from '../../lib/market';
import { fmtPx } from '../../lib/format';
import { Badge, EmptyState, ErrorBanner, Loading, PageHeader, Panel, Table, Td, Th } from '../../components/ui';
import { Change, FeedBanner, Freshness, MarketHeaderBadges, Stamp, toneOf } from '../../components/market/MarketUI';
import { BreadthBar, QuoteTable } from '../../components/market/Blocks';
import { PriceChart } from '../../components/market/PriceChart';

export function IndicesPage() {
  const r = useResource(() => api.list<IndexItem>('/market/indices') as unknown as Promise<{ data: IndexItem[]; meta: MarketMeta }>, [], { intervalMs: 30_000 });
  const meta = r.data?.meta;
  const items = r.data?.data ?? [];
  const live = useLiveQuotes(items.map((i) => i.quote), meta?.market);
  if (r.loading && !r.data) return <Loading />;
  return (
    <>
      <PageHeader title="Indices" subtitle="Broad-market and sector indices (NSE & BSE)." actions={<MarketHeaderBadges meta={meta} />} />
      <ErrorBanner error={r.error} className="mb-3" />
      <FeedBanner feed={meta?.feed} status={meta?.market} className="mb-4" />
      <Panel bodyClass="p-0">
        <Table>
          <thead>
            <tr>
              <Th>Index</Th>
              <Th className="text-right">Value</Th>
              <Th className="text-right">Change</Th>
              <Th className="text-right">Open</Th>
              <Th className="text-right">High</Th>
              <Th className="text-right">Low</Th>
              <Th className="text-right">Prev close</Th>
              <Th className="text-right">Updated</Th>
            </tr>
          </thead>
          <tbody>
            {items.map((i, n) => {
              const q = live[n];
              return (
                <tr key={i.key} className="hover:bg-ink-800/60">
                  <Td>
                    <Link to={`/market/indices/${i.key}`} className="font-medium text-white hover:underline">
                      {i.name}
                    </Link>
                    <div className="text-[11px] text-slate-500">
                      {i.exchange}
                      {i.hasConstituents && ' · constituents available'}
                    </div>
                  </Td>
                  <Td className={`text-right font-medium tabular-nums ${toneOf(q?.changePct)}`}>{fmtPx(q?.ltp)}</Td>
                  <Td className="text-right">{q ? <Change change={q.change} pct={q.changePct} /> : '—'}</Td>
                  <Td className="text-right tabular-nums text-slate-300">{fmtPx(q?.open)}</Td>
                  <Td className="text-right tabular-nums text-slate-300">{fmtPx(q?.high)}</Td>
                  <Td className="text-right tabular-nums text-slate-300">{fmtPx(q?.low)}</Td>
                  <Td className="text-right tabular-nums text-slate-300">{fmtPx(q?.prevClose)}</Td>
                  <Td className="text-right">
                    <Freshness quote={q} status={meta?.market} />
                  </Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      </Panel>
    </>
  );
}

interface IndexDetail extends IndexItem {
  constituents: Array<{ symbol: string; name: string; sector: string | null; exchange: string; token: string; quote: MarketQuote | null }>;
  breadth: Breadth;
  reference: { source: string; asOf: string } | null;
}

export function IndexDetailPage() {
  const { symbol = '' } = useParams();
  const r = useResource(() => api.list<never>(`/market/indices/${symbol}`) as unknown as Promise<{ data: IndexDetail; meta: MarketMeta }>, [symbol], { intervalMs: 30_000 });
  const d = r.data?.data;
  const meta = r.data?.meta;
  const rows: StockRow[] = (d?.constituents ?? []).map((c) => ({ symbol: c.symbol, name: c.name, sector: c.sector, exchange: c.exchange, token: c.token, quote: c.quote }));
  const live = useLiveQuotes([d?.quote ?? null, ...rows.map((x) => x.quote)], meta?.market);
  if (r.loading && !r.data) return <Loading />;
  if (r.error && !d) return <ErrorBanner error={r.error} />;
  if (!d) return <EmptyState title="Index not found" />;
  const q = live[0];
  const liveRows = rows.map((x, i) => ({ ...x, quote: live[i + 1] ?? null }));
  return (
    <>
      <PageHeader
        title={d.name}
        subtitle={
          <span className="flex flex-wrap items-center gap-2">
            <span className={`text-2xl font-semibold tabular-nums ${toneOf(q?.changePct)}`}>{fmtPx(q?.ltp)}</span>
            {q && <Change change={q.change} pct={q.changePct} className="text-base" />}
            <Freshness quote={q} status={meta?.market} />
          </span>
        }
        actions={<MarketHeaderBadges meta={meta} />}
      />
      <FeedBanner feed={meta?.feed} status={meta?.market} className="mb-4" />
      <div className="grid gap-4 xl:grid-cols-3">
        <Panel className="xl:col-span-2">
          <PriceChart endpoint={`/market/indices/${d.key}/history`} liveLtp={q?.ltp} isOpen={meta?.market.isOpen} />
        </Panel>
        <div className="space-y-4">
          <Panel title="Session">
            <dl className="grid grid-cols-2 gap-y-1 text-sm tabular-nums">
              {(
                [
                  ['Open', q?.open],
                  ['High', q?.high],
                  ['Low', q?.low],
                  ['Prev close', q?.prevClose],
                ] as const
              ).map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-slate-400">{k}</dt>
                  <dd className="text-right text-slate-200">{fmtPx(v)}</dd>
                </div>
              ))}
            </dl>
            <Stamp className="mt-2 block" at={q?.receivedAt} />
          </Panel>
          {d.constituents.length > 0 && (
            <Panel title="Breadth">
              <BreadthBar {...d.breadth} />
            </Panel>
          )}
        </div>
      </div>
      {d.constituents.length > 0 ? (
        <Panel className="mt-4" title={`Constituents (${d.constituents.length})`} subtitle={d.reference && <>Membership: {d.reference.source}, as of {d.reference.asOf}</>} bodyClass="p-0">
          <QuoteTable rows={liveRows} status={meta?.market} cols={['ltp', 'changePct', 'high', 'low', 'volume', 'sector', 'updated']} />
        </Panel>
      ) : (
        <Panel className="mt-4">
          <div className="text-sm text-slate-400">
            <Badge tone="slate">Constituents not available</Badge> No official constituent list is bundled for this index.
          </div>
        </Panel>
      )}
    </>
  );
}
