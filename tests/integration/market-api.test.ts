/**
 * Market-data module integration: REST endpoints (market, watchlists, alerts), background alert
 * evaluation (duplicate prevention), subscription demand, and isolation from copy trading.
 * Uses seeded instruments/snapshots and a mock history provider — no live data, no network.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { INDICES, marketStatus, RANGE_INTERVAL, type Candle } from '@ct/shared';
import { MarketDataError, type MarketDataProvider } from '@ct/market-data';
import { db, makeEngine, resetDb, type Engine } from '../helpers/harness';
import { makeApi, register, type Client } from '../helpers/api';
import { newAlertRunnerState, runAlertCycle } from '../../apps/worker/src/market/alerts-runner';
import { computeDemand } from '../../apps/worker/src/market/demand';
import type { SnapshotRow } from '../../apps/worker/src/market/quote-store';

const STOCKS = [
  { token: '2885', symbol: 'RELIANCE', name: 'Reliance Industries Ltd.', sector: 'Oil Gas & Consumable Fuels', indices: ['NIFTY50', 'NIFTY500'], ltp: 2500, prevClose: 2450, volume: 1_000_000 },
  { token: '1333', symbol: 'HDFCBANK', name: 'HDFC Bank Ltd.', sector: 'Financial Services', indices: ['NIFTY50', 'NIFTY500', 'BANKNIFTY'], ltp: 1600, prevClose: 1650, volume: 3_000_000 },
  { token: '11536', symbol: 'TCS', name: 'Tata Consultancy Services Ltd.', sector: 'Information Technology', indices: ['NIFTY50', 'NIFTY500', 'NIFTYIT'], ltp: 4000, prevClose: 3960, volume: 500_000 },
  { token: '1594', symbol: 'INFY', name: 'Infosys Ltd.', sector: 'Information Technology', indices: ['NIFTY50', 'NIFTY500', 'NIFTYIT'], ltp: 1500, prevClose: 1530, volume: 2_000_000 },
  { token: '99999', symbol: 'NOQUOTE', name: 'No Quote Ltd.', sector: null, indices: ['NIFTY500'], ltp: null, prevClose: null, volume: null },
];

async function seedMarket(session = marketStatus().sessionDate) {
  await db.marketInstrument.createMany({
    data: [
      ...STOCKS.map((s) => ({ exchange: 'NSE', token: s.token, symbol: s.symbol, tradingSymbol: `${s.symbol}-EQ`, name: s.name, kind: 'STOCK' as const, sector: s.sector, indices: s.indices, isin: null })),
      ...INDICES.map((i) => ({ exchange: i.exchange, token: i.token, symbol: i.key, tradingSymbol: i.name, name: i.name, kind: 'INDEX' as const, indices: [], indexKey: i.key })),
    ],
  });
  const now = new Date();
  await db.marketDataSnapshot.createMany({
    data: [
      ...STOCKS.filter((s) => s.ltp != null).map((s) => ({
        exchange: 'NSE',
        token: s.token,
        symbol: s.symbol,
        kind: 'STOCK' as const,
        ltp: s.ltp!,
        open: s.prevClose,
        high: Math.max(s.ltp!, s.prevClose!) + 5,
        low: Math.min(s.ltp!, s.prevClose!) - 5,
        prevClose: s.prevClose,
        change: s.ltp! - s.prevClose!,
        changePct: ((s.ltp! - s.prevClose!) / s.prevClose!) * 100,
        volume: BigInt(s.volume!),
        avgPrice: s.ltp,
        tradedValue: s.ltp! * s.volume!,
        receivedAt: now,
        source: 'REST' as const,
        sessionDate: session,
      })),
      { exchange: 'NSE', token: '99926000', symbol: 'NIFTY50', kind: 'INDEX' as const, ltp: 25100, prevClose: 25000, change: 100, changePct: 0.4, open: 25010, high: 25150, low: 24980, receivedAt: now, source: 'REST' as const, sessionDate: session },
    ],
  });
}

const candles: Candle[] = Array.from({ length: 30 }, (_, i) => ({ time: 1_790_000_000 + i * 86_400, open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i, volume: 1000 }));
function mockHistory(): MarketDataProvider & { calls: number; fail?: MarketDataError } {
  const p = {
    id: 'mock',
    label: 'Mock (tests only)',
    calls: 0,
    fail: undefined as MarketDataError | undefined,
    capabilities: { quotes: false, historicalCandles: true, streaming: false, marketDepth: false, marketStatus: false, fundamentals: false, marketCap: false, latency: 'NONE' as const, maxQuoteBatch: 0 },
    async getHistoricalCandles() {
      p.calls++;
      if (p.fail) throw p.fail;
      return candles;
    },
  };
  return p as unknown as MarketDataProvider & { calls: number; fail?: MarketDataError };
}

let e: Engine;
let api: ReturnType<typeof makeApi>;
let history: ReturnType<typeof mockHistory>;
let c: Client;
beforeEach(async () => {
  await resetDb();
  await seedMarket();
  e = makeEngine();
  history = mockHistory();
  api = makeApi(e, {}, { market: { historyProvider: history } });
  c = await register(api.agent, 'mkt');
});

describe('market endpoints', () => {
  it('requires authentication', async () => {
    expect((await api.agent.get('/api/v1/market/indices')).status).toBe(401);
    expect((await api.agent.get('/api/v1/watchlists')).status).toBe(401);
  });

  it('indices: overview cards with honest feed state (NOT_CONFIGURED, no fake values)', async () => {
    const r = await c.get('/market/indices?scope=overview');
    expect(r.status).toBe(200);
    expect(r.body.data.map((i: { key: string }) => i.key)).toEqual(expect.arrayContaining(['NIFTY50', 'SENSEX', 'BANKNIFTY', 'FINNIFTY', 'NIFTYIT', 'NIFTYMIDCAP50', 'NIFTYNEXT50', 'INDIAVIX']));
    expect(r.body.meta.feed.state).toBe('NOT_CONFIGURED');
    const nifty = r.body.data.find((i: { key: string }) => i.key === 'NIFTY50');
    expect(nifty.quote).toMatchObject({ ltp: 25100, prevClose: 25000, source: 'REST' });
    expect(nifty.quote.receivedAt).toBeTruthy();
    expect(['LIVE', 'STALE', 'CACHED', 'DELAYED']).toContain(nifty.quote.freshness);
    expect(r.body.data.find((i: { key: string }) => i.key === 'SENSEX').quote).toBeNull(); // nothing received → null, not invented
  });

  it('index detail lists constituents with breadth', async () => {
    const r = await c.get('/market/indices/NIFTY50');
    expect(r.status).toBe(200);
    expect(r.body.data.constituents).toHaveLength(4);
    expect(r.body.data.breadth).toEqual({ advances: 2, declines: 2, unchanged: 0 });
    expect((await c.get('/market/indices/NOPE')).status).toBe(404);
  });

  it('stocks: search, filter, sort, paginate', async () => {
    const s = await c.get('/market/stocks/search?q=tata');
    expect(s.body.data[0].symbol).toBe('TCS');
    const it = await c.get('/market/stocks?index=NIFTYIT&sort=changePct&dir=desc');
    expect(it.body.data.map((x: { symbol: string }) => x.symbol)).toEqual(['TCS', 'INFY']);
    const all = await c.get('/market/stocks?index=NIFTY500&sort=ltp&dir=desc&pageSize=2&page=1');
    expect(all.body.meta.total).toBe(5);
    expect(all.body.data.map((x: { symbol: string }) => x.symbol)).toEqual(['TCS', 'RELIANCE']);
    const sector = await c.get(`/market/stocks?index=NIFTY500&sector=${encodeURIComponent('Information Technology')}`);
    expect(sector.body.data).toHaveLength(2);
    const nq = await c.get('/market/stocks?index=NIFTY500&q=NOQUOTE');
    expect(nq.body.data[0].quote).toBeNull();
  });

  it('stock detail: quote, membership, and explicit "not available" for unsupported fields', async () => {
    const r = await c.get('/market/stocks/RELIANCE');
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ symbol: 'RELIANCE', sector: 'Oil Gas & Consumable Fuels', marketCap: null, fundamentals: null });
    expect(r.body.data.unavailable.marketCap).toMatch(/not provided/i);
    expect((await c.get('/market/stocks/RELIANCE/quote')).body.data.ltp).toBe(2500);
    expect((await c.get('/market/stocks/UNKNOWNX')).status).toBe(404);
  });

  it('movers: gainers, losers, most active by volume and value (latest session only)', async () => {
    const g = await c.get('/market/gainers?index=NIFTY50');
    expect(g.body.data.map((x: { symbol: string }) => x.symbol)).toEqual(['RELIANCE', 'TCS']);
    const l = await c.get('/market/losers?index=NIFTY50');
    expect(l.body.data.map((x: { symbol: string }) => x.symbol)).toEqual(['HDFCBANK', 'INFY']);
    const v = await c.get('/market/most-active?index=NIFTY50&by=volume');
    expect(v.body.data[0].symbol).toBe('HDFCBANK');
    const val = await c.get('/market/most-active?index=NIFTY50&by=value');
    expect(val.body.data[0].symbol).toBe('HDFCBANK'); // 1600 × 3M > 2500 × 1M
    // A stale snapshot from an older session is excluded from rankings.
    await db.marketDataSnapshot.update({ where: { exchange_token: { exchange: 'NSE', token: '2885' } }, data: { sessionDate: '2020-01-01' } });
    await new Promise((r) => setTimeout(r, 1100)); // snapshot read cache is 1 s
    const g2 = await c.get('/market/gainers?index=NIFTY50');
    expect(g2.body.data.map((x: { symbol: string }) => x.symbol)).toEqual(['TCS']);
  });

  it('heatmap and sectors', async () => {
    const h = await c.get('/market/heatmap?index=NIFTY50');
    expect(h.body.data.tiles).toHaveLength(4);
    expect(h.body.data.sizingNote).toMatch(/market cap/i);
    const it = await c.get('/market/heatmap?index=SECTOR:IT');
    expect(it.body.data.tiles.map((t: { symbol: string }) => t.symbol).sort()).toEqual(['INFY', 'TCS']);
    const s = await c.get('/market/sectors');
    expect(s.body.data.length).toBeGreaterThanOrEqual(10);
    const it2 = s.body.data.find((x: { key: string }) => x.key === 'IT');
    expect(it2.constituents).toHaveLength(2);
  });

  it('history: candles from the provider, cached, and labelled; provider errors map to honest statuses', async () => {
    const r = await c.get('/market/stocks/TCS/history?range=1M');
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ interval: RANGE_INTERVAL['1M'], range: '1M', cached: false });
    expect(r.body.data.candles).toHaveLength(30);
    const again = await c.get('/market/stocks/TCS/history?range=1M');
    expect(again.body.data.cached).toBe(true);
    expect(history.calls).toBe(1);
    // Failure after a cached value: stale cache is served, clearly flagged.
    history.fail = new MarketDataError('RATE_LIMITED', 'slow down');
    const idx = await c.get('/market/indices/NIFTY50/history?range=1D');
    expect(idx.status).toBe(429);
    history.fail = new MarketDataError('NOT_CONFIGURED', 'No source');
    expect((await c.get('/market/stocks/INFY/history?range=6M')).status).toBe(503);
    expect((await c.get('/market/stocks/INFY/history?range=2Y')).status).toBe(400);
  });

  it('history without a configured source returns 503 (never synthetic candles)', async () => {
    const plain = makeApi(e);
    const u = await register(plain.agent, 'mkt2');
    const r = await u.get('/market/stocks/TCS/history?range=1M');
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe('MARKET_DATA_UNAVAILABLE');
  });

  it('news: filters by category / symbol and only returns headline + link metadata', async () => {
    await db.marketNews.createMany({
      data: [
        { hash: 'h1', feedKey: 'et-markets', source: 'ET', title: 'Sensex up', url: 'https://e.com/1', publishedAt: new Date(), categories: ['MARKET', 'INDEX'], symbols: [] },
        { hash: 'h2', feedKey: 'nse-announcements', source: 'NSE', title: 'TCS: Board meeting', url: 'https://e.com/2', publishedAt: new Date(), categories: ['CORPORATE'], symbols: ['TCS'] },
      ],
    });
    const all = await c.get('/market/news');
    expect(all.body.meta.total).toBe(2);
    expect(Object.keys(all.body.data[0])).not.toContain('content');
    expect((await c.get('/market/news?category=CORPORATE')).body.data.map((n: { title: string }) => n.title)).toEqual(['TCS: Board meeting']);
    expect((await c.get('/market/news?symbol=tcs')).body.data).toHaveLength(1);
    expect((await c.get('/market/news?category=BOGUS')).status).toBe(400);
  });

  it('settings: only ANGEL_ONE accounts can be a market-data source', async () => {
    const paper = await c.post('/accounts', { broker: 'PAPER', accountRole: 'CHILD', clientCode: 'PX1', displayName: 'P' });
    const r = await c.put('/market/settings', { sourceAccountId: paper.body.data.id });
    expect(r.status).toBe(422);
    const g = await c.get('/market/settings');
    expect(g.body.data).toMatchObject({ sourceAccountId: null, candidates: [] });
  });
});

describe('watchlists', () => {
  it('CRUD, add/remove, duplicates, ordering and per-user isolation', async () => {
    const w = await c.post('/watchlists', { name: 'Core' });
    expect(w.status).toBe(201);
    const id = w.body.data.id;
    expect((await c.post('/watchlists', { name: 'Core' })).status).toBe(409);
    const add = await c.post(`/watchlists/${id}/stocks`, { symbol: 'tcs' });
    expect(add.status).toBe(201);
    await c.post(`/watchlists/${id}/stocks`, { symbol: 'RELIANCE' });
    await c.post(`/watchlists/${id}/stocks`, { symbol: 'NIFTY50' }); // indices are allowed
    expect((await c.post(`/watchlists/${id}/stocks`, { symbol: 'TCS' })).status).toBe(409);
    expect((await c.post(`/watchlists/${id}/stocks`, { symbol: 'NOPE' })).status).toBe(404);

    let list = (await c.get('/watchlists')).body.data[0];
    expect(list.stocks.map((s: { symbol: string }) => s.symbol)).toEqual(['TCS', 'RELIANCE', 'NIFTY50']);
    expect(list.stocks[0].quote.ltp).toBe(4000);

    const order = [...list.stocks].reverse().map((s: { id: string }) => s.id);
    const ren = await c.patch(`/watchlists/${id}`, { name: 'Renamed', stockOrder: order });
    expect(ren.status).toBe(200);
    expect(ren.body.data.name).toBe('Renamed');
    expect(ren.body.data.stocks.map((s: { symbol: string }) => s.symbol)).toEqual(['NIFTY50', 'RELIANCE', 'TCS']);

    const tcs = ren.body.data.stocks.find((s: { symbol: string }) => s.symbol === 'TCS');
    expect((await c.del(`/watchlists/${id}/stocks/${tcs.id}`)).status).toBe(200);
    list = (await c.get('/watchlists')).body.data[0];
    expect(list.stocks).toHaveLength(2);

    const other = await register(api.agent, 'other');
    expect((await other.get('/watchlists')).body.data).toEqual([]);
    expect((await other.patch(`/watchlists/${id}`, { name: 'x' })).status).toBe(404);
    expect((await other.post(`/watchlists/${id}/stocks`, { symbol: 'INFY' })).status).toBe(404);
    expect((await other.del(`/watchlists/${id}`)).status).toBe(404);

    expect((await c.del(`/watchlists/${id}`)).status).toBe(200);
    expect(await db.watchlistStock.count()).toBe(0);
  });
});

describe('market alerts', () => {
  const status = () => ({ isOpen: true, sessionDate: marketStatus().sessionDate });
  const store = (ltp: number, extra: Partial<SnapshotRow> = {}) => ({
    get: (key: string) =>
      key === 'NSE:11536'
        ? ({ exchange: 'NSE', token: '11536', ltp, high: 4010, low: 3950, prevClose: 3960, changePct: ((ltp - 3960) / 3960) * 100, volume: 500_000, receivedAt: new Date(), sessionDate: status().sessionDate, ...extra } as SnapshotRow)
        : undefined,
  });

  it('validation: type/instrument compatibility, thresholds, duplicates, expiry', async () => {
    expect((await c.post('/market-alerts', { symbol: 'TCS', type: 'INDEX_LEVEL_CROSS', threshold: 4000 })).status).toBe(422);
    expect((await c.post('/market-alerts', { symbol: 'NIFTY50', type: 'VOLUME_ABOVE', threshold: 10 })).status).toBe(422);
    expect((await c.post('/market-alerts', { symbol: 'NOPE', type: 'PRICE_ABOVE', threshold: 10 })).status).toBe(404);
    expect((await c.post('/market-alerts', { symbol: 'TCS', type: 'PRICE_ABOVE', threshold: -1 })).status).toBe(400);
    expect((await c.post('/market-alerts', { symbol: 'TCS', type: 'PRICE_ABOVE', threshold: 4100, expiresAt: '2020-01-01T00:00:00Z' })).status).toBe(400);
    const ok = await c.post('/market-alerts', { symbol: 'TCS', type: 'PRICE_ABOVE', threshold: 4100 });
    expect(ok.status).toBe(201);
    const dup = await c.post('/market-alerts', { symbol: 'TCS', type: 'PRICE_ABOVE', threshold: 4100 });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('DUPLICATE_ALERT');
    expect((await c.post('/market-alerts', { symbol: 'NIFTY50', type: 'INDEX_LEVEL_CROSS', threshold: 25200 })).status).toBe(201);
  });

  it('backend evaluation fires once per session, records history, and never touches orders', async () => {
    const a = (await c.post('/market-alerts', { symbol: 'TCS', type: 'PRICE_ABOVE', threshold: 4100, repeat: 'DAILY' })).body.data;
    const st = newAlertRunnerState();
    expect((await runAlertCycle(db, store(4050), status(), st)).triggered).toBe(0);
    expect((await runAlertCycle(db, store(4120), status(), st)).triggered).toBe(1);
    expect((await runAlertCycle(db, store(4130), status(), st)).triggered).toBe(0); // same session
    // A restarted worker (fresh state) is stopped by the unique (alert, session, armCount) guard.
    expect((await runAlertCycle(db, store(4140), status(), newAlertRunnerState())).triggered).toBe(0);
    expect(await db.marketAlertHistory.count()).toBe(1);

    const hist = await c.get('/market-alerts/history');
    expect(hist.body.meta.unread).toBe(1);
    expect(hist.body.data[0]).toMatchObject({ alertId: a.id, symbol: 'TCS', observedValue: 4120 });
    await c.post('/market-alerts/history/read');
    expect((await c.get('/market-alerts/history')).body.meta.unread).toBe(0);

    // Alerts are notifications only.
    expect(await db.copyTask.count()).toBe(0);
    expect(await db.order.count()).toBe(0);
    expect(await db.paperBrokerOrder.count()).toBe(0);
  });

  it('ONCE alerts stop after triggering and can be re-armed; disabled and stale quotes are ignored', async () => {
    const a = (await c.post('/market-alerts', { symbol: 'TCS', type: 'PRICE_ABOVE', threshold: 4100 })).body.data;
    await c.patch(`/market-alerts/${a.id}`, { enabled: false });
    expect((await runAlertCycle(db, store(4200), status(), newAlertRunnerState())).triggered).toBe(0);
    await c.patch(`/market-alerts/${a.id}`, { enabled: true });
    // Stale quote (older than the freshness window) is never evaluated.
    expect((await runAlertCycle(db, store(4200, { receivedAt: new Date(Date.now() - 5 * 60_000) }), status(), newAlertRunnerState())).triggered).toBe(0);
    // Market closed → no evaluation.
    expect((await runAlertCycle(db, store(4200), { ...status(), isOpen: false }, newAlertRunnerState())).triggered).toBe(0);
    expect((await runAlertCycle(db, store(4200), status(), newAlertRunnerState())).triggered).toBe(1);
    expect((await c.get('/market-alerts')).body.data[0].status).toBe('TRIGGERED');
    expect((await runAlertCycle(db, store(4300), status(), newAlertRunnerState())).triggered).toBe(0);

    const re = await c.patch(`/market-alerts/${a.id}`, { rearm: true });
    expect(re.body.data.status).toBe('ACTIVE');
    expect((await runAlertCycle(db, store(4300), status(), newAlertRunnerState())).triggered).toBe(1); // new arming, same session
    expect(await db.marketAlertHistory.count()).toBe(2);
  });

  it('expiry marks alerts EXPIRED even outside market hours', async () => {
    const a = (await c.post('/market-alerts', { symbol: 'TCS', type: 'PRICE_ABOVE', threshold: 4100, expiresAt: new Date(Date.now() + 60_000).toISOString() })).body.data;
    const r = await runAlertCycle(db, store(4000), { ...status(), isOpen: false }, newAlertRunnerState(), { now: new Date(Date.now() + 120_000) });
    expect(r.expired).toBe(1);
    expect((await db.marketAlert.findUniqueOrThrow({ where: { id: a.id } })).status).toBe('EXPIRED');
  });

  it('ownership: other users cannot read, edit or delete', async () => {
    const a = (await c.post('/market-alerts', { symbol: 'TCS', type: 'PRICE_ABOVE', threshold: 4100 })).body.data;
    const other = await register(api.agent, 'other');
    expect((await other.get('/market-alerts')).body.data).toEqual([]);
    expect((await other.patch(`/market-alerts/${a.id}`, { enabled: false })).status).toBe(404);
    expect((await other.del(`/market-alerts/${a.id}`)).status).toBe(404);
    expect((await c.del(`/market-alerts/${a.id}`)).status).toBe(200);
  });
});

describe('streaming demand (subscribe only what is needed)', () => {
  it('indices always; alert instruments even with no browser open; universe only while a view needs it', async () => {
    await c.post('/market-alerts', { symbol: 'TCS', type: 'PRICE_ABOVE', threshold: 4100 });
    const universe = STOCKS.map((s) => ({ exchange: 'NSE', token: s.token }));
    let d = await computeDemand(db, universe, 1000);
    expect(d.desired.has('NSE:99926000')).toBe(true);
    expect(d.desired.has('NSE:11536')).toBe(true);
    expect(d.desired.has('NSE:2885')).toBe(false);
    expect(d.universeActive).toBe(false);

    const exp = new Date(Date.now() + 60_000);
    await db.marketSubscription.createMany({
      data: [
        { ownerKey: 'sock:a', exchange: '*', token: 'UNIVERSE', mode: 'GROUP', expiresAt: exp },
        { ownerKey: 'sock:a', exchange: 'NSE', token: '1594', mode: 'SNAP', expiresAt: exp },
        { ownerKey: 'sock:old', exchange: 'NSE', token: '1333', mode: 'QUOTE', expiresAt: new Date(Date.now() - 1000) },
      ],
    });
    d = await computeDemand(db, universe, 1000);
    expect(d.universeActive).toBe(true);
    expect(d.desired.has('NSE:2885')).toBe(true);
    expect(d.desired.get('NSE:1594')!.mode).toBe('SNAP');
    expect(await db.marketSubscription.count({ where: { ownerKey: 'sock:old' } })).toBe(0); // expired rows are swept

    const capped = await computeDemand(db, universe, INDICES.length);
    expect(capped.desired.size).toBe(INDICES.length); // indices keep priority under the cap
  });
});
