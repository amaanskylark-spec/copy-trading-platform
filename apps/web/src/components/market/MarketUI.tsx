import { useEffect, useRef, useState, type ReactNode, useId } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { MarketFeedInfo, MarketQuote, MarketStatus } from '@ct/shared';
import { api } from '../../lib/api';
import { useDebounced } from '../../lib/hooks';
import { effectiveFreshness, useMarketConnected, useNow } from '../../lib/market';
import { fmtAgo, fmtDateTime, fmtPct, fmtSigned, fmtTime } from '../../lib/format';
import { Badge, Callout, cx, Dot, Input } from '../ui';

export const toneOf = (n: number | null | undefined) => (n == null || n === 0 ? 'text-slate-300' : n > 0 ? 'text-emerald-400' : 'text-rose-400');

export function Change({ change, pct, className, showAbs = true }: { change: number | null | undefined; pct: number | null | undefined; className?: string; showAbs?: boolean }) {
  const arrow = pct == null || pct === 0 ? '' : pct > 0 ? '▲ ' : '▼ ';
  return (
    <span className={cx('tabular-nums', toneOf(pct ?? change), className)}>
      {arrow}
      {showAbs && <>{fmtSigned(change)} </>}
      <span className={showAbs ? 'opacity-90' : ''}>{showAbs ? `(${fmtPct(pct)})` : fmtPct(pct)}</span>
    </span>
  );
}

const FRESH: Record<MarketQuote['freshness'], { tone: 'green' | 'amber' | 'slate' | 'blue'; label: string; help: string }> = {
  LIVE: { tone: 'green', label: 'Live', help: 'Real-time data from the exchange feed' },
  DELAYED: { tone: 'blue', label: 'Delayed', help: 'Provider supplies delayed data' },
  CACHED: { tone: 'slate', label: 'Last session', help: 'Market closed — last stored value from the most recent session' },
  STALE: { tone: 'amber', label: 'Stale', help: 'Market is open but this value has not updated recently (feed interruption)' },
};

/** Freshness badge with timestamp — shown on every market panel. */
export function Freshness({ quote, status, compact }: { quote: MarketQuote | null | undefined; status?: MarketStatus; compact?: boolean }) {
  const now = useNow(5000);
  const connected = useMarketConnected();
  if (!quote) return <Badge tone="slate" title="No data has been received for this instrument yet">No data</Badge>;
  const f = effectiveFreshness(quote, status, now, connected);
  const m = !connected && f === 'STALE' && status?.isOpen ? { ...FRESH.STALE, help: 'Live connection lost — showing the last received value' } : FRESH[f];
  const src = quote.source === 'STREAM' ? 'stream' : 'REST';
  const title = `${m.help}. Received ${fmtDateTime(quote.receivedAt)} IST via SmartAPI ${src}${quote.exchangeTime ? `; exchange time ${fmtDateTime(quote.exchangeTime)}` : ''}.`;
  return (
    <Badge tone={m.tone} title={title}>
      {f === 'LIVE' && <span className="relative mr-0.5 flex h-1.5 w-1.5"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" /><span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-emerald-400" /></span>}
      {m.label}
      {!compact && <span className="font-normal opacity-70">· {f === 'CACHED' ? fmtDateTime(quote.exchangeTime ?? quote.receivedAt) : fmtTime(quote.receivedAt)}</span>}
    </Badge>
  );
}

/** "Updated hh:mm:ss IST · source" footer stamp for panels. */
export function Stamp({ at, label = 'Updated', source, className }: { at: string | null | undefined; label?: string; source?: string; className?: string }) {
  useNow(10_000);
  return (
    <span className={cx('text-[11px] text-slate-500', className)} title={at ? new Date(at).toString() : undefined}>
      {label} {at ? `${fmtDateTime(at)} IST (${fmtAgo(at)})` : '— no data yet'}
      {source && <> · {source}</>}
    </span>
  );
}

