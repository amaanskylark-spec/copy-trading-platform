/**
 * Market-data read service for the API.
 *
 * Quotes come from market_data_snapshots (written by the market-data worker) and are labelled with
 * a freshness state + timestamp — values are never invented or interpolated. Historical candles are
 * fetched on demand from the provider (throttled, cached briefly in memory, not stored).
 */
import type { MarketDataSnapshot, MarketInstrument, PrismaClient } from '@ct/database';
import { loadMarketSource, marketExtraHolidays, type EngineConfig, type MarketSource } from '@ct/engine';
import { AngelMarketProvider, MarketDataError, REFERENCE_AS_OF, REFERENCE_SOURCE, UnconfiguredMarketProvider, type MarketDataProvider } from '@ct/market-data';
import {
  freshnessOf,
  INDICES,
  marketStatus,
  RANGE_DAYS,
  RANGE_INTERVAL,
  type Candle,
  type CandleInterval,
  type ChartRange,
  type MarketFeedInfo,
  type MarketQuote,
  type MarketStatus,
} from '@ct/shared';
import { sharedRateLimits } from '@ct/broker-adapter';
import { HttpError } from '../../middleware/errors.js';
import { QuoteCacheService } from './quote-cache.service.js';

export interface MarketServiceOptions {
  /** Test seam: replaces the provider used for historical candles. */
  historyProvider?: MarketDataProvider;
}

type Inst = Pick<MarketInstrument, 'exchange' | 'token' | 'symbol' | 'name' | 'kind' | 'sector' | 'indices' | 'isin' | 'tradingSymbol' | 'indexKey'>;

export class MarketService {
  private instCache: { at: number; rows: Inst[]; bySymbol: Map<string, Inst>; byKey: Map<string, Inst> } | null = null;
  private sourceCache: { at: number; value: MarketSource } | null = null;
  private candleCache = new Map<string, { at: number; ttl: number; candles: Candle[] }>();
  private provider: MarketDataProvider | null = null;
  readonly quotes: QuoteCacheService;

  constructor(
    private readonly db: PrismaClient,
    private readonly ecfg: EngineConfig,
    private readonly opts: MarketServiceOptions = {},
  ) {
    // Tests (no NOTIFY listener) reload every second, exactly like the previous 1 s snapshot cache.
    this.quotes = new QuoteCacheService(db);
  }

  status(now = new Date()): MarketStatus {
    return marketStatus(now, marketExtraHolidays(this.ecfg));
  }

  async source(): Promise<MarketSource> {
    if (this.sourceCache && Date.now() - this.sourceCache.at < 15_000) return this.sourceCache.value;
    const value = await loadMarketSource(this.db, this.ecfg);
    this.sourceCache = { at: Date.now(), value };
    return value;
  }

  invalidateSource() {
    this.sourceCache = null;
  }

  async feed(): Promise<MarketFeedInfo> {
    const [row, src] = await Promise.all([this.db.marketFeedStatus.findUnique({ where: { id: 1 } }), this.source()]);
    const alive = !!row && Date.now() - row.heartbeatAt.getTime() < 20_000 && row.state !== 'STOPPED';
    const state = !src.configured ? 'NOT_CONFIGURED' : !alive ? 'STOPPED' : (row!.state as MarketFeedInfo['state']);
    return {
      provider: src.configured ? 'angel_one' : 'none',
      providerLabel: src.configured ? 'Angel One SmartAPI' : 'Not configured',
      state,
      message: !src.configured ? src.reason : !alive ? 'The market-data worker is not running. Start it with `pnpm --filter @ct/worker start:market` (copy trading is unaffected).' : row!.message,
      latency: src.configured ? 'REALTIME' : 'NONE',
      workerAlive: alive,
      heartbeatAt: row?.heartbeatAt.toISOString() ?? null,
      lastTickAt: row?.lastTickAt?.toISOString() ?? null,
      lastRestAt: row?.lastRestAt?.toISOString() ?? null,
      lastNewsAt: row?.lastNewsAt?.toISOString() ?? null,
      subscribedCount: alive ? row!.subscribedCount : 0,
      sourceAccount: src.account ? { id: src.account.id, label: src.account.label, broker: src.account.broker } : null,
    };
  }

