/**
 * Client market-data layer.
 *
 * REST gives the authoritative snapshot (with freshness + timestamps); Socket.IO `market:quotes`
 * ticks are merged on top for live updates. Components declare which instruments they display and
 * the union is sent to the server, which streams only those (plus what alerts need).
 * Nothing here can place orders.
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { pctChange, type CompactTick, type MarketFeedInfo, type MarketQuote, type MarketStatus } from '@ct/shared';
import { useRealtime } from './realtime';

export type { MarketQuote, MarketStatus, MarketFeedInfo };

export interface MarketMeta {
  market: MarketStatus;
  feed: MarketFeedInfo;
}

interface Tick {
  ltp: number;
  open: number | null;
  high: number | null;
  low: number | null;
  prevClose: number | null;
  volume: number | null;
  vwap: number | null;
  receivedAt: number;
  source: 'STREAM' | 'REST';
  totalBuyQty: number | null;
  totalSellQty: number | null;
}

type Sub = { keys: string[]; snap: string[]; universe: boolean };

class LiveStore {
  ticks = new Map<string, Tick>();
  private listeners = new Set<(keys: Set<string>) => void>();
  private subs = new Map<number, Sub>();
  private seq = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private send: ((s: Sub) => void) | null = null;

  setSender(fn: ((s: Sub) => void) | null) {
    this.send = fn;
    this.flush();
  }

  ingest(ticks: CompactTick[]) {
    const changed = new Set<string>();
    for (const t of ticks) {
      const key = `${t[0]}:${t[1]}`;
      this.ticks.set(key, { ltp: t[2], open: t[3], high: t[4], low: t[5], prevClose: t[6], volume: t[7], vwap: t[8], receivedAt: t[9], source: t[10] === 'S' ? 'STREAM' : 'REST', totalBuyQty: t[11], totalSellQty: t[12] });
      changed.add(key);
    }
    for (const l of this.listeners) l(changed);
  }

  listen(fn: (keys: Set<string>) => void) {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  register(s: Sub): () => void {
    const id = ++this.seq;
    this.subs.set(id, s);
    this.schedule();
    return () => {
      this.subs.delete(id);
      this.schedule();
    };
  }

  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 250);
  }

  flush() {
    if (!this.send) return;
    const keys = new Set<string>();
    const snap = new Set<string>();
    let universe = false;
    for (const s of this.subs.values()) {
      s.keys.forEach((k) => keys.add(k));
      s.snap.forEach((k) => snap.add(k));
      universe ||= s.universe;
    }
    this.send({ keys: [...keys].slice(0, 400), snap: [...snap].slice(0, 5), universe });
  }
}

const store = new LiveStore();
const Ctx = createContext(store);

export function MarketLiveProvider({ children }: { children: ReactNode }) {
  const { socket, connected } = useRealtime();
  useEffect(() => {
    if (!socket) return;
    const onQuotes = (t: CompactTick[]) => store.ingest(t);
    socket.on('market:quotes', onQuotes);
    return () => {
      socket.off('market:quotes', onQuotes);
    };
  }, [socket]);
  useEffect(() => {
    store.setSender(socket && connected ? (s) => socket.emit('market:subscribe', s) : null);
  }, [socket, connected]);
  return <Ctx.Provider value={store}>{children}</Ctx.Provider>;
}

export const qkey = (q: { exchange: string; token: string }) => `${q.exchange}:${q.token}`;

/** Declare instruments this component displays (server streams only what is declared). */
export function useMarketSubscription(keys: string[], opts: { snap?: string[]; universe?: boolean } = {}) {
  const s = useContext(Ctx);
  const sig = keys.join(',') + '|' + (opts.snap ?? []).join(',') + '|' + (opts.universe ? 1 : 0);
  useEffect(() => s.register({ keys, snap: opts.snap ?? [], universe: !!opts.universe }), [sig]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** Merge a live tick onto a REST snapshot. Derived fields are recomputed; nothing is invented. */
export function mergeTick(q: MarketQuote, t: Tick | undefined, status?: MarketStatus): MarketQuote {
  if (!t || t.receivedAt <= Date.parse(q.receivedAt)) return q;
  const prevClose = t.prevClose ?? q.prevClose;
  const volume = t.volume ?? q.volume;
  const vwap = t.vwap ?? q.vwap;
  return {
    ...q,
    ltp: t.ltp,
    open: t.open ?? q.open,
    high: t.high ?? q.high,
    low: t.low ?? q.low,
    prevClose,
    volume,
    vwap,
    totalBuyQty: t.totalBuyQty ?? q.totalBuyQty,
    totalSellQty: t.totalSellQty ?? q.totalSellQty,
    change: prevClose != null ? t.ltp - prevClose : null,
    changePct: pctChange(t.ltp, prevClose),
    tradedValue: vwap != null && volume != null ? vwap * volume : q.tradedValue,
    receivedAt: new Date(t.receivedAt).toISOString(),
    source: t.source,
    freshness: status && !status.isOpen ? 'CACHED' : 'LIVE',
  };
}

/** Re-render (throttled) when any of `keys` ticks; returns a getter for merged quotes. */
export function useLiveTicks(keys: string[], throttleMs = 400) {
  const s = useContext(Ctx);
  const [, setN] = useState(0);
  const keySet = useMemo(() => new Set(keys), [keys.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  const pending = useRef(false);
  useEffect(
    () =>
      s.listen((changed) => {
        let hit = false;
        for (const k of changed) if (keySet.has(k)) {
          hit = true;
          break;
        }
        if (!hit || pending.current) return;
        pending.current = true;
        setTimeout(() => {
          pending.current = false;
          setN((n) => n + 1);
        }, throttleMs);
      }),
    [s, keySet, throttleMs],
  );
  return (key: string) => s.ticks.get(key);
}

/** Subscribe + merge: pass REST quotes, get live quotes back. */
export function useLiveQuotes<T extends MarketQuote | null | undefined>(quotes: T[], status?: MarketStatus, opts: { snap?: string[]; universe?: boolean } = {}): T[] {
  const keys = quotes.filter((q): q is NonNullable<T> => !!q).map((q) => qkey(q as MarketQuote));
  useMarketSubscription(keys, opts);
  const tick = useLiveTicks(keys);
  return quotes.map((q) => (q ? (mergeTick(q as MarketQuote, tick(qkey(q as MarketQuote)), status) as T) : q));
}

/** Clock that re-renders every `ms` (for "x s ago" + stale detection). */
export function useNow(ms = 5000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** Client-side staleness: a LIVE quote that stopped updating during market hours becomes STALE. */
export function effectiveFreshness(q: MarketQuote, status: MarketStatus | undefined, now: number): MarketQuote['freshness'] {
  if (!status?.isOpen) return q.freshness === 'LIVE' ? 'CACHED' : q.freshness;
  if (q.freshness === 'LIVE' && now - Date.parse(q.receivedAt) > (q.source === 'STREAM' ? 30_000 : 120_000)) return 'STALE';
  return q.freshness;
}

// ─── Response shapes ───
export interface IndexItem {
  key: string;
  name: string;
  shortName: string;
  exchange: string;
  token: string;
  overview: boolean;
  constituentsKey?: string;
  hasConstituents: boolean;
  quote: MarketQuote | null;
}

export interface StockRow {
  symbol: string;
  name: string;
  exchange: string;
  token: string;
  sector: string | null;
  indices?: string[];
  quote: MarketQuote | null;
}

export interface Breadth {
  advances: number;
  declines: number;
  unchanged: number;
}

export const LIST_INDICES: Array<{ key: string; label: string }> = [
  { key: 'NIFTY50', label: 'NIFTY 50' },
  { key: 'NIFTYNEXT50', label: 'NIFTY NEXT 50' },
  { key: 'NIFTYMIDCAP50', label: 'NIFTY MIDCAP 50' },
  { key: 'BANKNIFTY', label: 'NIFTY BANK' },
  { key: 'FINNIFTY', label: 'NIFTY FIN SERVICE' },
  { key: 'NIFTYIT', label: 'NIFTY IT' },
  { key: 'NIFTY500', label: 'NIFTY 500' },
];
