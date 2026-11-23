/**
 * Client market-data coordinator (framework-free so it can be unit tested).
 *
 * ONE instance per browser tab, bound to the ONE Socket.IO connection. Components never subscribe
 * individually: they register what they currently SHOW, and this store
 *   - sends the union of declared instruments to the server (`market:subscribe`), debounced, and
 *     only when the union actually changed (no duplicate subscriptions);
 *   - keeps released instruments declared for a short grace period, so scrolling back and forth
 *     does not churn broker subscriptions;
 *   - fetches cached quotes (GET /market/quotes) only for instruments that are visible and not
 *     already in the local cache — in batches, de-duplicated, and aborting requests whose rows
 *     scrolled away before the response arrived;
 *   - merges live ticks (`market:quotes {e, s, t}`), dropping out-of-order batches, and notifies
 *     only listeners of the instruments that changed (per-row updates, no page re-render);
 *   - on reconnect re-declares the visible set once and refetches visible quotes.
 * Nothing here talks to a broker or can place orders.
 */
import { pctChange, type CompactTick, type MarketQuote, type MarketStatus } from '@ct/shared';

export type LiveSlot = 'STREAMING' | 'DEFERRED' | 'NONE';
export interface QuoteItem {
  key: string;
  quote: MarketQuote | null;
  liveSlot: LiveSlot;
}
export interface Tick {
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
export type Sub = { keys: string[]; snap: string[]; universe: boolean };
export type QuoteFetcher = (keys: string[], signal: AbortSignal) => Promise<QuoteItem[]>;

export interface LiveStoreOptions {
  fetchQuotes?: QuoteFetcher;
  /** Max instruments declared to the server (server enforces its own cap too). */
  maxDeclared?: number;
  /** Reuse a fetched quote this long when no live tick refreshed it. */
  quoteTtlMs?: number;
  /** Debounce before (re)declaring the visible set. */
  declareDebounceMs?: number;
  /** Debounce before fetching quotes for newly visible rows. */
  fetchDebounceMs?: number;
  /** Max keys per GET /market/quotes. */
  quoteBatch?: number;
  /** A registration released sooner than this (rows that flashed past during a fast scroll) gets no grace. */
  minDwellMs?: number;
}

interface Registration {
  sub: Sub;
  quotes: boolean;
  graceMs: number;
  at: number;
}

export const QUOTE_KEY_RE = /^(NSE|BSE):\d{1,12}$/;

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

export class LiveStore {
  readonly ticks = new Map<string, Tick>();
  readonly quotes = new Map<string, { item: QuoteItem; fetchedAt: number }>();
  readonly stats = { declares: 0, quoteRequests: 0, quoteKeysRequested: 0, quoteCacheHits: 0, aborted: 0, tickBatches: 0, ticksIngested: 0, batchesDropped: 0 };
  connected = false;
  status: MarketStatus | undefined;

  private opts: Required<Omit<LiveStoreOptions, 'fetchQuotes'>> & { fetchQuotes?: QuoteFetcher };
  private regs = new Map<number, Registration>();
  private lingering = new Map<number, { reg: Registration; until: number }>();
  private seq = 0;
  private send: ((s: Sub) => void) | null = null;
  private lastSig = '';
  private declareTimer: ReturnType<typeof setTimeout> | null = null;
  private lingerTimer: ReturnType<typeof setTimeout> | null = null;
  private fetchTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = new Map<number, { keys: string[]; ctl: AbortController }>();
  private inFlightKeys = new Map<string, number>();
  private lastBatch: { e: number; s: number } | null = null;
  private versions = new Map<string, number>();
  private merged = new Map<string, { v: number; q: MarketQuote | null; st: MarketStatus | undefined }>();
  private keyListeners = new Map<string, Set<() => void>>();
  private anyListeners = new Set<(keys: Set<string>) => void>();
  private connListeners = new Set<() => void>();

  constructor(opts: LiveStoreOptions = {}) {
    this.opts = { maxDeclared: 400, quoteTtlMs: 20_000, declareDebounceMs: 250, fetchDebounceMs: 120, quoteBatch: 100, minDwellMs: 500, ...opts };
  }

  setFetcher(f: QuoteFetcher) {
    this.opts.fetchQuotes = f;
  }

  setMarketStatus(s: MarketStatus | undefined) {
    if (!s || (this.status && this.status.isOpen === s.isOpen && this.status.phase === s.phase)) {
      this.status = s ?? this.status;
      return;
    }
    this.status = s;
    this.merged.clear();
    this.notifyKeys(new Set(this.keyListeners.keys()));
  }

