/**
 * Client market-data layer.
 *
 * REST gives the authoritative snapshot (with freshness + timestamps); Socket.IO `market:quotes`
 * ticks are merged on top for live updates. Components declare which instruments they display and
 * the union is sent to the server, which streams only those (plus what alerts need).
 * Nothing here can place orders.
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { CompactTick, MarketFeedInfo, MarketQuote, MarketStatus } from '@ct/shared';
import { useRealtime } from './realtime';
import { api } from './api';
import { LiveStore, mergeTick, type QuoteItem, type Tick } from './live-store';

export type { MarketQuote, MarketStatus, MarketFeedInfo, QuoteItem };
export { mergeTick };

export interface MarketMeta {
  market: MarketStatus;
  feed: MarketFeedInfo;
}

/** The tab's single market-data coordinator (one socket, one declared set, one quote cache). */
export const liveStore = new LiveStore({
  fetchQuotes: (keys, signal) => api.get<QuoteItem[]>('/market/quotes', { keys: keys.join(',') }, { signal }),
});
if (typeof window !== 'undefined') (window as unknown as { __marketStats?: unknown }).__marketStats = liveStore.stats;
const Ctx = createContext(liveStore);

export function MarketLiveProvider({ children }: { children: ReactNode }) {
  const { socket, connected } = useRealtime();
  useEffect(() => {
    if (!socket) return;
    const onQuotes = (m: { e: number; s: number; t: CompactTick[] } | CompactTick[]) => liveStore.ingestBatch(m);
    socket.on('market:quotes', onQuotes);
    return () => {
      socket.off('market:quotes', onQuotes);
    };
  }, [socket]);
  useEffect(() => {
    liveStore.setSender(socket && connected ? (s) => socket.emit('market:subscribe', s) : null);
  }, [socket, connected]);
  return <Ctx.Provider value={liveStore}>{children}</Ctx.Provider>;
}

export const qkey = (q: { exchange: string; token: string }) => `${q.exchange}:${q.token}`;

/** Declare instruments this component displays (server streams only what is declared). */
export function useMarketSubscription(keys: string[], opts: { snap?: string[]; universe?: boolean; quotes?: boolean; graceMs?: number } = {}) {
  const s = useContext(Ctx);
  const sig = keys.join(',') + '|' + (opts.snap ?? []).join(',') + '|' + (opts.universe ? 1 : 0) + (opts.quotes ? 'q' : '');
  useEffect(() => s.register({ keys, snap: opts.snap ?? [], universe: !!opts.universe }, { quotes: opts.quotes, graceMs: opts.graceMs }), [sig]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** Per-instrument subscription to the shared store: only this component re-renders when `key` changes. */
export function useQuote(key: string | null): MarketQuote | null {
  const s = useContext(Ctx);
  useSyncExternalStore(
    (fn) => (key ? s.subscribeKey(key, fn) : () => undefined),
    () => (key ? s.version(key) : 0),
  );
  return key ? s.quote(key) : null;
}

/** Socket connection state as seen by the market store (disconnected ⇒ live prices shown as stale). */
export function useMarketConnected() {
  const s = useContext(Ctx);
  return useSyncExternalStore(
    (fn) => s.onConnection(fn),
    () => s.connected,
  );
}

/** Re-render (throttled) when any of `keys` ticks; returns a getter for raw ticks. */
export function useLiveTicks(keys: string[], throttleMs = 400) {
  const s = useContext(Ctx);
  const [, setN] = useState(0);
  const keySet = useMemo(() => new Set(keys), [keys.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  const pending = useRef(false);
  useEffect(() => {
    const kick = () => {
      if (pending.current) return;
      pending.current = true;
      setTimeout(() => {
        pending.current = false;
        setN((n) => n + 1);
      }, throttleMs);
    };
    const offA = s.listen((changed) => {
      for (const k of changed) if (keySet.has(k) && s.ticks.has(k)) return kick();
    });
    const offB = s.onConnection(kick);
    return () => {
      offA();
      offB();
    };
  }, [s, keySet, throttleMs]);
  return (key: string): Tick | undefined => s.ticks.get(key);
}

/** Subscribe + merge: pass REST quotes, get live quotes back. */
export function useLiveQuotes<T extends MarketQuote | null | undefined>(quotes: T[], status?: MarketStatus, opts: { snap?: string[]; universe?: boolean } = {}): T[] {
  const s = useContext(Ctx);
  const keys = quotes.filter((q): q is NonNullable<T> => !!q).map((q) => qkey(q as MarketQuote));
  useMarketSubscription(keys, opts);
  const tick = useLiveTicks(keys);
  const connected = s.connected;
  return quotes.map((q) => {
    if (!q) return q;
    const m = mergeTick(q as MarketQuote, tick(qkey(q as MarketQuote)), status);
    return (!connected && m.freshness === 'LIVE' && status?.isOpen ? { ...m, freshness: 'STALE' } : m) as T;
  });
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
export function effectiveFreshness(q: MarketQuote, status: MarketStatus | undefined, now: number, connected = true): MarketQuote['freshness'] {
  if (!status?.isOpen) return q.freshness === 'LIVE' ? 'CACHED' : q.freshness;
  if (!connected && q.freshness === 'LIVE') return 'STALE'; // no live connection ⇒ never claim live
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
