/**
 * Angel One SmartAPI market-data provider.
 *
 * Uses the SAME authorised SmartAPI session as the user's connected Angel One account (JWT + feed
 * token + API key). Supported upstream features (official SmartAPI docs):
 *   - Market Data API  POST /rest/secure/angelbroking/market/v1/quote/   LTP | OHLC | FULL, ≤50 tokens, 10/s · 500/min · 5000/h
 *   - Historical API   POST /rest/secure/angelbroking/historical/v1/getCandleData  2/s · 40/min · 2000/h
 *   - WebSocket 2.0    wss://smartapisocket.angelone.in/smart-stream  ≤3 connections per client code, ≤1000
 *                      token+mode subscriptions per session (we use ONE connection, owned by the market worker)
 * Limits verified 2026-11-23 (smartapi.angelone.in/docs/RateLimit); enforced by BrokerRateLimitManager lanes.
 * NOT offered by SmartAPI: news, fundamentals, market capitalisation, sector classification,
 * exchange market-status endpoint — those methods are intentionally absent.
 */
import axios, { type AxiosInstance } from 'axios';
import WebSocket from 'ws';
import { BrokerRateLimitManager, Priority, RateLimitError, type PriorityLevel } from '@ct/broker-adapter';
import type { Candle, CandleInterval, DepthLevel } from '@ct/shared';
import { MarketDataError, type InstrumentRef, type MarketDataProvider, type ProviderCapabilities, type ProviderQuote, type StreamEvents, type StreamMode, type StreamState } from '../types.js';
import { ANGEL_EXCHANGE_TYPE, ANGEL_MODE, parseAngelTick } from './ws-parser.js';

export interface AngelMarketSession {
  clientCode: string;
  apiKey: string;
  jwtToken: string;
  feedToken: string;
  expiresAt: Date;
}

export interface AngelMarketConfig {
  apiBase: string;
  wsUrl: string;
  clientLocalIp: string;
  clientPublicIp: string;
  macAddress: string;
  timeoutMs: number;
  /** Local cap on quote requests/second (documented 10/s · 500/min · 5000/h); can only tighten the policy. */
  quoteRatePerSec?: number;
  /** Shared per-process rate-limit manager. Quote and candle traffic use their own lanes (never the order lane). */
  rateLimits?: BrokerRateLimitManager;
}

/** Maximum calendar days per getCandleData request (SmartAPI documentation). */
export const CANDLE_MAX_DAYS: Record<CandleInterval, number> = {
  ONE_MINUTE: 30,
  THREE_MINUTE: 60,
  FIVE_MINUTE: 100,
  TEN_MINUTE: 100,
  FIFTEEN_MINUTE: 200,
  THIRTY_MINUTE: 200,
  ONE_HOUR: 400,
  ONE_DAY: 2000,
};

const QUOTE_PATH = '/rest/secure/angelbroking/market/v1/quote/';
const CANDLE_PATH = '/rest/secure/angelbroking/historical/v1/getCandleData';

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** "21-Feb-2024 10:43:12" (IST) → Date */
export function parseAngelFeedTime(s: unknown): Date | null {
  if (typeof s !== 'string') return null;
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const mon = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(m[2]!.toLowerCase());
  if (mon < 0) return null;
  return new Date(Date.UTC(+m[3]!, mon, +m[1]!, +m[4]!, +m[5]!, +m[6]!) - 330 * 60_000);
}

/** Format an instant as SmartAPI's IST "yyyy-MM-dd HH:mm". */
export function angelDate(d: Date): string {
  return new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 16).replace('T', ' ');
}

