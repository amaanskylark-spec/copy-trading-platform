/**
 * Smart live market data + real-time paper P&L (integration, real PostgreSQL, no network):
 * quote → QuoteStore → PaperPnLService → NOTIFY payloads → checkpoints → /paper/pnl read models,
 * restart recovery of subscriptions, metadata/quote endpoints, server-authorized P&L rooms.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { INDICES, marketStatus, PNL_REALTIME_CHANNEL, type MarketStatus, type PnlAccountPositionsMessage, type PnlUserMessage } from '@ct/shared';
import type { ProviderQuote } from '@ct/market-data';
import { db, makeEngine, resetDb } from '../helpers/harness';
import { makeApi, register, apiAccount, type Client } from '../helpers/api';
import { QuoteStore } from '../../apps/worker/src/market/quote-store';
import { PaperPnLService, splitUserMessage } from '../../apps/worker/src/paper-pnl/service';
import { MarketDataSubscriptionManager } from '../../apps/worker/src/market-data/subscription-manager';
import { restoreSubscriptions } from '../../apps/worker/src/recovery/restore';
import { canJoinPnlRoom } from '../../apps/api/src/realtime/pnl-rooms';
import { PnlLiveCache } from '../../apps/api/src/modules/paper-pnl/live-cache';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// A simulated open session is *today's* session — otherwise on weekends/holidays sessionDate is the last trading day and fresh quotes read as STALE.
const OPEN: MarketStatus = (() => { const s = marketStatus(); return { ...s, phase: 'OPEN', isOpen: true, sessionDate: s.istDate } as MarketStatus; })();

const STOCKS = [
  { token: '2885', symbol: 'RELIANCE', name: 'Reliance Industries Ltd.' },
  { token: '11536', symbol: 'TCS', name: 'Tata Consultancy Services Ltd.' },
  { token: '1594', symbol: 'INFY', name: 'Infosys Ltd.' },
];

async function seedInstruments(extra = 0) {
  await db.marketInstrument.createMany({
    data: [
      ...STOCKS.map((s) => ({ exchange: 'NSE', token: s.token, symbol: s.symbol, tradingSymbol: `${s.symbol}-EQ`, name: s.name, kind: 'STOCK' as const, sector: 'Test', indices: ['NIFTY50', 'NIFTY500'], isin: null })),
      ...Array.from({ length: extra }, (_, i) => ({ exchange: 'NSE', token: String(500000 + i), symbol: `ZZ${String(i).padStart(4, '0')}`, tradingSymbol: `ZZ${i}-EQ`, name: `Filler Company ${i}`, kind: 'STOCK' as const, sector: 'Filler', indices: ['NIFTY500'], isin: null })),
      ...INDICES.map((i) => ({ exchange: i.exchange, token: i.token, symbol: i.key, tradingSymbol: i.name, name: i.name, kind: 'INDEX' as const, indices: [], indexKey: i.key })),
    ],
  });
}

let seq = 0;
async function paperFill(accountId: string, side: 'BUY' | 'SELL', qty: number, price: number, o: { token?: string; symbol?: string; isPaper?: boolean; requested?: number } = {}) {
  seq++;
  return db.order.create({
    data: {
      accountId,
      brokerOrderId: `P${Date.now()}${seq}`,
      isPaper: o.isPaper ?? true,
      symbol: o.symbol ?? 'RELIANCE',
      symbolToken: o.token ?? '2885',
      exchange: 'NSE',
      side,
      orderType: 'MARKET',
      productType: 'INTRADAY',
      requestedQuantity: o.requested ?? qty,
      filledQuantity: qty,
      averageFillPrice: price,
      status: o.requested && o.requested > qty ? 'PARTIALLY_FILLED' : 'FILLED',
    },
  });
}

const pq = (token: string, ltp: number, at = new Date()): ProviderQuote => ({ exchange: 'NSE', token, ltp, open: null, high: null, low: null, prevClose: null, volume: null, avgPrice: null, totalBuyQty: null, totalSellQty: null, week52High: null, week52Low: null, upperCircuit: null, lowerCircuit: null, depth: null, exchangeTime: at, fields: 'LTP' });

function makeService(store: QuoteStore, notes: Array<{ ch: string; payload: string }>, status: () => MarketStatus = () => OPEN) {
  const svc = new PaperPnLService({
    db,
    quote: (k) => store.get(k),
    status,
    resolveToken: () => null,
    notify: async (ch, payload) => void notes.push({ ch, payload }),
    charges: { bps: 0, perOrder: 0 },
    publishMs: 5,
    epoch: Date.now(),
  });
  store.onUpdate = (k) => svc.onQuote(k);
  return svc;
}
const userMsgs = (notes: Array<{ payload: string }>) => notes.map((n) => JSON.parse(n.payload)).filter((m) => !m.k) as PnlUserMessage[];
const lastFor = (notes: Array<{ payload: string }>, accountId: string) => userMsgs(notes).flatMap((m) => m.a).filter((a) => a[0] === accountId).at(-1)!;

let api: ReturnType<typeof makeApi>;
let c: Client;
let accA: string;
let accB: string;
beforeEach(async () => {
  await resetDb();
  await seedInstruments();
  api = makeApi(makeEngine());
  c = await register(api.agent, 'pnl');
  accA = (await apiAccount(c, 'CHILD')).id;
  accB = (await apiAccount(c, 'CHILD')).id;
});

describe('server-side mark-to-market (PaperPnLService)', () => {
  it('P&L goes up and down with ticks, from FILLED quantity (not requested), and is published without any browser', async () => {
    await paperFill(accA, 'BUY', 6, 2500, { requested: 10 }); // partial fill: only 6 count
    const store = new QuoteStore(() => ({ symbol: 'RELIANCE', kind: 'STOCK' }));
    const notes: Array<{ ch: string; payload: string }> = [];
    const svc = makeService(store, notes);
    await svc.reload();
    expect(svc.consumers().map((x) => x.ref.token)).toEqual(['2885']);

    store.apply(pq('2885', 2510), 'STREAM');
    await sleep(30);
    expect(notes.every((n) => n.ch === PNL_REALTIME_CHANNEL)).toBe(true);
    expect(lastFor(notes, accA)[2]).toBe('60.00'); // (2510 − 2500) × 6
    store.apply(pq('2885', 2490, new Date(Date.now() + 1000)), 'STREAM');
    await sleep(30);
    expect(lastFor(notes, accA)[2]).toBe('-60.00');
    expect(lastFor(notes, accA)[8]).toBe('LIVE');

    // Position snapshot for the authorized pnl:account room.
    const pos = notes.map((n) => JSON.parse(n.payload)).filter((m) => m.k === 'p') as PnlAccountPositionsMessage[];
    expect(pos.at(-1)!.p[0]![2]).toBe(6);
  });

  it('a tick for an instrument nobody holds costs nothing; ticks are coalesced (no per-tick work or DB writes)', async () => {
    await paperFill(accA, 'BUY', 1, 100, { token: '11536', symbol: 'TCS' });
    const store = new QuoteStore(() => undefined);
    const notes: Array<{ ch: string; payload: string }> = [];
    const svc = makeService(store, notes);
    await svc.reload();
    for (let i = 0; i < 50; i++) store.apply(pq('1594', 1500 + i, new Date(Date.now() + i)), 'STREAM'); // unrelated
    for (let i = 0; i < 50; i++) store.apply(pq('11536', 100 + i, new Date(Date.now() + i)), 'STREAM');
    await sleep(40);
    expect(svc.stats.quoteEvents).toBe(50);
    expect(svc.stats.revaluations).toBeLessThanOrEqual(3);
    expect(await db.paperPnlSnapshot.count()).toBe(0); // persistence only at checkpoints
  });

  it('stale quotes keep the last valuation and are flagged — never labelled live', async () => {
    await paperFill(accA, 'BUY', 2, 100);
    const store = new QuoteStore(() => undefined);
    const notes: Array<{ ch: string; payload: string }> = [];
    const svc = makeService(store, notes);
    await svc.reload();
    store.apply(pq('2885', 110, new Date(Date.now() - 10 * 60_000)), 'STREAM', new Date(Date.now() - 10 * 60_000));
    svc.touchAll();
    await sleep(30);
    const t = lastFor(notes, accA);
    expect(t[2]).toBe('20.00');
    expect(t[8]).toBe('STALE');
  });

  it('paper and live P&L stay separate: live-broker fills are never valued here', async () => {
    await paperFill(accA, 'BUY', 1, 100);
    await paperFill(accB, 'BUY', 1000, 1, { isPaper: false });
    const store = new QuoteStore(() => undefined);
    const svc = makeService(store, []);
    await svc.reload();
    expect(svc.status().accounts).toBe(1);
    expect([...svc.positions.values()].every((p) => p.accountId === accA)).toBe(true);
  });

  it('checkpoints persist snapshots (only when changed) and the API serves them with filters', async () => {
    await paperFill(accA, 'BUY', 10, 100);
    await paperFill(accA, 'SELL', 4, 110); // realized +40 today
    await paperFill(accB, 'SELL', 5, 200); // short
    const store = new QuoteStore(() => undefined);
    const svc = makeService(store, []);
    await svc.reload();
    store.apply(pq('2885', 120), 'STREAM');
    await sleep(20);
    svc.revalue();
    expect(await svc.checkpoint()).toBe(2);
    expect(await svc.checkpoint()).toBe(0); // unchanged → no write
    const accts = await c.get('/paper/pnl/accounts?range=today');
    expect(accts.status).toBe(200);
    const a = accts.body.data.find((x: { accountId: string }) => x.accountId === accA);
    expect(a).toMatchObject({ realized: '40.00', unrealized: '120.00', net: '160.00', openPositions: 1, realizedToday: '40.00' });
    const b = accts.body.data.find((x: { accountId: string }) => x.accountId === accB);
    expect(b.unrealized).toBe('400.00'); // short: (200 − 120) × 5
    const one = await c.get(`/paper/pnl/summary?scope=account&accountId=${accA}&range=7d`);
    expect(one.body.data.totals.net).toBe('160.00');
    const pos = await c.get(`/paper/pnl/accounts/${accA}/positions`);
    expect(pos.body.data.positions[0]).toMatchObject({ symbol: 'RELIANCE', quantity: 6 });
  });

  it('overlapping groups never double count; each group shows its members', async () => {
    await paperFill(accA, 'BUY', 1, 100);
    await paperFill(accB, 'BUY', 1, 100);
    const g1 = await db.copyGroup.create({ data: { userId: c.userId, name: 'G1', members: { create: [{ childAccountId: accA }, { childAccountId: accB }] } } });
    const g2 = await db.copyGroup.create({ data: { userId: c.userId, name: 'G2', members: { create: [{ childAccountId: accA }] } } });
    const store = new QuoteStore(() => undefined);
    const notes: Array<{ ch: string; payload: string }> = [];
    const svc = makeService(store, notes);
    await svc.reload();
    store.apply(pq('2885', 110), 'STREAM');
    await sleep(30);
    const m = userMsgs(notes).at(-1)!;
    expect(m.t[1]).toBe('20.00'); // A + B once each
    expect(m.g.find((g) => g[0] === g1.id)![2]).toBe('20.00');
    expect(m.g.find((g) => g[0] === g2.id)![2]).toBe('10.00');
    await svc.checkpoint();
    const sum = await c.get('/paper/pnl/summary');
    expect(sum.body.data.totals).toMatchObject({ unrealized: '20.00', accounts: 2 });
    const groups = await c.get('/paper/pnl/groups');
    const total = groups.body.data.reduce((n: number, g: { unrealized: string }) => n + Number(g.unrealized), 0);
    expect(total).toBe(30); // group rows overlap by design; the totals above do not
    const gOnly = await c.get(`/paper/pnl/summary?scope=group&groupId=${g2.id}`);
    expect(gOnly.body.data.totals.unrealized).toBe('10.00');
  });

  it('restart restores subscriptions for open positions and active alerts from the database', async () => {
    await paperFill(accA, 'BUY', 3, 100, { token: '11536', symbol: 'TCS' });
    await paperFill(accB, 'BUY', 2, 100);
    await paperFill(accB, 'SELL', 2, 105); // closed → not needed
    await db.marketAlert.create({ data: { userId: c.userId, exchange: 'NSE', token: '1594', symbol: 'INFY', kind: 'STOCK', type: 'PRICE_ABOVE', threshold: 2000, dedupeKey: `t-${Date.now()}` } });
    // "restart": brand-new manager + service, no browser connected
    const manager = new MarketDataSubscriptionManager({ provider: 'angel_one', capacity: 1000, graceMs: 30_000 });
    const svc = makeService(new QuoteStore(() => undefined), []);
    const r = await restoreSubscriptions(db, manager, svc, []);
    expect(r).toMatchObject({ positions: 1, alerts: 1, frontend: 0 });
    const d = manager.desired();
    expect(d.has('NSE:11536')).toBe(true);
    expect(d.has('NSE:1594')).toBe(true);
    expect(d.has('NSE:2885')).toBe(false);
    expect(d.has('NSE:99926000')).toBe(true); // index cards
  });

  it('large P&L payloads are split under the NOTIFY limit', () => {
    const a = Array.from({ length: 400 }, (_, i) => [`acc-${i}-xxxxxxxxxxxxxxxxxxxxxxxxxxxxx`, '1.00', '2.00', '0.00', 1, 0, 0, null, 'LIVE', '1.00'] as PnlUserMessage['a'][number]);
    const parts = splitUserMessage({ v: 1, e: 1, s: 1, u: 'U', at: 1, t: ['0', '0', '0', 0, 0, 'LIVE'], a, g: [] });
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.length < 8000)).toBe(true);
    const cache = new PnlLiveCache();
    for (const p of parts) cache.apply(JSON.parse(p));
    expect(cache.user('U')!.accounts.size).toBe(400);
  });
});

describe('P&L endpoints: validation, authorization, no market side effects', () => {
  it('filters never create market subscriptions or touch the broker', async () => {
    const before = await db.marketSubscription.count();
    for (const q of ['', '?range=7d', '?range=30d', `?scope=account&accountId=${accA}`, '?range=custom&from=2026-11-01&to=2026-11-20']) {
      for (const ep of ['summary', 'accounts', 'groups', 'history']) expect((await c.get(`/paper/pnl/${ep}${q}`)).status).toBe(200);
    }
    expect(await db.marketSubscription.count()).toBe(before);
    expect(await db.marketDataSnapshot.count()).toBe(0);
  });

  it('cannot read another user’s account or group; invalid filters are 400', async () => {
    const other = await register(api.agent, 'other');
    expect((await other.get(`/paper/pnl/summary?scope=account&accountId=${accA}`)).status).toBe(404);
    expect((await other.get(`/paper/pnl/accounts/${accA}/positions`)).status).toBe(404);
    expect((await c.get('/paper/pnl/summary?range=custom')).status).toBe(400);
    expect((await c.get('/paper/pnl/summary?range=forever')).status).toBe(400);
    expect((await api.agent.get('/api/v1/paper/pnl/summary')).status).toBe(401);
  });

  it('socket P&L rooms are server-authorized', async () => {
    const other = await register(api.agent, 'other2');
    expect(await canJoinPnlRoom(db, c.userId, 'account', accA)).toBe(`pnl:account:${accA}`);
    expect(await canJoinPnlRoom(db, other.userId, 'account', accA)).toBeNull();
    expect(await canJoinPnlRoom(db, other.userId, 'user', c.userId)).toBeNull();
    expect(await canJoinPnlRoom(db, c.userId, 'group', 'not-a-uuid')).toBeNull();
  });
});

describe('metadata / quote endpoints (lazy Stocks page)', () => {
  it('thousands of instruments are paged as metadata only — no prices in the list', async () => {
    await resetDb();
    await seedInstruments(2500);
    c = await register(api.agent, 'pg');
    const r1 = await c.get('/market/instruments?index=NIFTY500&pageSize=100');
    expect(r1.status).toBe(200);
    expect(r1.body.meta.total).toBe(2503);
    expect(r1.body.data).toHaveLength(100);
    expect(r1.body.data[0]).not.toHaveProperty('ltp');
    expect(r1.body.data[0]).not.toHaveProperty('quote');
    const r26 = await c.get('/market/instruments?index=NIFTY500&pageSize=100&page=26');
    expect(r26.body.data).toHaveLength(3);
    expect(r26.body.meta.hasMore).toBe(false);
    expect((await c.get('/market/instruments?pageSize=1000')).status).toBe(400);
  });

  it('search: exact symbol first, then prefix/partial name, limited, indexed (pg_trgm)', async () => {
    const r = await c.get('/market/instruments/search?q=tcs&limit=5');
    expect(r.body.data[0].symbol).toBe('TCS');
    const name = await c.get('/market/instruments/search?q=consult');
    expect(name.body.data.map((x: { symbol: string }) => x.symbol)).toContain('TCS');
    expect((await c.get('/market/instruments/search?q=')).status).toBe(400);
    expect((await c.get('/market/instruments/search?q=a&limit=500')).status).toBe(400);
    const idx = await db.$queryRaw<Array<{ indexname: string }>>`SELECT indexname FROM pg_indexes WHERE tablename = 'market_instruments' AND indexdef ILIKE '%gin_trgm_ops%'`;
    expect(idx.length).toBeGreaterThanOrEqual(2);
  });

  it('quotes endpoint: visible keys only (≤100), cached values with liveSlot, never invents a price', async () => {
    const keys = Array.from({ length: 101 }, (_, i) => `NSE:${i + 1}`).join(',');
    expect((await c.get(`/market/quotes?keys=${keys}`)).status).toBe(400);
    const r = await c.get('/market/quotes?keys=NSE:2885,NSE:11536');
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual([
      { key: 'NSE:2885', quote: null, liveSlot: 'NONE' },
      { key: 'NSE:11536', quote: null, liveSlot: 'NONE' },
    ]);
  });

  it('health + subscription-status report the worker as offline honestly', async () => {
    const h = await c.get('/market/health');
    expect(h.status).toBe(200);
    expect(h.body.data.ok).toBe(false);
    expect(h.body.data.checks.find((x: { name: string }) => x.name === 'market-worker').ok).toBe(false);
    const s = await c.get('/market/subscription-status');
    expect(s.body.data).toMatchObject({ workerAlive: false, subscribedOnBroker: 0 });
  });
});
