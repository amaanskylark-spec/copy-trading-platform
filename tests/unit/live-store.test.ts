/**
 * Client coordination (apps/web/src/lib/{live-store,instrument-pager,pnl-live}.ts) — the browser
 * side of "visible-only" market data, exercised without a DOM.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompactTick, MarketQuote, MarketStatus, AccountPnlDto, PnlUserMessage } from '@ct/shared';
import { LiveStore, type QuoteItem } from '../../apps/web/src/lib/live-store';
import { InstrumentPager, type InstrumentPage } from '../../apps/web/src/lib/instrument-pager';
import { computeRange } from '../../apps/web/src/components/market/useVirtualRange';
import { liveAccountRow, PnlLiveStore, totalsOf } from '../../apps/web/src/lib/pnl-live';

const OPEN: MarketStatus = { phase: 'OPEN', isOpen: true, label: 'Market open', istDate: '2026-11-23', sessionDate: '2026-11-23', nextOpen: null, holiday: false, calendarKnown: true, source: 'NSE_CALENDAR', at: '2026-11-23T05:00:00Z' } as MarketStatus;

const quote = (key: string, ltp = 100, at = Date.now() - 1000): MarketQuote =>
  ({ exchange: key.split(':')[0], token: key.split(':')[1], symbol: key, name: key, kind: 'STOCK', ltp, open: 99, high: 101, low: 98, prevClose: 99, change: ltp - 99, changePct: ((ltp - 99) / 99) * 100, volume: 1, vwap: 100, tradedValue: 100, week52High: null, week52Low: null, upperCircuit: null, lowerCircuit: null, totalBuyQty: null, totalSellQty: null, depth: null, exchangeTime: null, receivedAt: new Date(at).toISOString(), source: 'STREAM', sessionDate: '2026-11-23', freshness: 'LIVE' }) as MarketQuote;
const tick = (key: string, ltp: number, at: number): CompactTick => [key.split(':')[0]!, key.split(':')[1]!, ltp, 99, 101, 98, 99, 10, 100, at, 'S', null, null] as CompactTick;

function harness(opts: ConstructorParameters<typeof LiveStore>[0] = {}) {
  const calls: string[][] = [];
  const aborted: string[][] = [];
  const fetchQuotes = vi.fn(async (keys: string[], signal: AbortSignal): Promise<QuoteItem[]> => {
    calls.push(keys);
    await new Promise((r) => setTimeout(r, 50));
    if (signal.aborted) {
      aborted.push(keys);
      throw new Error('aborted');
    }
    return keys.map((k) => ({ key: k, quote: quote(k), liveSlot: 'STREAMING' as const }));
  });
  const sent: Array<{ keys: string[]; snap: string[]; universe: boolean }> = [];
  const store = new LiveStore({ fetchQuotes, declareDebounceMs: 20, fetchDebounceMs: 10, quoteTtlMs: 60_000, minDwellMs: 0, ...opts });
  store.setMarketStatus(OPEN);
  store.setSender((s) => sent.push(s));
  return { store, calls, aborted, sent, fetchQuotes };
}
const keysOf = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `NSE:${1000 + from + i}`);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('visible-only market data (client coordinator)', () => {
  it('thousands of rows → quotes requested only for the ~15 visible rows (not the list, not overscan)', async () => {
    const { store, calls, sent } = harness();
    const r = computeRange(4000, 600, 5000, 40, 8); // 5000-row list scrolled to row 100
    expect(r.end - r.start + 1).toBeLessThanOrEqual(15 + 16 + 1);
    const visible = keysOf(r.visibleStart, r.visibleEnd);
    store.register({ keys: visible }, { quotes: true });
    await vi.advanceTimersByTimeAsync(200);
    expect(calls.flat().length).toBe(visible.length);
    expect(visible.length).toBeLessThanOrEqual(16);
    expect(sent.at(-1)!.keys.length).toBe(visible.length);
    expect(sent.at(-1)!.universe).toBe(false);
  });

  it('offscreen rows are not subscribed once their grace period ends', async () => {
    const { store, sent } = harness();
    const release = store.register({ keys: keysOf(0, 9) }, { quotes: true, graceMs: 1000 });
    await vi.advanceTimersByTimeAsync(100);
    release();
    store.register({ keys: keysOf(50, 59) }, { quotes: true, graceMs: 1000 });
    await vi.advanceTimersByTimeAsync(100);
    expect(sent.at(-1)!.keys).toEqual(expect.arrayContaining(keysOf(0, 9))); // still in grace
    await vi.advanceTimersByTimeAsync(1100);
    expect(sent.at(-1)!.keys.sort()).toEqual(keysOf(50, 59).sort());
  });

  it('rows that only flashed past during a fast scroll get no grace (min dwell)', async () => {
    const { store, sent } = harness({ minDwellMs: 300 });
    for (let i = 0; i < 20; i++) {
      const rel = store.register({ keys: keysOf(i * 10, i * 10 + 9) }, { quotes: true, graceMs: 10_000 });
      await vi.advanceTimersByTimeAsync(16);
      rel();
    }
    store.register({ keys: keysOf(500, 509) }, { quotes: true, graceMs: 10_000 });
    await vi.advanceTimersByTimeAsync(400);
    expect(sent.at(-1)!.keys.sort()).toEqual(keysOf(500, 509).sort());
  });

  it('revisiting rows reuses the quote cache (no new request)', async () => {
    const { store, calls } = harness();
    let rel = store.register({ keys: keysOf(0, 9) }, { quotes: true });
    await vi.advanceTimersByTimeAsync(200);
    rel();
    rel = store.register({ keys: keysOf(100, 109) }, { quotes: true });
    await vi.advanceTimersByTimeAsync(200);
    rel();
    store.register({ keys: keysOf(0, 9) }, { quotes: true }); // scroll back
    await vi.advanceTimersByTimeAsync(200);
    expect(calls.length).toBe(2);
    expect(store.stats.quoteCacheHits).toBeGreaterThanOrEqual(10);
    expect(store.quote('NSE:1000')!.ltp).toBe(100);
  });

  it('obsolete requests are aborted when their rows scroll away before the response', async () => {
    const { store, aborted } = harness();
    const rel = store.register({ keys: keysOf(0, 9) }, { quotes: true });
    await vi.advanceTimersByTimeAsync(15); // request in flight
    rel();
    store.register({ keys: keysOf(200, 209) }, { quotes: true });
    await vi.advanceTimersByTimeAsync(200);
    expect(aborted.length).toBe(1);
    expect(store.stats.aborted).toBe(1);
    expect(store.quote('NSE:1000')).toBeNull();
    expect(store.quote('NSE:1200')).not.toBeNull();
  });

  it('shared instrument across components/pages → declared once, fetched once', async () => {
    const { store, calls, sent } = harness();
    store.register({ keys: ['NSE:2885', 'NSE:11536'] }, { quotes: true }); // stocks table
    store.register({ keys: ['NSE:2885'] }, { quotes: true }); // watchlist widget
    store.register({ keys: ['NSE:2885'] }); // detail header
    await vi.advanceTimersByTimeAsync(200);
    expect(calls.flat().filter((k) => k === 'NSE:2885').length).toBe(1);
    expect(sent.at(-1)!.keys.filter((k) => k === 'NSE:2885').length).toBe(1);
  });

  it('re-declaring an unchanged set sends nothing (no duplicate subscriptions)', async () => {
    const { store, sent } = harness();
    const keys = keysOf(0, 9);
    let rel = store.register({ keys }, { quotes: true });
    await vi.advanceTimersByTimeAsync(100);
    const n = sent.length;
    for (let i = 0; i < 10; i++) {
      rel();
      rel = store.register({ keys }, { quotes: true });
      await vi.advanceTimersByTimeAsync(30);
    }
    expect(sent.length).toBe(n);
  });

  it('per-row updates: a tick notifies only listeners of that instrument; out-of-order batches dropped', async () => {
    const { store } = harness();
    store.register({ keys: ['NSE:1', 'NSE:2'] }, { quotes: true });
    await vi.advanceTimersByTimeAsync(200);
    const hits: string[] = [];
    store.subscribeKey('NSE:1', () => hits.push('1'));
    store.subscribeKey('NSE:2', () => hits.push('2'));
    const now = Date.now();
    store.ingestBatch({ e: 1, s: 5, t: [tick('NSE:1', 120, now)] });
    store.ingestBatch({ e: 1, s: 4, t: [tick('NSE:2', 1, now)] }); // older batch
    expect(hits).toEqual(['1']);
    expect(store.quote('NSE:1')!.ltp).toBe(120);
    expect(store.quote('NSE:1')!.freshness).toBe('LIVE');
    expect(store.stats.batchesDropped).toBe(1);
  });

  it('disconnect marks live prices stale; reconnect re-declares once and refetches visible quotes', async () => {
    const { store, sent, calls } = harness();
    store.register({ keys: keysOf(0, 4) }, { quotes: true });
    await vi.advanceTimersByTimeAsync(200);
    store.ingest([tick('NSE:1000', 101, Date.now())]);
    expect(store.quote('NSE:1000')!.freshness).toBe('LIVE');
    store.setSender(null); // socket dropped
    expect(store.quote('NSE:1000')!.freshness).toBe('STALE');
    const sentBefore = sent.length;
    const callsBefore = calls.length;
    const newSocket: typeof sent = [];
    store.setSender((s) => newSocket.push(s)); // reconnected (new socket id)
    await vi.advanceTimersByTimeAsync(200);
    expect(newSocket.length).toBe(1);
    expect(newSocket[0]!.keys.sort()).toEqual(keysOf(0, 4).sort());
    expect(sent.length).toBe(sentBefore);
    expect(calls.length).toBe(callsBefore + 1);
  });

  it('every displayed price carries a timestamp + freshness; deferred instruments never show as live', async () => {
    const fetchQuotes = async (keys: string[]) => keys.map((k) => ({ key: k, quote: quote(k), liveSlot: (k === 'NSE:2' ? 'DEFERRED' : 'STREAMING') as QuoteItem['liveSlot'] }));
    const store = new LiveStore({ fetchQuotes, fetchDebounceMs: 0 });
    store.setMarketStatus(OPEN);
    store.setSender(() => undefined);
    store.register({ keys: ['NSE:1', 'NSE:2'] }, { quotes: true });
    await vi.advanceTimersByTimeAsync(50);
    for (const k of ['NSE:1', 'NSE:2']) {
      const q = store.quote(k)!;
      expect(q.receivedAt).toBeTruthy();
      expect(['LIVE', 'DELAYED', 'CACHED', 'STALE']).toContain(q.freshness);
    }
    expect(store.quote('NSE:2')!.freshness).toBe('STALE');
  });
});

describe('instrument metadata pager (virtualized Stocks)', () => {
  function pager(total = 2500) {
    const reqs: Array<{ f: string; page: number }> = [];
    const p = new InstrumentPager(async (f, page, size, signal): Promise<InstrumentPage> => {
      reqs.push({ f, page });
      await new Promise((r) => setTimeout(r, 30));
      if (signal.aborted) throw new Error('aborted');
      const rows = Array.from({ length: Math.max(0, Math.min(size, total - (page - 1) * size)) }, (_, i) => {
        const n = (page - 1) * size + i;
        return { key: `NSE:${n}`, exchange: 'NSE', token: String(n), symbol: `S${n}`, name: `Stock ${n}`, sector: null, indices: [], kind: 'STOCK' as const };
      });
      return { data: rows, meta: { page, pageSize: size, total, hasMore: page * size < total, sectors: [] } };
    }, 100);
    return { p, reqs };
  }

  it('scrolling loads the next page on demand, never the same page twice', async () => {
    const { p, reqs } = pager();
    p.setFilter('{"index":"NIFTY500"}');
    p.ensure(0);
    p.ensure(5);
    await vi.advanceTimersByTimeAsync(50);
    expect(reqs.length).toBe(1);
    expect(p.total).toBe(2500);
    expect(p.loadedCount).toBe(100);
    p.ensureRange(90, 130); // scrolled near the end of page 1
    p.ensureRange(95, 135);
    await vi.advanceTimersByTimeAsync(50);
    expect(reqs.map((r) => r.page)).toEqual([1, 2]);
    expect(p.row(150)!.symbol).toBe('S150');
  });

  it('a new search aborts obsolete page requests; returning to a filter reuses its cached pages', async () => {
    const { p, reqs } = pager();
    p.setFilter('A');
    await vi.advanceTimersByTimeAsync(50);
    p.setFilter('B');
    p.setFilter('C'); // rapid typing → B aborted
    await vi.advanceTimersByTimeAsync(50);
    expect(p.stats.aborted).toBe(1);
    p.setFilter('A');
    await vi.advanceTimersByTimeAsync(50);
    expect(reqs.filter((r) => r.f === 'A').length).toBe(1);
    expect(p.loadedCount).toBe(100);
  });
});

describe('P&L live updates (client)', () => {
  const row = (id: string, o: Partial<AccountPnlDto> = {}): AccountPnlDto => ({ accountId: id, displayName: id, broker: 'PAPER', realized: '100.00', charges: '0.00', unrealized: '10.00', net: '110.00', openPositions: 1, staleQuotes: 0, unpriced: 0, status: 'LIVE', quoteAsOf: null, computedAt: null, groupIds: [], realizedToday: '40.00', chargesToday: '0.00', ...o });

  it('applies the live tuple in place: today component swapped, past days kept', () => {
    const r = liveAccountRow(row('A'), ['A', '55.00', '-5.00', '1.00', 2, 0, 0, Date.now(), 'LIVE', '300.00'], true);
    expect(r.realized).toBe('115.00');
    expect(r.unrealized).toBe('-5.00');
    expect(r.net).toBe('109.00');
    const outside = liveAccountRow(row('A'), ['A', '55.00', '-5.00', '1.00', 2, 0, 0, null, 'LIVE', '300.00'], false);
    expect(outside.realized).toBe('100.00');
  });

  it('totals never double count an account listed twice (overlapping groups)', () => {
    expect(totalsOf([row('A'), row('B'), row('A')]).accounts).toBe(2);
    expect(totalsOf([row('A'), row('A')]).net).toBe('110.00');
  });

  it('drops out-of-order messages and notifies only affected accounts; rooms re-joined once on reconnect', () => {
    const s = new PnlLiveStore();
    const seen: string[] = [];
    s.subscribe('a:A', () => seen.push('A'));
    s.subscribe('a:B', () => seen.push('B'));
    const msg = (seq: number, accs: string[]): PnlUserMessage => ({ v: 1, e: 1, s: seq, u: 'U', at: Date.now(), t: ['0', '0', '0', 0, 0, 'FLAT'], a: accs.map((id) => [id, '0', String(seq), '0', 1, 0, 0, null, 'LIVE', '0']), g: [] });
    s.applyUser(msg(2, ['A']));
    s.applyUser(msg(1, ['A', 'B'])); // older: A ignored, B is new to us
    expect(s.accounts.get('A')!.t[2]).toBe('2');
    expect(seen).toEqual(['A', 'B']);
    const emitted: unknown[] = [];
    const sock = { emit: (ev: string, m: unknown) => emitted.push([ev, m]) };
    s.setSocket(sock);
    const r1 = s.want('account', 'A');
    const r2 = s.want('account', 'A'); // second consumer shares the room
    expect(emitted.length).toBe(1);
    s.setSocket(null);
    s.setSocket(sock); // reconnect
    expect(emitted.length).toBe(2);
    r1();
    r2();
    expect(emitted.at(-1)).toEqual(['pnl:leave', { room: 'pnl:account:A' }]);
  });
});