export function mapAngelQuote(r: Record<string, unknown>, mode: 'LTP' | 'OHLC' | 'FULL'): ProviderQuote {
  const depthSide = (arr: unknown): DepthLevel[] =>
    Array.isArray(arr) ? arr.map((l: Record<string, unknown>) => ({ price: num(l.price) ?? 0, quantity: num(l.quantity) ?? 0, orders: num(l.orders) ?? 0 })).filter((l) => l.price > 0 || l.quantity > 0) : [];
  const d = r.depth as { buy?: unknown; sell?: unknown } | undefined;
  return {
    exchange: String(r.exchange ?? ''),
    token: String(r.symbolToken ?? r.symboltoken ?? ''),
    ltp: num(r.ltp) ?? 0,
    open: num(r.open),
    high: num(r.high),
    low: num(r.low),
    prevClose: num(r.close),
    volume: num(r.tradeVolume),
    avgPrice: num(r.avgPrice),
    totalBuyQty: num(r.totBuyQuan),
    totalSellQty: num(r.totSellQuan),
    week52High: num(r['52WeekHigh']),
    week52Low: num(r['52WeekLow']),
    upperCircuit: num(r.upperCircuit),
    lowerCircuit: num(r.lowerCircuit),
    depth: d ? { buy: depthSide(d.buy), sell: depthSide(d.sell) } : null,
    exchangeTime: parseAngelFeedTime(r.exchFeedTime) ?? parseAngelFeedTime(r.exchTradeTime),
    fields: mode === 'FULL' ? 'FULL' : mode === 'OHLC' ? 'QUOTE' : 'LTP',
  };
}

export class AngelMarketProvider implements MarketDataProvider {
  readonly id = 'angel_one';
  readonly label = 'Angel One SmartAPI';
  readonly capabilities: ProviderCapabilities = {
    quotes: true,
    historicalCandles: true,
    streaming: true,
    marketDepth: true,
    marketStatus: false,
    fundamentals: false,
    marketCap: false,
    latency: 'REALTIME',
    maxQuoteBatch: 50,
    maxStreamSubscriptions: 1000,
  };

  private http: AxiosInstance;
  readonly rateLimits: BrokerRateLimitManager;
  /** REST requests actually sent (measured API usage). */
  readonly usage = { quoteRequests: 0, quoteInstruments: 0, candleRequests: 0 };
  private stream: AngelStream | null = null;

  constructor(
    private readonly cfg: AngelMarketConfig,
    private readonly session: () => AngelMarketSession | null,
  ) {
    this.http = axios.create({ baseURL: cfg.apiBase, timeout: cfg.timeoutMs, validateStatus: () => true });
    this.rateLimits = cfg.rateLimits ?? new BrokerRateLimitManager();
    if (cfg.quoteRatePerSec) this.rateLimits.tighten('ANGEL_ONE', 'quote', { perSecond: cfg.quoteRatePerSec });
  }

  get unavailableReason(): string | undefined {
    const s = this.session();
    if (!s) return 'The market-data Angel One account has no active session. Connect it on the Accounts page.';
    if (s.expiresAt.getTime() <= Date.now()) return 'The market-data Angel One session has expired. Reconnect the account.';
    return undefined;
  }

  private requireSession(): AngelMarketSession {
    const s = this.session();
    if (!s || s.expiresAt.getTime() <= Date.now()) throw new MarketDataError('NOT_CONFIGURED', this.unavailableReason ?? 'No session');
    return s;
  }

