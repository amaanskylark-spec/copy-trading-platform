import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { MARKET_ALERT_LABEL, type Candle, type MarketQuote } from '@ct/shared';
import { api } from '../../lib/api';
import { useAction, useResource } from '../../lib/hooks';
import { qkey, useLiveQuotes, type MarketMeta } from '../../lib/market';
import { fmtCompact, fmtDateTime, fmtPct, fmtPx } from '../../lib/format';
import { Badge, Button, EmptyState, ErrorBanner, Loading, Modal, PageHeader, Panel, Select, Table, Td, Th, useToast } from '../../components/ui';
import { Change, FeedBanner, Freshness, MarketHeaderBadges, NotAvailable, Stamp, toneOf } from '../../components/market/MarketUI';
import { PriceChart, type HistoryResponse } from '../../components/market/PriceChart';
import { AlertForm } from './MarketAlerts';

interface StockDetail {
  symbol: string;
  name: string;
  exchange: string;
  token: string;
  kind: 'STOCK' | 'INDEX';
  tradingSymbol: string;
  isin: string | null;
  sector: string | null;
  indices: string[];
  quote: MarketQuote | null;
  marketCap: null;
  fundamentals: null;
  unavailable: Record<string, string>;
  reference: { source: string; asOf: string } | null;
}

interface NewsItem {
  id: string;
  title: string;
  url: string;
  source: string;
  publishedAt: string;
}

const PERF: Array<[string, number]> = [
  ['1 week', 7],
  ['1 month', 30],
  ['3 months', 91],
  ['6 months', 182],
  ['1 year', 365],
];

