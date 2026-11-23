import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../../lib/api';
import { useDebounced, useResource } from '../../lib/hooks';
import { LIST_INDICES, liveStore, useMarketSubscription, useQuote, type MarketMeta, type MarketStatus } from '../../lib/market';
import { InstrumentPager, type InstrumentPage, type InstrumentRow } from '../../lib/instrument-pager';
import { fmtCompact, fmtPx, fmtTime } from '../../lib/format';
import { Badge, Button, ErrorBanner, Input, PageHeader, Panel, Select, cx } from '../../components/ui';
import { Change, FeedBanner, Freshness, MarketHeaderBadges, Stamp, toneOf } from '../../components/market/MarketUI';
import { useVirtualRange } from '../../components/market/useVirtualRange';

/** Row height (px) and rows mounted beyond the viewport. Overscan rows show cached prices only. */
const ROW_H = 40;
export const STOCKS_OVERSCAN = Number(import.meta.env.VITE_STOCKS_OVERSCAN ?? 8) || 8;
/** Keep offscreen rows' instruments declared this long so scrolling back does not resubscribe. */
export const STOCKS_RELEASE_GRACE_MS = Number(import.meta.env.VITE_STOCKS_RELEASE_GRACE_MS ?? 15_000) || 15_000;
const PAGE_SIZE = 100;
const GRID = 'grid grid-cols-[minmax(9rem,1.6fr)_6.5rem_6rem_5.5rem_5.5rem_5.5rem_5.5rem_6rem_5.5rem_8.5rem] items-center gap-x-2';

// One pager per tab: its page cache survives navigation, so revisiting the page reuses metadata.
const pager = new InstrumentPager(async (filterKey, page, pageSize, signal) => {
  const f = JSON.parse(filterKey) as Record<string, string>;
  return (await api.list<InstrumentRow>('/market/instruments', { ...f, page, pageSize }, { signal })) as unknown as InstrumentPage;
}, PAGE_SIZE);
if (typeof window !== 'undefined') (window as unknown as { __stocksStats?: unknown }).__stocksStats = pager.stats;

const Skel = ({ w = 'w-14' }: { w?: string }) => <span className={cx('inline-block h-3 animate-pulse rounded bg-ink-700', w)} aria-hidden />;

/** One row. Memoized + subscribed to its own instrument only: a tick re-renders this row, nothing else. */
const StockRowView = memo(function StockRowView({ row, top, status }: { row: InstrumentRow | null; top: number; status?: MarketStatus }) {
  const q = useQuote(row?.key ?? null);
  const slot = row ? liveStore.liveSlot(row.key) : null;
  const fetched = slot != null;
  return (
    <div role="row" className={cx(GRID, 'absolute left-0 right-0 border-b border-ink-800 px-3 text-sm hover:bg-ink-850')} style={{ top, height: ROW_H }}>
      <div role="cell" className="min-w-0">
        {row ? (
          <Link to={`/market/stocks/${row.symbol}`} className="block truncate">
            <span className="font-mono text-xs font-semibold text-white">{row.symbol}</span>
            <span className="ml-2 truncate text-xs text-slate-500">{row.name}</span>
          </Link>
        ) : (
          <Skel w="w-32" />
        )}
      </div>
      {q ? (
        <>
          <div role="cell" className={cx('text-right font-medium tabular-nums', toneOf(q.changePct))}>{fmtPx(q.ltp)}</div>
          <div role="cell" className={cx('text-right tabular-nums', toneOf(q.change))}>{q.change == null ? '—' : `${q.change > 0 ? '+' : ''}${fmtPx(q.change)}`}</div>
          <div role="cell" className="text-right"><Change change={q.change} pct={q.changePct} showAbs={false} /></div>
          <div role="cell" className="text-right tabular-nums text-slate-300">{fmtPx(q.open)}</div>
          <div role="cell" className="text-right tabular-nums text-slate-300">{fmtPx(q.high)}</div>
          <div role="cell" className="text-right tabular-nums text-slate-300">{fmtPx(q.low)}</div>
          <div role="cell" className="text-right tabular-nums text-slate-300">{fmtPx(q.prevClose)}</div>
          <div role="cell" className="text-right tabular-nums text-slate-300">{fmtCompact(q.volume)}</div>
          <div role="cell" className="flex items-center justify-end gap-1 text-[11px] text-slate-500">
            <span className="tabular-nums">{fmtTime(q.receivedAt)}</span>
            <Freshness quote={q} status={status} compact />
          </div>
        </>
      ) : fetched ? (
        <>
          <div role="cell" className="col-span-8 text-right text-xs text-slate-600">{slot === 'DEFERRED' ? 'Live data unavailable (subscription capacity reached)' : 'No quote received yet'}</div>
          <div role="cell" className="text-right"><Badge tone="slate">No data</Badge></div>
        </>
      ) : (
        <>
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} role="cell" className="text-right"><Skel w={i === 0 ? 'w-16' : 'w-12'} /></div>
          ))}
          <div role="cell" className="text-right"><Skel w="w-20" /></div>
        </>
      )}
    </div>
  );
});