  private headers(s: AngelMarketSession): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-UserType': 'USER',
      'X-SourceID': 'WEB',
      'X-ClientLocalIP': this.cfg.clientLocalIp,
      'X-ClientPublicIP': this.cfg.clientPublicIp,
      'X-MACAddress': this.cfg.macAddress,
      'X-PrivateKey': s.apiKey,
      Authorization: `Bearer ${s.jwtToken}`,
    };
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const s = this.requireSession();
    let res;
    try {
      res = await this.http.post(path, body, { headers: this.headers(s) });
    } catch (e) {
      throw new MarketDataError('NETWORK', `SmartAPI request failed: ${(e as Error).message}`);
    }
    const data = res.data as { status?: boolean; message?: string; errorcode?: string; data?: unknown } | string;
    const text = typeof data === 'string' ? data : JSON.stringify(data ?? '');
    if (res.status === 429 || /access rate|rate limit/i.test(text)) {
      const ra = Number((res.headers as Record<string, unknown> | undefined)?.['retry-after']);
      throw new MarketDataError('RATE_LIMITED', 'SmartAPI rate limit reached', Number.isFinite(ra) && ra > 0 ? ra * 1000 : 1500);
    }
    if (res.status === 401 || res.status === 403 || (typeof data === 'object' && /AG8001|AG8002|AG8003|Invalid Token/i.test(`${data?.errorcode} ${data?.message}`))) {
      throw new MarketDataError('AUTH', 'SmartAPI session rejected — reconnect the market-data account');
    }
    if (res.status >= 400 || typeof data !== 'object' || data?.status === false) {
      throw new MarketDataError('UPSTREAM', `SmartAPI error ${res.status}: ${typeof data === 'object' ? `${data?.errorcode ?? ''} ${data?.message ?? ''}`.trim() : text.slice(0, 120)}`);
    }
    return data.data as T;
  }

  private laneKey() {
    return this.session()?.apiKey || 'default';
  }

  /** Run a market-data REST call through the central rate-limit manager (safe retries: reads only). */
  private gated<T>(group: 'quote' | 'candles', fn: () => Promise<T>, opts: { priority?: PriorityLevel; signal?: AbortSignal; maxWaitMs?: number } = {}): Promise<T> {
    return this.rateLimits
      .run('ANGEL_ONE', group, this.laneKey(), fn, { retry: 'safe', maxRetries: 2, priority: opts.priority ?? Priority.NORMAL, signal: opts.signal, maxWaitMs: opts.maxWaitMs ?? 30_000 })
      .catch((e) => {
        if (e instanceof RateLimitError) throw new MarketDataError('RATE_LIMITED', e.message, e.retryAfterMs);
        throw e;
      });
  }

  /** Market Data API. Batches of ≤50 tokens (documented maximum), gated by the 'quote' lane. */
  async getQuotes(refs: InstrumentRef[], mode: 'LTP' | 'OHLC' | 'FULL' = 'FULL', opts: { priority?: PriorityLevel; signal?: AbortSignal } = {}): Promise<ProviderQuote[]> {
    const out: ProviderQuote[] = [];
    const max = this.rateLimits.policy('ANGEL_ONE', 'quote')?.batchMax ?? 50;
    for (let i = 0; i < refs.length; i += max) {
      const batch = refs.slice(i, i + max);
      const exchangeTokens: Record<string, string[]> = {};
      for (const r of batch) (exchangeTokens[r.exchange] ??= []).push(r.token);
      const data = await this.gated(
        'quote',
        () => {
          this.usage.quoteRequests++;
          this.usage.quoteInstruments += batch.length;
          return this.post<{ fetched?: Array<Record<string, unknown>> }>(QUOTE_PATH, { mode, exchangeTokens });
        },
        opts,
      );
      for (const r of data?.fetched ?? []) out.push(mapAngelQuote(r, mode));
    }
    return out;
  }

  async getIndices(refs: InstrumentRef[]): Promise<ProviderQuote[]> {
    return this.getQuotes(refs, 'OHLC');
  }

  async getMarketDepth(ref: InstrumentRef): Promise<{ buy: DepthLevel[]; sell: DepthLevel[] } | null> {
    const [q] = await this.getQuotes([ref], 'FULL');
    return q?.depth ?? null;
  }

  /** Historical candles, split into windows that respect the per-interval day limits. */
  async getHistoricalCandles(ref: InstrumentRef, interval: CandleInterval, from: Date, to: Date): Promise<Candle[]> {
    const maxMs = CANDLE_MAX_DAYS[interval] * 86_400_000;
    const windows: Array<[Date, Date]> = [];
    for (let s = from.getTime(); s < to.getTime(); s += maxMs) windows.push([new Date(s), new Date(Math.min(to.getTime(), s + maxMs - 60_000))]);
    const rows: Candle[] = [];
    for (const [a, b] of windows) {
      const data = await this.gated('candles', () => {
        this.usage.candleRequests++;
        return this.post<unknown[] | null>(CANDLE_PATH, { exchange: ref.exchange, symboltoken: ref.token, interval, fromdate: angelDate(a), todate: angelDate(b) });
      }, { maxWaitMs: 20_000 });
      for (const r of (data ?? []) as unknown[][]) {
        const t = Date.parse(String(r[0]));
        if (!Number.isFinite(t)) continue;
        rows.push({ time: Math.floor(t / 1000), open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]), volume: Number(r[5] ?? 0) });
      }
    }
    rows.sort((x, y) => x.time - y.time);
    return rows.filter((c, i) => i === 0 || c.time !== rows[i - 1]!.time);
  }

  // ── Streaming ──
  startStream(events: StreamEvents): void {
    if (this.stream) return;
    this.stream = new AngelStream(this.cfg.wsUrl, this.session, events);
    this.stream.start();
  }
  subscribeQuotes(refs: InstrumentRef[], mode: StreamMode): void {
    this.stream?.want(refs, mode);
  }
  unsubscribeQuotes(refs: InstrumentRef[]): void {
    this.stream?.unwant(refs);
  }
  /** Replace the full desired subscription set (preferred over incremental calls). */
  setDesiredSubscriptions(desired: Map<string, { ref: InstrumentRef; mode: StreamMode }>): void {
    this.stream?.setDesired(desired);
  }
  subscriptionCount(): number {
    return this.stream?.subscribedCount() ?? 0;
  }
  streamState(): StreamState {
    return this.stream?.state ?? 'IDLE';
  }
  /** Force a reconnect (e.g. after the account session was renewed). */
  restartStream(): void {
    this.stream?.reconnectNow();
  }
  async stopStream(): Promise<void> {
    await this.stream?.stop();
    this.stream = null;
  }
}