export function MarketStatusPill({ status }: { status: MarketStatus | undefined }) {
  if (!status) return null;
  const tone = status.isOpen ? 'green' : status.phase === 'PRE_OPEN' ? 'amber' : 'slate';
  const next = status.nextOpen ? ` · opens ${new Date(status.nextOpen).toLocaleString('en-IN', { weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' })} IST` : '';
  return (
    <Badge tone={tone} title={`NSE calendar (schedule-based). Session date ${status.sessionDate}.${status.calendarKnown ? '' : ' Holiday calendar for this year is not bundled — weekday schedule only.'}`}>
      <Dot tone={tone} /> {status.label}
      <span className="font-normal opacity-70">{next}</span>
    </Badge>
  );
}

const FEED_TONE: Record<MarketFeedInfo['state'], 'green' | 'amber' | 'red' | 'slate' | 'blue'> = {
  STREAMING: 'green',
  POLLING: 'blue',
  CONNECTING: 'blue',
  DEGRADED: 'amber',
  WAITING_FOR_SESSION: 'amber',
  ERROR: 'red',
  NOT_CONFIGURED: 'slate',
  STOPPED: 'red',
};
const FEED_LABEL: Record<MarketFeedInfo['state'], string> = {
  STREAMING: 'Streaming',
  POLLING: 'REST',
  CONNECTING: 'Connecting',
  DEGRADED: 'Degraded',
  WAITING_FOR_SESSION: 'Waiting for session',
  ERROR: 'Feed error',
  NOT_CONFIGURED: 'Not configured',
  STOPPED: 'Worker offline',
};

export function FeedPill({ feed }: { feed: MarketFeedInfo | undefined }) {
  if (!feed) return null;
  return (
    <Badge tone={FEED_TONE[feed.state]} title={`${feed.providerLabel}${feed.sourceAccount ? ` via ${feed.sourceAccount.label}` : ''}. ${feed.message ?? ''}`}>
      <Dot tone={FEED_TONE[feed.state] === 'blue' ? 'blue' : FEED_TONE[feed.state]} /> {FEED_LABEL[feed.state]}
      {feed.state === 'STREAMING' && <span className="font-normal opacity-70">· {feed.subscribedCount} instr.</span>}
    </Badge>
  );
}

/** Explains why data is missing / not live. Never hidden when the feed is unhealthy. */
export function FeedBanner({ feed, status, className }: { feed: MarketFeedInfo | undefined; status?: MarketStatus; className?: string }) {
  if (!feed) return null;
  if (feed.state === 'NOT_CONFIGURED')
    return (
      <Callout tone="info" title="Market data source not configured" className={className}>
        {feed.message} No prices are shown until an authorised source is connected — nothing is simulated. <Link to="/settings" className="font-medium text-sky-300 underline">Open Settings → Market data</Link>
      </Callout>
    );
  if (feed.state === 'WAITING_FOR_SESSION')
    return (
      <Callout tone="warn" title="Waiting for the market-data session" className={className}>
        {feed.message} Values shown are the last stored ones and are labelled with their timestamps. <Link to="/accounts" className="font-medium underline">Go to Accounts</Link>
      </Callout>
    );
  if (feed.state === 'STOPPED')
    return (
      <Callout tone="warn" title="Market-data worker is offline" className={className}>
        {feed.message} Copy trading is unaffected.
      </Callout>
    );
  if ((feed.state === 'DEGRADED' || feed.state === 'ERROR') && status?.isOpen)
    return (
      <Callout tone={feed.state === 'ERROR' ? 'danger' : 'warn'} title={feed.state === 'ERROR' ? 'Market feed error' : 'Live stream interrupted'} className={className}>
        {feed.message} Prices may be stale — check the timestamp on each value.
      </Callout>
    );
  return null;
}

export function MarketHeaderBadges({ meta }: { meta: { market: MarketStatus; feed: MarketFeedInfo } | undefined }) {
  if (!meta) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <MarketStatusPill status={meta.market} />
      <FeedPill feed={meta.feed} />
    </div>
  );
}

