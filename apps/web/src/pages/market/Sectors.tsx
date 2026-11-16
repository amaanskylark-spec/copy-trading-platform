import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { MarketQuote } from '@ct/shared';
import { api } from '../../lib/api';
import { useResource } from '../../lib/hooks';
import { useLiveQuotes, type Breadth, type MarketMeta, type StockRow } from '../../lib/market';
import { fmtPx } from '../../lib/format';
import { ErrorBanner, Loading, PageHeader, Panel } from '../../components/ui';
import { Change, FeedBanner, Freshness, MarketHeaderBadges, toneOf } from '../../components/market/MarketUI';
import { BreadthBar, QuoteTable } from '../../components/market/Blocks';

interface Sector {
  key: string;
  name: string;
  rank: number | null;
  index: { key: string; name: string };
  quote: MarketQuote | null;
  breadth: Breadth;
  constituents: Array<{ symbol: string; name: string; exchange: string; token: string; quote: MarketQuote | null }>;
}

export function SectorsPage() {
  const r = useResource(() => api.list<Sector>('/market/sectors') as unknown as Promise<{ data: Sector[]; meta: MarketMeta & { reference: { source: string; asOf: string } } }>, [], { intervalMs: 30_000 });
  const [open, setOpen] = useState<string | null>(null);
  const meta = r.data?.meta;
  const sectors = r.data?.data ?? [];
  const live = useLiveQuotes(sectors.map((s) => s.quote), meta?.market);
  const max = Math.max(0.5, ...live.map((q) => Math.abs(q?.changePct ?? 0)));
  const sel = sectors.find((s) => s.key === open);

  return (
    <>
      <PageHeader title="Sector Analysis" subtitle="Sector performance from NSE sectoral indices, ranked by % change." actions={<MarketHeaderBadges meta={meta} />} />
      <FeedBanner feed={meta?.feed} status={meta?.market} className="mb-4" />
      <ErrorBanner error={r.error} className="mb-3" />
      {r.loading && !r.data ? (
        <Loading />
      ) : (
        <div className="grid gap-4 xl:grid-cols-5">
          <Panel className="xl:col-span-2" title="Ranking" subtitle={meta?.reference && <>Constituents: {meta.reference.source} ({meta.reference.asOf})</>}>
            <ul className="space-y-1">
              {sectors.map((s, i) => {
                const q = live[i];
                const w = q?.changePct != null ? (Math.abs(q.changePct) / max) * 50 : 0;
                return (
                  <li key={s.key}>
                    <button type="button" onClick={() => setOpen(s.key === open ? null : s.key)} className={`w-full rounded-lg px-2 py-2 text-left hover:bg-ink-800 ${s.key === open ? 'bg-ink-800 ring-1 ring-ink-600' : ''}`}>
                      <div className="flex items-center gap-2 text-sm">
                        <span className="w-5 text-right text-[11px] text-slate-500">{s.rank ?? '–'}</span>
                        <span className="flex-1 font-medium text-slate-200">{s.name}</span>
                        <span className={`tabular-nums text-xs ${toneOf(q?.changePct)}`}>{fmtPx(q?.ltp)}</span>
                        {q ? <Change change={q.change} pct={q.changePct} showAbs={false} className="w-20 text-right text-xs" /> : <span className="w-20 text-right text-xs text-slate-600">no data</span>}
                      </div>
                      <div className="relative ml-7 mt-1 h-1.5 rounded bg-ink-700">
                        <div className="absolute left-1/2 top-0 h-1.5 w-px bg-slate-500" />
                        {q?.changePct != null && <div className={`absolute top-0 h-1.5 rounded ${q.changePct >= 0 ? 'bg-emerald-500' : 'bg-rose-500'}`} style={q.changePct >= 0 ? { left: '50%', width: `${w}%` } : { right: '50%', width: `${w}%` }} />}
                      </div>
                      <div className="ml-7 mt-1 text-[10px] text-slate-500">
                        {s.index.name} · {s.breadth.advances}▲ {s.breadth.declines}▼ of {s.constituents.length}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          </Panel>
          <div className="xl:col-span-3">
            {sel ? (
              <SectorDetail sector={sel} meta={meta} />
            ) : (
              <Panel>
                <div className="py-10 text-center text-sm text-slate-500">Select a sector to see its constituents.</div>
              </Panel>
            )}
          </div>
        </div>
      )}
    </>
  );
}

function SectorDetail({ sector, meta }: { sector: Sector; meta: MarketMeta | undefined }) {
  const rows: StockRow[] = sector.constituents.map((c) => ({ symbol: c.symbol, name: c.name, exchange: c.exchange, token: c.token, sector: null, quote: c.quote }));
  const live = useLiveQuotes(rows.map((r) => r.quote), meta?.market, { universe: true });
  return (
    <Panel
      title={`${sector.name} · ${sector.constituents.length} constituents`}
      subtitle={<Link to={`/market/indices/${sector.index.key}`} className="text-sky-300 hover:underline">{sector.index.name} →</Link>}
      actions={<Freshness quote={sector.quote} status={meta?.market} />}
      bodyClass="p-0"
    >
      <div className="p-3">
        <BreadthBar {...sector.breadth} />
      </div>
      <QuoteTable rows={rows.map((r, i) => ({ ...r, quote: live[i] ?? null }))} status={meta?.market} cols={['ltp', 'changePct', 'high', 'low', 'volume', 'updated']} />
    </Panel>
  );
}