const MODE_ORDER: Record<StreamMode, number> = { LTP: 1, QUOTE: 2, SNAP: 3 };
const key = (r: InstrumentRef) => `${r.exchange}:${r.token}`;

/**
 * WebSocket 2.0 client: heartbeat ("ping" every 10 s), idle watchdog, exponential reconnect, and a
 * desired-vs-subscribed diff so only the needed instruments are streamed (≤1000 per session).
 */
export class AngelStream {
  state: StreamState = 'IDLE';
  private ws: WebSocket | null = null;
  private desired = new Map<string, { ref: InstrumentRef; mode: StreamMode }>();
  private subscribed = new Map<string, { ref: InstrumentRef; mode: StreamMode }>();
  private heartbeat: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private lastMessageAt = 0;
  private attempts = 0;
  private stopped = false;
  private sessionKey = '';

  constructor(
    private readonly url: string,
    private readonly session: () => AngelMarketSession | null,
    private readonly events: StreamEvents,
    private readonly opts: { heartbeatMs?: number; idleTimeoutMs?: number; maxSubscriptions?: number; WebSocketImpl?: typeof WebSocket } = {},
  ) {}

  private setState(s: StreamState, detail?: string) {
    this.state = s;
    this.events.onState?.(s, detail);
  }

  start() {
    this.stopped = false;
    this.connect();
  }

  subscribedCount() {
    return this.subscribed.size;
  }

  want(refs: InstrumentRef[], mode: StreamMode) {
    for (const ref of refs) {
      const cur = this.desired.get(key(ref));
      if (!cur || MODE_ORDER[mode] > MODE_ORDER[cur.mode]) this.desired.set(key(ref), { ref, mode });
    }
    this.sync();
  }

  unwant(refs: InstrumentRef[]) {
    for (const ref of refs) this.desired.delete(key(ref));
    this.sync();
  }

  setDesired(desired: Map<string, { ref: InstrumentRef; mode: StreamMode }>) {
    const max = this.opts.maxSubscriptions ?? 1000;
    // Keep the highest-priority entries if over the session cap (caller orders by priority).
    this.desired = new Map([...desired.entries()].slice(0, max));
    this.sync();
  }

  reconnectNow() {
    this.attempts = 0;
    this.ws?.terminate();
  }