  /** Bind/unbind the socket sender. Binding (connect / reconnect) re-declares and refetches visible quotes once. */
  setSender(fn: ((s: Sub) => void) | null) {
    const wasConnected = this.connected;
    this.send = fn;
    this.connected = !!fn;
    this.lastSig = ''; // a new socket has no server-side state
    if (fn) {
      this.flushDeclare();
      if (!wasConnected) {
        // Anything we hold may have missed ticks while we were offline: refetch what is visible.
        for (const e of this.quotes.values()) e.fetchedAt = 0;
        this.scheduleFetch(0);
      }
    }
    this.merged.clear();
    for (const l of this.connListeners) l();
    this.notifyKeys(new Set(this.keyListeners.keys()));
  }

  // ─── Registration ───

  /**
   * Declare instruments a component displays. `quotes:true` also fetches cached quotes for them
   * (once; the cache is reused afterwards). Returns a release function; the instruments stay
   * declared for `graceMs` after release unless re-registered.
   */
  register(sub: Partial<Sub> & { keys: string[] }, o: { quotes?: boolean; graceMs?: number } = {}): () => void {
    const id = ++this.seq;
    const reg: Registration = {
      sub: { keys: sub.keys.filter((k) => QUOTE_KEY_RE.test(k)), snap: (sub.snap ?? []).filter((k) => QUOTE_KEY_RE.test(k)), universe: !!sub.universe },
      quotes: !!o.quotes,
      graceMs: o.graceMs ?? 0,
      at: Date.now(),
    };
    this.regs.set(id, reg);
    this.scheduleDeclare();
    if (reg.quotes) this.scheduleFetch();
    return () => {
      if (!this.regs.delete(id)) return;
      if (reg.graceMs > 0 && Date.now() - reg.at >= this.opts.minDwellMs) {
        this.lingering.set(id, { reg, until: Date.now() + reg.graceMs });
        this.scheduleLingerSweep();
      }
      this.scheduleDeclare();
      this.abortObsolete();
    };
  }

  /** Union of instruments currently declared (active + within grace). */
  declared(now = Date.now()): Sub {
    const keys = new Set<string>();
    const snap = new Set<string>();
    let universe = false;
    const add = (r: Registration) => {
      r.sub.keys.forEach((k) => keys.add(k));
      r.sub.snap.forEach((k) => snap.add(k));
      universe ||= r.sub.universe;
    };
    // Active registrations first so they win the cap over lingering ones.
    for (const r of this.regs.values()) add(r);
    for (const l of this.lingering.values()) if (l.until > now) add(l.reg);
    return { keys: [...keys].slice(0, this.opts.maxDeclared), snap: [...snap].slice(0, 5), universe };
  }

  /** Keys that are on screen right now (no grace) and want REST quotes. */
  visibleQuoteKeys(): Set<string> {
    const s = new Set<string>();
    for (const r of this.regs.values()) if (r.quotes) r.sub.keys.forEach((k) => s.add(k));
    return s;
  }

  private scheduleDeclare() {
    if (this.declareTimer) clearTimeout(this.declareTimer);
    this.declareTimer = setTimeout(() => this.flushDeclare(), this.opts.declareDebounceMs);
  }

  private scheduleLingerSweep() {
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    const next = Math.min(...[...this.lingering.values()].map((l) => l.until));
    if (!Number.isFinite(next)) return;
    this.lingerTimer = setTimeout(() => {
      const now = Date.now();
      for (const [id, l] of this.lingering) if (l.until <= now) this.lingering.delete(id);
      this.flushDeclare();
      this.scheduleLingerSweep();
    }, Math.max(0, next - Date.now()) + 5);
  }

  flushDeclare() {
    if (this.declareTimer) clearTimeout(this.declareTimer);
    this.declareTimer = null;
    if (!this.send) return;
    const d = this.declared();
    const sig = `${[...d.keys].sort().join(',')}|${[...d.snap].sort().join(',')}|${d.universe ? 1 : 0}`;
    if (sig === this.lastSig) return; // unchanged — no duplicate subscribe
    this.lastSig = sig;
    this.stats.declares++;
    this.send(d);
  }

  // ─── Quote cache / visible-row fetching ───

  private scheduleFetch(ms = this.opts.fetchDebounceMs) {
    if (this.fetchTimer) clearTimeout(this.fetchTimer);
    this.fetchTimer = setTimeout(() => void this.fetchVisible(), ms);
  }

  private isFresh(k: string, now: number): boolean {
    const e = this.quotes.get(k);
    if (!e || e.fetchedAt === 0) return false;
    if (now - e.fetchedAt < this.opts.quoteTtlMs) return true;
    const t = this.ticks.get(k);
    return !!t && t.receivedAt > e.fetchedAt; // live ticks keep it current
  }

  private abortObsolete() {
    const visible = this.visibleQuoteKeys();
    for (const [id, f] of this.inFlight) {
      if (f.keys.some((k) => visible.has(k))) continue;
      f.ctl.abort();
      this.stats.aborted++;
      this.inFlight.delete(id);
      for (const k of f.keys) if (this.inFlightKeys.get(k) === id) this.inFlightKeys.delete(k);
    }
  }