  // ── Instruments & snapshots ──
  async instruments() {
    if (this.instCache && Date.now() - this.instCache.at < 60_000) return this.instCache;
    const rows = await this.db.marketInstrument.findMany({ select: { exchange: true, token: true, symbol: true, name: true, kind: true, sector: true, indices: true, isin: true, tradingSymbol: true, indexKey: true } });
    const bySymbol = new Map<string, Inst>();
    const byKey = new Map<string, Inst>();
    for (const r of rows) {
      byKey.set(`${r.exchange}:${r.token}`, r);
      const k = r.symbol.toUpperCase();
      // NSE wins for duplicate symbols.
      if (!bySymbol.has(k) || r.exchange === 'NSE') bySymbol.set(k, r);
    }
    this.instCache = { at: Date.now(), rows, bySymbol, byKey };
    return this.instCache;
  }

  /** Latest quotes from the in-memory QuoteCacheService (DB snapshots + live NOTIFY ticks). */
  async snapshots(): Promise<Map<string, MarketDataSnapshot>> {
    return this.quotes.all();
  }

  present(s: MarketDataSnapshot, inst: Inst | undefined, status: MarketStatus): MarketQuote {
    return {
      exchange: s.exchange,
      token: s.token,
      symbol: inst?.symbol ?? s.symbol,
      name: inst?.name ?? s.symbol,
      kind: s.kind,
      ltp: s.ltp,
      open: s.open,
      high: s.high,
      low: s.low,
      prevClose: s.prevClose,
      change: s.change,
      changePct: s.changePct,
      volume: s.volume == null ? null : Number(s.volume),
      vwap: s.avgPrice,
      tradedValue: s.tradedValue,
      week52High: s.week52High,
      week52Low: s.week52Low,
      upperCircuit: s.upperCircuit,
      lowerCircuit: s.lowerCircuit,
      totalBuyQty: s.totalBuyQty,
      totalSellQty: s.totalSellQty,
      depth: (s.depth as MarketQuote['depth']) ?? null,
      exchangeTime: s.exchangeTime?.toISOString() ?? null,
      receivedAt: s.receivedAt.toISOString(),
      source: s.source,
      sessionDate: s.sessionDate,
      freshness: freshnessOf({ receivedAt: s.receivedAt, source: s.source, sessionDate: s.sessionDate }, status),
      sector: inst?.sector ?? null,
    };
  }

  async quoteFor(exchange: string, token: string, status = this.status()): Promise<MarketQuote | null> {
    const [snaps, inst] = await Promise.all([this.snapshots(), this.instruments()]);
    const s = snaps.get(`${exchange}:${token}`);
    return s ? this.present(s, inst.byKey.get(`${exchange}:${token}`), status) : null;
  }

  async resolveSymbol(symbol: string): Promise<Inst> {
    const inst = await this.instruments();
    const s = symbol.toUpperCase().replace(/-EQ$/, '');
    const hit = inst.bySymbol.get(s);
    if (!hit) throw new HttpError(404, 'NOT_FOUND', `Unknown symbol ${symbol}`);
    return hit;
  }

  /** Quotes for a stock set (universe filters), joined with instrument metadata. */
  async stockRows(filter: { index?: string; sector?: string; q?: string } = {}) {
    const [inst, snaps] = await Promise.all([this.instruments(), this.snapshots()]);
    const status = this.status();
    const q = filter.q?.trim().toUpperCase();
    const index = filter.index?.toUpperCase();
    const rows: Array<{ inst: Inst; quote: MarketQuote | null }> = [];
    for (const i of inst.rows) {
      if (i.kind !== 'STOCK') continue;
      if (index && index !== 'ALL' && !i.indices.includes(index)) continue;
      if (!index && !i.indices.length) continue; // default universe = index constituents
      if (filter.sector && (i.sector ?? '').toLowerCase() !== filter.sector.toLowerCase()) continue;
      if (q && !i.symbol.includes(q) && !i.name.toUpperCase().includes(q)) continue;
      const s = snaps.get(`${i.exchange}:${i.token}`);
      rows.push({ inst: i, quote: s ? this.present(s, i, status) : null });
    }
    return { rows, status };
  }