  private connect() {
    if (this.stopped) return;
    const s = this.session();
    if (!s || s.expiresAt.getTime() <= Date.now()) {
      this.setState('AUTH_FAILED', 'No active market-data session');
      this.scheduleReconnect(30_000);
      return;
    }
    this.sessionKey = s.feedToken;
    this.setState(this.attempts ? 'RECONNECTING' : 'CONNECTING');
    const Impl = this.opts.WebSocketImpl ?? WebSocket;
    const ws = new Impl(this.url, {
      headers: { Authorization: `Bearer ${s.jwtToken}`, 'x-api-key': s.apiKey, 'x-client-code': s.clientCode, 'x-feed-token': s.feedToken },
      handshakeTimeout: 10_000,
    });
    this.ws = ws;
    ws.binaryType = 'nodebuffer';
    ws.on('open', () => {
      this.attempts = 0;
      this.lastMessageAt = Date.now();
      this.subscribed.clear();
      this.setState('OPEN');
      this.sync();
      this.heartbeat = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - this.lastMessageAt > (this.opts.idleTimeoutMs ?? 35_000)) {
          ws.terminate();
          return;
        }
        ws.send('ping');
      }, this.opts.heartbeatMs ?? 10_000);
    });
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      this.lastMessageAt = Date.now();
      if (!isBinary) {
        const text = data.toString();
        if (text === 'pong') return;
        try {
          const j = JSON.parse(text) as { errorCode?: string; errorMessage?: string };
          if (j.errorCode) this.events.onState?.(this.state, `${j.errorCode}: ${j.errorMessage ?? ''}`);
        } catch {
          /* ignore */
        }
        return;
      }
      const t = parseAngelTick(data);
      if (t && t.ltp > 0) this.events.onTick(t);
    });
    ws.on('unexpected-response', (_req, res) => {
      const code = res.statusCode ?? 0;
      if (code === 401 || code === 403) {
        this.setState('AUTH_FAILED', `Stream rejected the session (HTTP ${code})`);
        this.attempts = Math.max(this.attempts, 5);
      }
      ws.terminate();
    });
    ws.on('error', (e) => this.events.onState?.(this.state, e.message));
    ws.on('close', () => {
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = null;
      this.subscribed.clear();
      if (this.stopped) return;
      if (this.state !== 'AUTH_FAILED') this.setState('RECONNECTING');
      this.attempts++;
      this.scheduleReconnect(Math.min(60_000, 1000 * 2 ** Math.min(this.attempts, 6)));
    });
  }

  private scheduleReconnect(ms: number) {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      const s = this.session();
      // Session renewed while waiting → reconnect promptly.
      if (s && s.feedToken !== this.sessionKey) this.attempts = 0;
      this.connect();
    }, ms);
  }

  private send(action: 0 | 1, mode: StreamMode, refs: InstrumentRef[]) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !refs.length) return;
    for (let i = 0; i < refs.length; i += 200) {
      const chunk = refs.slice(i, i + 200);
      const byEx = new Map<number, string[]>();
      for (const r of chunk) {
        const ex = ANGEL_EXCHANGE_TYPE[r.exchange];
        if (!ex) continue;
        byEx.set(ex, [...(byEx.get(ex) ?? []), r.token]);
      }
      this.ws.send(
        JSON.stringify({
          correlationID: `ct${Date.now().toString(36).slice(-8)}`,
          action,
          params: { mode: ANGEL_MODE[mode], tokenList: [...byEx.entries()].map(([exchangeType, tokens]) => ({ exchangeType, tokens })) },
        }),
      );
    }
  }

  /** Diff desired vs subscribed and send the minimal subscribe/unsubscribe messages. */
  private sync() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const unsub = new Map<StreamMode, InstrumentRef[]>();
    const sub = new Map<StreamMode, InstrumentRef[]>();
    for (const [k, cur] of this.subscribed) {
      const want = this.desired.get(k);
      if (!want || want.mode !== cur.mode) unsub.set(cur.mode, [...(unsub.get(cur.mode) ?? []), cur.ref]);
    }
    for (const [k, want] of this.desired) {
      const cur = this.subscribed.get(k);
      if (!cur || cur.mode !== want.mode) sub.set(want.mode, [...(sub.get(want.mode) ?? []), want.ref]);
    }
    for (const [mode, refs] of unsub) {
      this.send(0, mode, refs);
      for (const r of refs) this.subscribed.delete(key(r));
    }
    for (const [mode, refs] of sub) {
      this.send(1, mode, refs);
      for (const r of refs) this.subscribed.set(key(r), { ref: r, mode });
    }
  }

  async stop() {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.ws?.close();
    this.ws = null;
    this.setState('CLOSED');
  }
}