  async fetchVisible(): Promise<void> {
    this.fetchTimer = null;
    this.abortObsolete();
    const fetcher = this.opts.fetchQuotes;
    if (!fetcher) return;
    const now = Date.now();
    const need: string[] = [];
    for (const k of this.visibleQuoteKeys()) {
      if (this.inFlightKeys.has(k)) continue;
      if (this.isFresh(k, now)) {
        this.stats.quoteCacheHits++;
        continue;
      }
      need.push(k);
    }
    const jobs: Promise<void>[] = [];
    for (let i = 0; i < need.length; i += this.opts.quoteBatch) {
      const keys = need.slice(i, i + this.opts.quoteBatch);
      const id = ++this.seq;
      const ctl = new AbortController();
      this.inFlight.set(id, { keys, ctl });
      keys.forEach((k) => this.inFlightKeys.set(k, id));
      this.stats.quoteRequests++;
      this.stats.quoteKeysRequested += keys.length;
      jobs.push(
        fetcher(keys, ctl.signal)
          .then((items) => {
            if (ctl.signal.aborted) return;
            this.applyQuotes(items);
          })
          .catch(() => undefined)
          .finally(() => {
            this.inFlight.delete(id);
            for (const k of keys) if (this.inFlightKeys.get(k) === id) this.inFlightKeys.delete(k);
          }),
      );
    }
    await Promise.all(jobs);
  }

  /** Seed the cache from any REST payload that already contains quotes (index cards, watchlists…). */
  applyQuotes(items: QuoteItem[], at = Date.now()) {
    const changed = new Set<string>();
    for (const it of items) {
      this.quotes.set(it.key, { item: it, fetchedAt: at });
      changed.add(it.key);
    }
    this.notifyKeys(changed);
  }

  // ─── Live ticks ───

  /** Socket payload: `{e, s, t}` (epoch + sequence) — older batches are dropped. */
  ingestBatch(msg: { e: number; s: number; t: CompactTick[] } | CompactTick[]) {
    if (Array.isArray(msg)) return this.ingest(msg);
    if (this.lastBatch && msg.e === this.lastBatch.e && msg.s <= this.lastBatch.s) {
      this.stats.batchesDropped++;
      return;
    }
    this.lastBatch = { e: msg.e, s: msg.s };
    this.ingest(msg.t);
  }

  ingest(ticks: CompactTick[]) {
    this.stats.tickBatches++;
    const changed = new Set<string>();
    for (const t of ticks) {
      const key = `${t[0]}:${t[1]}`;
      const cur = this.ticks.get(key);
      if (cur && cur.receivedAt > t[9]) continue; // never go backwards
      this.ticks.set(key, { ltp: t[2], open: t[3], high: t[4], low: t[5], prevClose: t[6], volume: t[7], vwap: t[8], receivedAt: t[9], source: t[10] === 'S' ? 'STREAM' : 'REST', totalBuyQty: t[11], totalSellQty: t[12] });
      changed.add(key);
      this.stats.ticksIngested++;
    }
    if (changed.size) this.notifyKeys(changed);
  }

  // ─── Reads + listeners ───

  version(key: string) {
    return this.versions.get(key) ?? 0;
  }

  liveSlot(key: string): LiveSlot | null {
    return this.quotes.get(key)?.item.liveSlot ?? null;
  }

  /** Cached quote merged with the latest live tick. Stable object identity until it changes. */
  quote(key: string): MarketQuote | null {
    const v = this.version(key);
    const m = this.merged.get(key);
    if (m && m.v === v && m.st === this.status) return m.q;
    const base = this.quotes.get(key)?.item.quote ?? null;
    let q = base ? mergeTick(base, this.ticks.get(key), this.status) : null;
    if (q && q.freshness === 'LIVE' && (!this.connected || this.quotes.get(key)?.item.liveSlot === 'DEFERRED')) q = { ...q, freshness: 'STALE' };
    this.merged.set(key, { v, q, st: this.status });
    return q;
  }

  subscribeKey(key: string, fn: () => void) {
    let s = this.keyListeners.get(key);
    if (!s) this.keyListeners.set(key, (s = new Set()));
    s.add(fn);
    return () => {
      s!.delete(fn);
      if (!s!.size) this.keyListeners.delete(key);
    };
  }

  listen(fn: (keys: Set<string>) => void) {
    this.anyListeners.add(fn);
    return () => void this.anyListeners.delete(fn);
  }

  onConnection(fn: () => void) {
    this.connListeners.add(fn);
    return () => void this.connListeners.delete(fn);
  }

  private notifyKeys(keys: Set<string>) {
    for (const k of keys) {
      this.versions.set(k, (this.versions.get(k) ?? 0) + 1);
      this.keyListeners.get(k)?.forEach((f) => f());
    }
    for (const l of this.anyListeners) l(keys);
  }
}