  /** Movers use only quotes from the latest session (never mix stale sessions into rankings). */
  async sessionQuotes(index = 'NIFTY500') {
    const { rows, status } = await this.stockRows({ index });
    const latest = rows.reduce((d, r) => (r.quote && r.quote.sessionDate > d ? r.quote.sessionDate : d), '');
    return { quotes: rows.map((r) => r.quote).filter((q): q is MarketQuote => !!q && q.sessionDate === latest && q.changePct != null), status, sessionDate: latest || null, universe: rows.length };
  }

  // ── Historical candles ──
  private async historyProvider(): Promise<MarketDataProvider> {
    if (this.opts.historyProvider) return this.opts.historyProvider;
    const src = await this.source();
    if (!src.session) return new UnconfiguredMarketProvider(src.reason ?? 'Market data not configured');
    if (!this.provider) {
      this.provider = new AngelMarketProvider(
        { apiBase: this.ecfg.ANGEL_API_BASE, wsUrl: this.ecfg.ANGEL_MARKET_WS_URL, clientLocalIp: this.ecfg.ANGEL_CLIENT_LOCAL_IP, clientPublicIp: this.ecfg.ANGEL_CLIENT_PUBLIC_IP, macAddress: this.ecfg.ANGEL_MAC_ADDRESS, timeoutMs: this.ecfg.ANGEL_HTTP_TIMEOUT_MS, rateLimits: sharedRateLimits(this.ecfg.BROKER_RATE_LIMITS) },
        () => this.sourceCache?.value.session ?? null,
      );
    }
    return this.provider;
  }

  async history(exchange: string, token: string, range: ChartRange, interval?: CandleInterval) {
    const iv = interval ?? RANGE_INTERVAL[range];
    const status = this.status();
    const now = new Date();
    // Intraday 1D = the current (or most recent) session from 09:15 IST.
    const to = now;
    const from = range === '1D' ? new Date(Date.parse(`${status.sessionDate}T09:15:00+05:30`)) : new Date(now.getTime() - RANGE_DAYS[range] * 86_400_000);
    const intraday = iv !== 'ONE_DAY';
    const ttl = (intraday && status.isOpen ? this.ecfg.MARKET_CANDLE_CACHE_SECONDS : 900) * 1000;
    const key = `${exchange}:${token}:${iv}:${range}:${status.sessionDate}`;
    const hit = this.candleCache.get(key);
    if (hit && Date.now() - hit.at < hit.ttl) return { candles: hit.candles, interval: iv, range, fetchedAt: new Date(hit.at).toISOString(), cached: true, source: 'Angel One SmartAPI historical data' };
    const p = await this.historyProvider();
    if (!p.getHistoricalCandles) throw new HttpError(503, 'MARKET_DATA_UNAVAILABLE', p.unavailableReason ?? 'Historical data is not available from the configured provider');
    let candles: Candle[];
    try {
      candles = await p.getHistoricalCandles({ exchange, token }, iv, from, to);
    } catch (e) {
      if (e instanceof MarketDataError) {
        const code = e.kind === 'RATE_LIMITED' ? 429 : e.kind === 'NOT_CONFIGURED' || e.kind === 'AUTH' ? 503 : 502;
        if (hit) return { candles: hit.candles, interval: iv, range, fetchedAt: new Date(hit.at).toISOString(), cached: true, stale: true, source: 'Angel One SmartAPI historical data', warning: e.message };
        throw new HttpError(code, e.kind === 'RATE_LIMITED' ? 'RATE_LIMITED' : 'MARKET_DATA_UNAVAILABLE', e.message);
      }
      throw e;
    }
    this.candleCache.set(key, { at: Date.now(), ttl, candles });
    if (this.candleCache.size > 300) this.candleCache.delete(this.candleCache.keys().next().value!);
    return { candles, interval: iv, range, fetchedAt: new Date().toISOString(), cached: false, source: 'Angel One SmartAPI historical data' };
  }

  reference() {
    return { source: REFERENCE_SOURCE, asOf: REFERENCE_AS_OF };
  }

  indexDefs() {
    return INDICES;
  }
}