export function StocksPage() {
  const [sp, setSp] = useSearchParams();
  const [q, setQ] = useState(sp.get('q') ?? '');
  const dq = useDebounced(q.trim(), 300);
  const index = sp.get('index') ?? 'NIFTY500';
  const sector = sp.get('sector') ?? '';
  const sort = (sp.get('sort') ?? 'symbol') as 'symbol' | 'name';
  const dir = (sp.get('dir') ?? 'asc') as 'asc' | 'desc';
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(sp);
    if (v) n.set(k, v);
    else n.delete(k);
    setSp(n, { replace: true });
  };
  useEffect(() => {
    if ((sp.get('q') ?? '') !== dq) set('q', dq);
  }, [dq]); // eslint-disable-line react-hooks/exhaustive-deps

  // Market status + feed health (cheap API status read; no instrument prices in it).
  const st = useResource(() => api.get<MarketMeta>('/market/status'), [], { intervalMs: 30_000, topics: ['resync'] });
  const meta = st.data;
  useEffect(() => liveStore.setMarketStatus(meta?.market), [meta?.market]);

  const filterKey = useMemo(() => JSON.stringify({ index, ...(sector ? { sector } : {}), ...(dq ? { q: dq } : {}), sort, dir }), [index, sector, dq, sort, dir]);
  useSyncExternalStore(
    (fn) => pager.subscribe(fn),
    () => pager.getVersion(),
  );
  useEffect(() => pager.setFilter(filterKey), [filterKey]);

  const scroller = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const range = useVirtualRange(scroller, pager.count, ROW_H, STOCKS_OVERSCAN);

  // Reset scroll position when the filter changes.
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [filterKey]);

  // Load metadata pages for whatever the user scrolled to (incl. scrollbar jumps); never duplicates.
  useEffect(() => {
    if (range.end >= range.start) pager.ensureRange(range.start, range.end);
  }, [range.start, range.end, filterKey]);

  // The table must be on screen (and the tab visible) for its rows to count as "visible".
  const [inView, setInView] = useState(true);
  const [tabVisible, setTabVisible] = useState(typeof document === 'undefined' || document.visibilityState !== 'hidden');
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(([e]) => setInView(!!e?.isIntersecting), { threshold: 0 });
    io.observe(el);
    const onVis = () => setTabVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVis);
    return () => {
      io.disconnect();
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  // Next page on demand: a sentinel just past the last loaded row (IntersectionObserver).
  useEffect(() => {
    const el = sentinel.current;
    const root = scroller.current;
    if (!el || !root || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(([e]) => e?.isIntersecting && pager.ensure(pager.loadedCount), { root, rootMargin: `${ROW_H * 10}px 0px` });
    io.observe(el);
    return () => io.disconnect();
  }, [filterKey, pager.loadedCount]);

  // ONE registration for the whole table: the truly visible rows (not overscan, not loaded pages).
  const visibleKeys: string[] = [];
  if (inView && tabVisible) for (let i = range.visibleStart; i <= range.visibleEnd; i++) {
    const r = pager.row(i);
    if (r) visibleKeys.push(r.key);
  }
  useMarketSubscription(visibleKeys, { quotes: true, graceMs: STOCKS_RELEASE_GRACE_MS });

  const rows: Array<{ i: number; row: InstrumentRow | null }> = [];
  for (let i = range.start; i <= range.end; i++) rows.push({ i, row: pager.row(i) });
  const sentinelTop = pager.loadedCount * ROW_H;

  const H = ({ k, children, right = true }: { k?: 'symbol' | 'name'; children: React.ReactNode; right?: boolean }) =>
    k ? (
      <button type="button" className={cx('inline-flex items-center gap-1 hover:text-white', right && 'justify-end', sort === k && 'text-white')} onClick={() => { const n = new URLSearchParams(sp); n.set('sort', k); n.set('dir', sort === k && dir === 'asc' ? 'desc' : 'asc'); setSp(n, { replace: true }); }}>
        {children}
        {sort === k && <span aria-hidden>{dir === 'asc' ? '↑' : '↓'}</span>}
      </button>
    ) : (
      <span className={right ? 'block text-right' : undefined}>{children}</span>
    );

  return (
    <>
      <PageHeader title="Stocks" subtitle="NSE cash-market equities. Prices load only for the rows on screen; scroll for more." actions={<MarketHeaderBadges meta={meta} />} />
      <FeedBanner feed={meta?.feed} status={meta?.market} className="mb-4" />
      <div className="mb-3 flex flex-wrap items-end gap-2">
        <Input className="w-64" placeholder="Search symbol or company…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search stocks" />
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
          {pager.sectors.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </Select>
        <Button size="sm" variant="ghost" onClick={() => pager.reset()}>Reload list</Button>
        <span className="ml-auto text-xs text-slate-500" aria-live="polite">
          {pager.total == null ? (pager.loading ? 'Loading…' : '') : `${pager.total} instruments · ${pager.loadedCount} loaded · ${visibleKeys.length} priced on screen`}
        </span>
      </div>
      <ErrorBanner error={pager.error ? { message: pager.error } : null} className="mb-3" />
      <Panel bodyClass="p-0">
        <div className="overflow-x-auto">
          <div className="min-w-[68rem]">
            <div role="row" className={cx(GRID, 'border-b border-ink-700 px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400')}>
              <H k="symbol" right={false}>Symbol</H>
              <H>LTP</H>
              <H>Chg</H>
              <H>% Chg</H>
              <H>Open</H>
              <H>High</H>
              <H>Low</H>
              <H>Prev close</H>
              <H>Volume</H>
              <H>Updated</H>
            </div>
            <div ref={scroller} role="table" aria-label="Stocks" aria-rowcount={pager.total ?? undefined} className="relative h-[calc(100vh-20rem)] min-h-[20rem] overflow-y-auto">
              {pager.total === 0 ? (
                <div className="p-6 text-center text-sm text-slate-500">{dq ? 'No matching stocks' : 'No instruments'}</div>
              ) : pager.total == null ? (
                <div className="relative" style={{ height: ROW_H * 12 }}>
                  {Array.from({ length: 12 }, (_, i) => (
                    <StockRowView key={i} row={null} top={i * ROW_H} status={meta?.market} />
                  ))}
                </div>
              ) : (
                <div className="relative" style={{ height: range.totalHeight }}>
                  {rows.map(({ i, row }) => (
                    <StockRowView key={row?.key ?? `s${i}`} row={row} top={i * ROW_H} status={meta?.market} />
                  ))}
                  <div ref={sentinel} className="absolute left-0 h-px w-full" style={{ top: sentinelTop }} aria-hidden />
                </div>
              )}
            </div>
          </div>
        </div>
      </Panel>
      <Stamp
        className="mt-2 block"
        at={meta?.feed.lastTickAt ?? meta?.feed.lastRestAt}
        label="Last market update"
        source="Every price shows its own time and freshness. Rows out of view keep their last cached price and stop streaming after a short grace period."
      />
    </>
  );
}