export interface SearchHit {
  symbol: string;
  name: string;
  exchange: string;
  token: string;
  kind: 'STOCK' | 'INDEX';
  sector: string | null;
  indexKey: string | null;
}

/** Typeahead over the instrument universe (NSE equities + tracked indices). */
export function SymbolSearch({ onPick, placeholder = 'Search stocks or indices…', autoFocus, className, kinds }: { onPick?: (h: SearchHit) => void; placeholder?: string; autoFocus?: boolean; className?: string; kinds?: Array<'STOCK' | 'INDEX'> }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [active, setActive] = useState(0);
  const dq = useDebounced(q, 300);
  const nav = useNavigate();
  const box = useRef<HTMLDivElement>(null);
  const listId = useId();
  useEffect(() => {
    if (!dq.trim()) return setHits([]);
    // Server-side search; the previous request is aborted as soon as the query changes.
    const ctl = new AbortController();
    api
      .get<SearchHit[]>('/market/stocks/search', { q: dq }, { signal: ctl.signal })
      .then((h) => !ctl.signal.aborted && setHits(kinds ? h.filter((x) => kinds.includes(x.kind)) : h))
      .catch(() => !ctl.signal.aborted && setHits([]));
    return () => ctl.abort();
  }, [dq, kinds?.join()]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const h = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);
  const pick = (h: SearchHit) => {
    setOpen(false);
    setQ('');
    if (onPick) onPick(h);
    else nav(h.kind === 'INDEX' ? `/market/indices/${h.indexKey ?? h.symbol}` : `/market/stocks/${h.symbol}`);
  };
  return (
    <div ref={box} className={cx('relative', className)}>
      <Input
        value={q}
        autoFocus={autoFocus}
        placeholder={placeholder}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
          setActive(0);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') setActive((a) => Math.min(a + 1, hits.length - 1));
          else if (e.key === 'ArrowUp') setActive((a) => Math.max(a - 1, 0));
          else if (e.key === 'Enter' && hits[active]) {
            e.preventDefault();
            pick(hits[active]!);
          } else if (e.key === 'Escape') setOpen(false);
        }}
        aria-label="Search instruments"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open && hits.length > 0}
        aria-controls={listId}
        aria-activedescendant={open && hits[active] ? `${listId}-${active}` : undefined}
      />
      {open && hits.length > 0 && (
        <ul id={listId} role="listbox" aria-label="Matching instruments" className="absolute z-50 mt-1 max-h-80 w-full overflow-auto rounded-lg border border-ink-600 bg-ink-850 py-1 shadow-panel">
          {hits.map((h, i) => (
            <li key={`${h.exchange}:${h.token}`} id={`${listId}-${i}`} role="option" aria-selected={i === active}>
              <button type="button" tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(h)} className={cx('flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm', i === active ? 'bg-ink-700' : 'hover:bg-ink-800')}>
                <span className="w-28 shrink-0 font-mono text-xs text-white">{h.symbol}</span>
                <span className="flex-1 truncate text-slate-400">{h.name}</span>
                <Badge tone={h.kind === 'INDEX' ? 'violet' : 'slate'}>{h.kind === 'INDEX' ? 'Index' : h.exchange}</Badge>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function NotAvailable({ children = 'Not available from provider' }: { children?: ReactNode }) {
  return <span className="text-xs italic text-slate-500">{children}</span>;
}

/** Background intensity for a % change (heatmaps). */
export function heatColor(pct: number | null | undefined): string {
  if (pct == null || !Number.isFinite(pct)) return 'rgba(42,52,69,0.6)';
  const a = Math.min(1, Math.abs(pct) / 3);
  return pct >= 0 ? `rgba(16,185,129,${0.18 + a * 0.72})` : `rgba(244,63,94,${0.18 + a * 0.72})`;
}