export function StockDetailPage() {
  const { symbol = '' } = useParams();
  const r = useResource(() => api.list<never>(`/market/stocks/${symbol}`) as unknown as Promise<{ data: StockDetail; meta: MarketMeta }>, [symbol], { intervalMs: 30_000 });
  const d = r.data?.data;
  const meta = r.data?.meta;
  const key = d ? qkey(d) : '';
  // SNAP subscription: depth, circuits and 52-week range stream while this page is open.
  const [q] = useLiveQuotes([d?.quote ?? null], meta?.market, { snap: key ? [key] : [] });
  const [daily, setDaily] = useState<Candle[] | null>(null);
  const [perfError, setPerfError] = useState<string | null>(null);
  const news = useResource(() => api.get<NewsItem[]>('/market/news', { symbol, pageSize: 8 }), [symbol]);
  const [watchOpen, setWatchOpen] = useState(false);
  const [alertOpen, setAlertOpen] = useState(false);

  useEffect(() => {
    let live = true;
    setDaily(null);
    api
      .get<HistoryResponse>(`/market/stocks/${symbol}/history`, { range: '1Y' })
      .then((h) => live && setDaily(h.candles))
      .catch((e) => live && setPerfError((e as Error).message));
    return () => {
      live = false;
    };
  }, [symbol]);

  const perf = useMemo(() => {
    if (!daily?.length) return [];
    const last = q?.ltp ?? daily[daily.length - 1]!.close;
    const lastT = daily[daily.length - 1]!.time;
    return PERF.map(([label, days]) => {
      const target = lastT - days * 86_400;
      const base = [...daily].reverse().find((c) => c.time <= target);
      return { label, pct: base ? ((last - base.close) / base.close) * 100 : null };
    });
  }, [daily, q?.ltp]);

  if (r.loading && !r.data) return <Loading />;
  if (r.error && !d) return <ErrorBanner error={r.error} />;
  if (!d) return <EmptyState title="Instrument not found" />;

  const rangePos = (lo: number | null | undefined, hi: number | null | undefined, v: number | null | undefined) => (lo != null && hi != null && v != null && hi > lo ? Math.min(100, Math.max(0, ((v - lo) / (hi - lo)) * 100)) : null);
  const dayPos = rangePos(q?.low, q?.high, q?.ltp);
  const wkPos = rangePos(q?.week52Low, q?.week52High, q?.ltp);

  return (
    <>
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            {d.name}
            <Badge tone="slate">
              {d.exchange}: {d.symbol}
            </Badge>
          </span>
        }
        subtitle={
          <span className="flex flex-wrap items-center gap-2">
            <span className={`text-2xl font-semibold tabular-nums ${toneOf(q?.changePct)}`}>{q ? `₹${fmtPx(q.ltp)}` : '—'}</span>
            {q && <Change change={q.change} pct={q.changePct} className="text-base" />}
            <Freshness quote={q} status={meta?.market} />
          </span>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <MarketHeaderBadges meta={meta} />
            <Button size="sm" onClick={() => setWatchOpen(true)}>
              + Watchlist
            </Button>
            <Button size="sm" onClick={() => setAlertOpen(true)}>
              + Alert
            </Button>
          </div>
        }
      />
      <FeedBanner feed={meta?.feed} status={meta?.market} className="mb-4" />

      <div className="grid gap-4 xl:grid-cols-3">
        <Panel className="xl:col-span-2">
          <PriceChart endpoint={`/market/stocks/${d.symbol}/history`} liveLtp={q?.ltp} isOpen={meta?.market.isOpen} height={400} />
        </Panel>
        <div className="space-y-4">
          <Panel title="Today" actions={<Stamp at={q?.receivedAt} label="" />}>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm tabular-nums">
              {(
                [
                  ['Open', fmtPx(q?.open)],
                  ['Prev close', fmtPx(q?.prevClose)],
                  ['High', fmtPx(q?.high)],
                  ['Low', fmtPx(q?.low)],
                  ['VWAP', fmtPx(q?.vwap)],
                  ['Volume', fmtCompact(q?.volume)],
                  ['Value (≈)', q?.tradedValue != null ? `₹${fmtCompact(q.tradedValue)}` : '—'],
                  ['Upper circuit', fmtPx(q?.upperCircuit)],
                  ['Lower circuit', fmtPx(q?.lowerCircuit)],
                  ['Buy / sell qty', q?.totalBuyQty != null ? `${fmtCompact(q.totalBuyQty)} / ${fmtCompact(q.totalSellQty)}` : '—'],
                ] as const
              ).map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-slate-400">{k}</dt>
                  <dd className="text-right text-slate-200">{v}</dd>
                </div>
              ))}
            </dl>
            <RangeBar label="Day range" lo={q?.low} hi={q?.high} pos={dayPos} />
            <RangeBar label="52-week range" lo={q?.week52Low} hi={q?.week52High} pos={wkPos} />
            <div className="mt-2 flex justify-between text-sm">
              <span className="text-slate-400">Market cap</span>
              <NotAvailable>{d.unavailable.marketCap}</NotAvailable>
            </div>
          </Panel>
          <Panel title="Market depth (best 5)" subtitle={meta?.market.isOpen ? 'Streams while this page is open' : 'Last snapshot'}>
            {q?.depth && (q.depth.buy.length || q.depth.sell.length) ? <Depth depth={q.depth} /> : <NotAvailable>{meta?.market.isOpen ? 'Waiting for depth data…' : 'Depth is available during market hours'}</NotAvailable>}
          </Panel>
        </div>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        <Panel title="Company">
          <dl className="space-y-1 text-sm">
            <Row k="Company" v={d.name} />
            <Row k="Industry (NSE)" v={d.sector ?? <NotAvailable>Not classified</NotAvailable>} />
            <Row k="ISIN" v={d.isin ?? '—'} />
            <Row k="Trading symbol" v={d.tradingSymbol} />
            <Row
              k="Indices"
              v={
                d.indices.length ? (
                  <span className="flex flex-wrap justify-end gap-1">
                    {d.indices.map((i) => (
                      <Link key={i} to={`/market/indices/${i}`}>
                        <Badge tone="violet">{i}</Badge>
                      </Link>
                    ))}
                  </span>
                ) : (
                  '—'
                )
              }
            />
            <Row k="Fundamentals" v={<NotAvailable>{d.unavailable.fundamentals}</NotAvailable>} />
          </dl>
          {d.reference && <div className="mt-2 text-[11px] text-slate-500">Classification: {d.reference.source}, as of {d.reference.asOf}</div>}
        </Panel>
        <Panel title="Historical performance" subtitle="From daily candles (close-to-latest)">
          {perfError && !daily ? (
            <NotAvailable>{perfError}</NotAvailable>
          ) : !daily ? (
            <Loading />
          ) : (
            <ul className="space-y-1 text-sm">
              {perf.map((p) => (
                <li key={p.label} className="flex justify-between">
                  <span className="text-slate-400">{p.label}</span>
                  <span className={`tabular-nums ${toneOf(p.pct)}`}>{fmtPct(p.pct)}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
        <Panel title="Related news" actions={<Link to={`/market/news?symbol=${d.symbol}`} className="text-xs text-sky-300 hover:underline">More →</Link>}>
          {(news.data ?? []).length === 0 ? (
            <div className="text-sm text-slate-500">No recent headlines tagged with {d.symbol}.</div>
          ) : (
            <ul className="space-y-2">
              {news.data!.map((n) => (
                <li key={n.id} className="text-sm">
                  <a href={n.url} target="_blank" rel="noopener noreferrer nofollow" className="text-slate-200 hover:underline">
                    {n.title}
                  </a>
                  <div className="text-[11px] text-slate-500">
                    {n.source} · {fmtDateTime(n.publishedAt)}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      <AddToWatchlist open={watchOpen} onClose={() => setWatchOpen(false)} symbol={d.symbol} />
      <Modal open={alertOpen} onClose={() => setAlertOpen(false)} title={`New alert · ${d.symbol}`}>
        <AlertForm initialSymbol={d.symbol} kind={d.kind} onDone={() => setAlertOpen(false)} />
      </Modal>
    </>
  );
}

const Row = ({ k, v }: { k: string; v: React.ReactNode }) => (
  <div className="flex items-start justify-between gap-3">
    <dt className="text-slate-400">{k}</dt>
    <dd className="text-right text-slate-200">{v}</dd>
  </div>
);

function RangeBar({ label, lo, hi, pos }: { label: string; lo: number | null | undefined; hi: number | null | undefined; pos: number | null }) {
  return (
    <div className="mt-2">
      <div className="flex justify-between text-[11px] text-slate-500">
        <span>{label}</span>
        {pos == null && <span>not available</span>}
      </div>
      <div className="relative mt-1 h-1.5 rounded-full bg-gradient-to-r from-rose-500/50 via-slate-500/50 to-emerald-500/50">
        {pos != null && <div className="absolute -top-1 h-3.5 w-1 rounded bg-white" style={{ left: `calc(${pos}% - 2px)` }} />}
      </div>
      <div className="mt-0.5 flex justify-between text-[11px] tabular-nums text-slate-400">
        <span>{fmtPx(lo)}</span>
        <span>{fmtPx(hi)}</span>
      </div>
    </div>
  );
}

function Depth({ depth }: { depth: NonNullable<MarketQuote['depth']> }) {
  const rows = Array.from({ length: Math.max(depth.buy.length, depth.sell.length, 1) }, (_, i) => [depth.buy[i], depth.sell[i]] as const);
  return (
    <Table>
      <thead>
        <tr>
          <Th className="text-right">Orders</Th>
          <Th className="text-right">Bid qty</Th>
          <Th className="text-right">Bid</Th>
          <Th className="text-right">Ask</Th>
          <Th className="text-right">Ask qty</Th>
          <Th className="text-right">Orders</Th>
        </tr>
      </thead>
      <tbody className="tabular-nums">
        {rows.map(([b, s], i) => (
          <tr key={i}>
            <Td className="text-right text-xs text-slate-500">{b?.orders ?? ''}</Td>
            <Td className="text-right text-xs">{b ? fmtCompact(b.quantity) : ''}</Td>
            <Td className="text-right text-emerald-400">{b ? fmtPx(b.price) : ''}</Td>
            <Td className="text-right text-rose-400">{s ? fmtPx(s.price) : ''}</Td>
            <Td className="text-right text-xs">{s ? fmtCompact(s.quantity) : ''}</Td>
            <Td className="text-right text-xs text-slate-500">{s?.orders ?? ''}</Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

export function AddToWatchlist({ open, onClose, symbol }: { open: boolean; onClose: () => void; symbol: string }) {
  const lists = useResource(() => api.get<Array<{ id: string; name: string; stocks: Array<{ symbol: string }> }>>('/watchlists'), [open], { enabled: open });
  const [target, setTarget] = useState('');
  const toast = useToast();
  const add = useAction(async () => {
    let id = target;
    if (!id) {
      const w = await api.post<{ id: string }>('/watchlists', { name: 'My watchlist' });
      id = w.id;
    }
    await api.post(`/watchlists/${id}/stocks`, { symbol });
    toast('ok', `${symbol} added to watchlist`);
    onClose();
  });
  useEffect(() => {
    if (lists.data?.length && !target) setTarget(lists.data[0]!.id);
  }, [lists.data]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Add ${symbol} to a watchlist`}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={add.pending} onClick={() => void add.run()}>
            Add
          </Button>
        </>
      }
    >
      {lists.loading ? (
        <Loading />
      ) : lists.data?.length ? (
        <Select value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Watchlist">
          {lists.data.map((w) => (
            <option key={w.id} value={w.id} disabled={w.stocks.some((s) => s.symbol === symbol)}>
              {w.name}
              {w.stocks.some((s) => s.symbol === symbol) ? ' (already added)' : ''}
            </option>
          ))}
        </Select>
      ) : (
        <div className="text-sm text-slate-400">You have no watchlists yet — “My watchlist” will be created.</div>
      )}
      <ErrorBanner error={add.error} className="mt-3" />
    </Modal>
  );
}

export { MARKET_ALERT_LABEL };
