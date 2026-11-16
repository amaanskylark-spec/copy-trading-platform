import { useNavigate, useSearchParams } from 'react-router-dom';
import { SECTORS, type MarketQuote } from '@ct/shared';
import { api } from '../../lib/api';
import { useResource } from '../../lib/hooks';
import { useLiveQuotes, type Breadth, type MarketMeta } from '../../lib/market';
import { fmtPct, fmtPx } from '../../lib/format';
import { ErrorBanner, Loading, PageHeader, Panel, Select } from '../../components/ui';
import { FeedBanner, Freshness, heatColor, MarketHeaderBadges, Stamp } from '../../components/market/MarketUI';
import { BreadthBar } from '../../components/market/Blocks';

interface HeatmapData {
  index: string;
  title: string;
  tiles: Array<{ symbol: string; name: string; sector: string | null; exchange: string; token: string; quote: MarketQuote | null }>;
  breadth: Breadth;
  asOf: string | null;
  sizingNote: string;
}

export function HeatmapPage() {
  const [sp, setSp] = useSearchParams();
  const index = sp.get('index') ?? 'NIFTY50';
  const nav = useNavigate();
  const r = useResource(() => api.list<never>('/market/heatmap', { index }) as unknown as Promise<{ data: HeatmapData; meta: MarketMeta }>, [index], { intervalMs: 30_000 });
  const d = r.data?.data;
  const meta = r.data?.meta;
  const live = useLiveQuotes((d?.tiles ?? []).map((t) => t.quote), meta?.market, { universe: true });
  const tiles = (d?.tiles ?? []).map((t, i) => ({ ...t, quote: live[i] ?? null })).sort((a, b) => (b.quote?.changePct ?? -1e9) - (a.quote?.changePct ?? -1e9));

  return (
    <>
      <PageHeader title="Market Heatmap" subtitle="Tiles coloured by % change from the previous close. Click a tile for stock details." actions={<MarketHeaderBadges meta={meta} />} />
      <FeedBanner feed={meta?.feed} status={meta?.market} className="mb-4" />
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <Select value={index} onChange={(e) => setSp({ index: e.target.value }, { replace: true })} className="w-56" aria-label="Heatmap universe">
          <option value="NIFTY50">NIFTY 50</option>
          <option value="BANKNIFTY">BANK NIFTY</option>
          <optgroup label="Sectors">
            {SECTORS.map((s) => (
              <option key={s.key} value={`SECTOR:${s.key}`}>
                {s.name}
              </option>
            ))}
          </optgroup>
        </Select>
        <div className="flex items-center gap-1 text-[11px] text-slate-400">
          <span>−3%</span>
          {[-3, -2, -1, -0.25, 0.25, 1, 2, 3].map((p) => (
            <span key={p} className="h-3 w-5 rounded-sm" style={{ background: heatColor(p) }} />
          ))}
          <span>+3%</span>
        </div>
      </div>
      <ErrorBanner error={r.error} className="mb-3" />
      {r.loading && !r.data ? (
        <Loading />
      ) : d ? (
        <Panel title={d.title} subtitle={d.sizingNote} actions={<div className="w-64"><BreadthBar {...d.breadth} /></div>}>
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4 md:grid-cols-6 xl:grid-cols-10">
            {tiles.map((t) => (
              <button
                key={t.symbol}
                type="button"
                onClick={() => nav(`/market/stocks/${t.symbol}`)}
                className="flex min-h-[72px] flex-col justify-between rounded-md p-2 text-left ring-1 ring-inset ring-black/20 transition-transform hover:scale-[1.03] focus:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
                style={{ background: heatColor(t.quote?.changePct) }}
                title={`${t.name}${t.sector ? ` · ${t.sector}` : ''}${t.quote ? ` · ₹${fmtPx(t.quote.ltp)} · updated ${new Date(t.quote.receivedAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })} IST` : ' · no data'}`}
              >
                <span className="truncate font-mono text-xs font-semibold text-white">{t.symbol}</span>
                <span className="text-sm font-semibold tabular-nums text-white">{t.quote ? fmtPct(t.quote.changePct) : '—'}</span>
                <span className="text-[10px] tabular-nums text-white/75">{t.quote ? fmtPx(t.quote.ltp) : 'no data'}</span>
              </button>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <Stamp at={d.asOf} label="Latest tile update" />
            {tiles[0]?.quote && <Freshness quote={tiles.reduce((m, t) => (t.quote && (!m || t.quote.receivedAt > m.receivedAt) ? t.quote : m), null as MarketQuote | null)} status={meta?.market} />}
          </div>
        </Panel>
      ) : null}
    </>
  );
}
