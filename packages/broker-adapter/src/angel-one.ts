/**
 * Angel One SmartAPI adapter.
 *
 * Implemented against the official SmartAPI documentation (https://smartapi.angelbroking.com/docs)
 * as reviewed in Oct 2026. Points that MUST be re-verified before live use are marked VERIFY.
 *
 * Key current constraints (see README "Broker constraints"):
 *  - Order placement/modification/cancellation is accepted only from the static IP registered
 *    on the SmartAPI app (mandatory since 1-Apr-2026).
 *  - Order-rate cap ≈ 9 orders/second per API key; exchange TOPS threshold 10 OPS per segment.
 *  - Angel states MARKET and IOC orders are prohibited for algorithmic orders; market orders sent
 *    via API are converted by the broker to limit orders with market price protection (MPP).
 *    The engine therefore converts MARKET → LIMIT itself (configurable) and forces DAY duration.
 *  - API sessions expire daily (midnight); a fresh login (with TOTP) is required every day.
 *  - Order update stream: wss://tns.angelone.in/smart-order-update (Authorization: Bearer <jwt>),
 *    max 3 connections per client code.
 */
import axios, { AxiosError, type AxiosInstance } from 'axios';
import WebSocket from 'ws';
import type {
  CancelOrderRequest,
  ModifyOrderRequest,
  NormalizedOrder,
  OrderStatus,
  PlaceOrderRequest,
} from '@ct/shared';
import { BrokerError } from './errors.js';
import { requireCanonExchange } from './canonical.js';
import { KeyedRateLimiter } from './rate-limiter.js';
import { Priority, RateLimitError, classifyError, type BrokerRateLimitManager } from './rate-limit-manager.js';
import type { EndpointGroup } from './rate-limit-policies.js';
import { generateTotp } from './totp.js';
import type { InstrumentDirectory } from './instruments.js';
import type {
  BrokerAdapter,
  BrokerContext,
  BrokerCredentials,
  BrokerSessionTokens,
  NormalizedPosition,
  OrderStream,
  OrderUpdateListener,
  PlaceOrderResult,
  StreamStateListener,
} from './types.js';

export interface AngelOneConfig {
  apiBase: string;
  orderWsUrl: string;
  clientLocalIp: string;
  clientPublicIp: string;
  macAddress: string;
  timeoutMs: number;
  maxOrdersPerSecond: number;
  /** Central per-process rate-limit manager. When set, EVERY REST call is gated by endpoint group. */
  rateLimits?: BrokerRateLimitManager;
}

const PATHS = {
  login: '/rest/auth/angelbroking/user/v1/loginByPassword',
  generateTokens: '/rest/auth/angelbroking/jwt/v1/generateTokens',
  profile: '/rest/secure/angelbroking/user/v1/getProfile',
  placeOrder: '/rest/secure/angelbroking/order/v1/placeOrder',
  modifyOrder: '/rest/secure/angelbroking/order/v1/modifyOrder',
  cancelOrder: '/rest/secure/angelbroking/order/v1/cancelOrder',
  orderBook: '/rest/secure/angelbroking/order/v1/getOrderBook',
  positions: '/rest/secure/angelbroking/order/v1/getPosition',
} as const;

const PATH_GROUP: Record<string, EndpointGroup> = {
  [PATHS.login]: 'login',
  [PATHS.generateTokens]: 'session',
  [PATHS.profile]: 'profile',
  [PATHS.placeOrder]: 'orders',
  [PATHS.modifyOrder]: 'orders',
  [PATHS.cancelOrder]: 'orders',
  [PATHS.orderBook]: 'orderBook',
  [PATHS.positions]: 'positions',
};

const AUTH_CODES = new Set(['AG8001', 'AG8002', 'AG8003', 'AB8050', 'AB8051', 'AB1010', 'AB1011']);

/** IST "25-Oct-2023 23:53:21" → ISO string. */
export function parseAngelTime(s?: string | null): string | null {
  if (!s) return null;
  const m = /^(\d{2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const mon = months.indexOf(m[2].toLowerCase());
  if (mon < 0) return null;
  const utc = Date.UTC(+m[3], mon, +m[1], +m[4], +m[5], +m[6]) - (5 * 60 + 30) * 60_000;
  return new Date(utc).toISOString();
}

export function mapAngelStatus(raw: string | undefined | null, filled: number, qty: number): OrderStatus {
  const s = (raw ?? '').toLowerCase().trim();
  if (s === 'complete') return 'FILLED';
  if (s === 'rejected') return 'REJECTED';
  if (s === 'cancelled') return 'CANCELLED';
  if (s === 'trigger pending') return 'TRIGGER_PENDING';
  if (s === 'open' || s === 'modified') return filled > 0 && filled < qty ? 'PARTIALLY_FILLED' : 'OPEN';
  if (s.includes('pending') || s.includes('received')) return 'PENDING';
  return 'UNKNOWN';
}

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? n : 0;
};

/** Normalize an Angel order-book row / postback / websocket orderData object. */
export function normalizeAngelOrder(o: Record<string, unknown>, clientCode: string): NormalizedOrder {
  const qty = num(o.quantity);
  const filled = num(o.filledshares);
  return {
    brokerOrderId: String(o.orderid ?? ''),
    clientCode: String(o.clientcode ?? clientCode),
    symbol: String(o.tradingsymbol ?? ''),
    symbolToken: o.symboltoken != null ? String(o.symboltoken) : null,
    exchange: String(o.exchange ?? ''),
    side: String(o.transactiontype).toUpperCase() === 'SELL' ? 'SELL' : 'BUY',
    orderType: String(o.ordertype ?? ''),
    productType: o.producttype != null ? String(o.producttype) : null,
    variety: o.variety != null ? String(o.variety) : null,
    duration: o.duration != null ? String(o.duration) : null,
    price: num(o.price) || null,
    triggerPrice: num(o.triggerprice) || null,
    quantity: qty,
    filledQuantity: filled,
    averagePrice: num(o.averageprice) || null,
    lotSize: num(o.lotsize) || 1,
    status: mapAngelStatus(String(o.orderstatus ?? o.status ?? ''), filled, qty),
    rawStatus: String(o.orderstatus ?? o.status ?? ''),
    orderTag: o.ordertag ? String(o.ordertag) : null,
    rejectionReason: o.text ? String(o.text) : null,
    updatedAt: parseAngelTime(String(o.updatetime ?? '')) ?? null,
    sourceBroker: 'ANGEL_ONE',
    brokerSymbol: o.tradingsymbol != null ? String(o.tradingsymbol) : null,
  };
}

export class AngelOneAdapter implements BrokerAdapter {
  readonly broker = 'ANGEL_ONE' as const;
  readonly supportsLive = true;
  readonly authType = 'PASSWORD_TOTP' as const;
  private http: AxiosInstance;
  private limiter: KeyedRateLimiter;

  constructor(
    private readonly cfg: AngelOneConfig,
    private readonly dir?: InstrumentDirectory,
  ) {
    this.http = axios.create({ baseURL: cfg.apiBase, timeout: cfg.timeoutMs, validateStatus: () => true });
    this.limiter = new KeyedRateLimiter(cfg.maxOrdersPerSecond);
  }

  private headers(apiKey: string, jwt?: string): Record<string, string> {
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-UserType': 'USER',
      'X-SourceID': 'WEB',
      'X-ClientLocalIP': this.cfg.clientLocalIp,
      'X-ClientPublicIP': this.cfg.clientPublicIp,
      'X-MACAddress': this.cfg.macAddress,
      'X-PrivateKey': apiKey,
    };
    if (jwt) h.Authorization = `Bearer ${jwt}`;
    return h;
  }

  private requireKey(ctx: BrokerContext | BrokerCredentials): string {
    const key = 'credentials' in ctx ? ctx.credentials.apiKey : ctx.apiKey;
    if (!key) throw new BrokerError('AUTH', 'Missing API key');
    return key;
  }

  private requireJwt(ctx: BrokerContext): string {
    if (!ctx.tokens?.jwtToken) throw new BrokerError('AUTH', 'No active session');
    if (ctx.tokens.expiresAt.getTime() <= Date.now()) throw new BrokerError('AUTH', 'Session expired', { code: 'AG8002' });
    return ctx.tokens.jwtToken;
  }

  /**
   * Classify transport/HTTP/envelope failures. `mutating` = order place/modify/cancel, where an
   * ambiguous failure must become UNKNOWN rather than a retryable error.
   */
  private classify(e: unknown, mutating: boolean): BrokerError {
    if (e instanceof BrokerError) return e;
    const ax = e as AxiosError;
    const code = ax?.code ?? '';
    if (['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code)) {
      return new BrokerError('NETWORK_BEFORE_SEND', `Connection failed: ${code}`, { cause: e });
    }
    if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || code === 'ECONNRESET' || /timeout/i.test(ax?.message ?? '')) {
      return new BrokerError('TIMEOUT', `Broker request timed out (${code || 'timeout'})`, { cause: e });
    }
    return new BrokerError(mutating ? 'UNKNOWN' : 'SERVER_ERROR', ax?.message ?? String(e), { cause: e });
  }

  private async call<T>(method: 'GET' | 'POST', path: string, headers: Record<string, string>, body: unknown, mutating: boolean): Promise<T> {
    const rl = this.cfg.rateLimits;
    if (!rl) return this.callRaw<T>(method, path, headers, body, mutating);
    const group = PATH_GROUP[path] ?? 'other';
    let permit;
    try {
      // Orders / reconciliation reads are CRITICAL; nothing in the UI path shares these lanes.
      permit = await rl.acquire('ANGEL_ONE', group, headers['X-PrivateKey'] || 'default', { priority: Priority.CRITICAL, maxWaitMs: mutating ? 3000 : 10_000 });
    } catch (e) {
      // Never sent → definitively not accepted; safe for the engine to treat as a refusal.
      const r = e as RateLimitError;
      throw new BrokerError('RATE_LIMITED', `Local rate limiter (${group}): ${r.message}`, { retryAfterMs: r.retryAfterMs ?? 1000 });
    }
    try {
      const out = await this.callRaw<T>(method, path, headers, body, mutating);
      permit.done({ ok: true });
      return out;
    } catch (e) {
      permit.done(classifyError(e));
      throw e;
    }
  }

  private async callRaw<T>(method: 'GET' | 'POST', path: string, headers: Record<string, string>, body: unknown, mutating: boolean): Promise<T> {
    let res;
    try {
      res = await this.http.request({ method, url: path, headers, data: body });
    } catch (e) {
      throw this.classify(e, mutating);
    }
    const status = res.status;
    const data = res.data as { status?: boolean | string; message?: string; errorcode?: string; data?: unknown } | string;
    const text = typeof data === 'string' ? data : JSON.stringify(data ?? '');
    if (status === 429 || /exceeding access rate|rate limit/i.test(text)) {
      const ra = Number(res.headers?.['retry-after']);
      throw new BrokerError('RATE_LIMITED', 'Broker rate limit exceeded', { retryAfterMs: Number.isFinite(ra) && ra > 0 ? ra * 1000 : 1000 });
    }
    // VERIFY: exact response for non-whitelisted IPs. Treated as refusal (order not placed).
    if (status === 403 && /ip/i.test(text)) throw new BrokerError('IP_NOT_ALLOWED', 'Request IP not registered with SmartAPI app');
    if (status === 401 || status === 403) throw new BrokerError('AUTH', `Unauthorized (${status})`);
    if (status >= 500) throw new BrokerError(mutating ? 'UNKNOWN' : 'SERVER_ERROR', `Broker HTTP ${status}`);
    if (typeof data !== 'object' || data == null) throw new BrokerError(mutating ? 'UNKNOWN' : 'SERVER_ERROR', 'Malformed broker response');
    const ok = data.status === true || data.status === 'true';
    if (!ok) {
      const ec = data.errorcode ?? '';
      if (AUTH_CODES.has(ec)) throw new BrokerError('AUTH', data.message ?? 'Session invalid', { code: ec });
      // An explicit status=false envelope WITH an error code is a definitive refusal. Without an
      // error code we cannot be sure for order mutations, so those are reconciled (UNKNOWN).
      if (!ec && mutating) throw new BrokerError('UNKNOWN', data.message ?? 'status=false without error code');
      throw new BrokerError('REJECTED', data.message ?? 'Broker rejected request', { code: ec });
    }
    return data.data as T;
  }

  async login(credentials: BrokerCredentials, opts: { totp?: string } = {}): Promise<BrokerSessionTokens> {
    const apiKey = this.requireKey(credentials);
    if (!credentials.pin) throw new BrokerError('AUTH', 'PIN not configured');
    const totp = opts.totp ?? (credentials.totpSecret ? generateTotp(credentials.totpSecret) : undefined);
    if (!totp) throw new BrokerError('AUTH', 'TOTP required (no TOTP secret stored)', { code: 'TOTP_REQUIRED' });
    const d = await this.call<{ jwtToken: string; refreshToken: string; feedToken: string }>(
      'POST',
      PATHS.login,
      this.headers(apiKey),
      { clientcode: credentials.clientCode, password: credentials.pin, totp },
      false,
    );
    return { jwtToken: d.jwtToken, refreshToken: d.refreshToken, feedToken: d.feedToken, expiresAt: nextIstMidnight() };
  }

  async refreshSession(ctx: BrokerContext): Promise<BrokerSessionTokens> {
    const apiKey = this.requireKey(ctx);
    if (!ctx.tokens?.refreshToken) throw new BrokerError('AUTH', 'No refresh token');
    const d = await this.call<{ jwtToken: string; refreshToken: string; feedToken: string }>(
      'POST',
      PATHS.generateTokens,
      this.headers(apiKey, ctx.tokens.jwtToken),
      { refreshToken: ctx.tokens.refreshToken },
      false,
    );
    return { jwtToken: d.jwtToken, refreshToken: d.refreshToken, feedToken: d.feedToken, expiresAt: nextIstMidnight() };
  }

  async getProfile(ctx: BrokerContext) {
    const d = await this.call<{ clientcode: string; name?: string }>('GET', PATHS.profile, this.headers(this.requireKey(ctx), this.requireJwt(ctx)), undefined, false);
    return { clientCode: d.clientcode, name: d.name };
  }

  /**
   * SmartAPI needs Angel's own tradingsymbol + symboltoken. Orders copied from another broker carry
   * the canonical exchange token; look the Angel symbol up in Angel's scrip master.
   */
  private async angelInstrument(req: { symbol: string; symbolToken?: string | null; exchange: string; sourceBroker?: string | null }) {
    const source = req.sourceBroker ?? 'ANGEL_ONE';
    if (source === 'ANGEL_ONE' || source === 'PAPER') return { tradingsymbol: req.symbol, symboltoken: req.symbolToken ?? '' };
    const ex = requireCanonExchange('ANGEL_ONE', req.exchange);
    if (!req.symbolToken) throw new BrokerError('REJECTED', `ANGEL_ONE: master order has no exchange token for ${req.symbol}`, { code: 'INSTRUMENT_UNMAPPED' });
    if (!this.dir?.has('ANGEL_ONE')) throw new BrokerError('REJECTED', 'ANGEL_ONE: no instrument master configured for cross-broker copies', { code: 'INSTRUMENT_MASTER_MISSING' });
    const rec = await this.dir.byToken('ANGEL_ONE', ex, req.symbolToken);
    if (!rec) throw new BrokerError('REJECTED', `ANGEL_ONE: no instrument with ${ex} token ${req.symbolToken} (${req.symbol})`, { code: 'INSTRUMENT_NOT_FOUND' });
    return { tradingsymbol: rec.brokerSymbol, symboltoken: rec.token };
  }

  private async throttle(ctx: BrokerContext) {
    if (this.cfg.rateLimits) return; // gated per request in call()
    const ok = await this.limiter.take(this.requireKey(ctx), 3000);
    if (!ok) throw new BrokerError('RATE_LIMITED', 'Local order-rate limiter: budget exhausted', { retryAfterMs: 1000 });
  }

  async placeOrder(ctx: BrokerContext, req: PlaceOrderRequest): Promise<PlaceOrderResult> {
    const jwt = this.requireJwt(ctx);
    if (req.orderTag.length >= 20) throw new BrokerError('REJECTED', 'ordertag must be < 20 chars', { code: 'AB4008' });
    const inst = await this.angelInstrument(req);
    await this.throttle(ctx);
    const body = {
      variety: req.variety ?? (req.orderType.startsWith('STOPLOSS') ? 'STOPLOSS' : 'NORMAL'),
      tradingsymbol: inst.tradingsymbol,
      symboltoken: inst.symboltoken,
      transactiontype: req.side,
      exchange: req.exchange,
      ordertype: req.orderType,
      producttype: req.productType ?? 'INTRADAY',
      duration: req.duration ?? 'DAY',
      price: req.price != null ? String(req.price) : '0',
      triggerprice: req.triggerPrice != null ? String(req.triggerPrice) : '0',
      squareoff: '0',
      stoploss: '0',
      quantity: String(req.quantity),
      ordertag: req.orderTag,
    };
    const d = await this.call<{ orderid?: string; uniqueorderid?: string } | null>('POST', PATHS.placeOrder, this.headers(this.requireKey(ctx), jwt), body, true);
    if (!d?.orderid) {
      // status=true without an order id is ambiguous → must be reconciled.
      throw new BrokerError('UNKNOWN', 'Place order returned success without order id');
    }
    return { brokerOrderId: d.orderid, uniqueOrderId: d.uniqueorderid };
  }

  async modifyOrder(ctx: BrokerContext, req: ModifyOrderRequest) {
    const jwt = this.requireJwt(ctx);
    const inst = await this.angelInstrument(req);
    await this.throttle(ctx);
    const body = {
      variety: req.variety ?? 'NORMAL',
      orderid: req.brokerOrderId,
      ordertype: req.orderType,
      producttype: req.productType ?? 'INTRADAY',
      duration: req.duration ?? 'DAY',
      price: req.price != null ? String(req.price) : '0',
      triggerprice: req.triggerPrice != null ? String(req.triggerPrice) : '0',
      quantity: String(req.quantity),
      tradingsymbol: inst.tradingsymbol,
      symboltoken: inst.symboltoken,
      exchange: req.exchange,
    };
    await this.call('POST', PATHS.modifyOrder, this.headers(this.requireKey(ctx), jwt), body, true);
    return { brokerOrderId: req.brokerOrderId };
  }

  async cancelOrder(ctx: BrokerContext, req: CancelOrderRequest) {
    const jwt = this.requireJwt(ctx);
    await this.throttle(ctx);
    await this.call('POST', PATHS.cancelOrder, this.headers(this.requireKey(ctx), jwt), { variety: req.variety ?? 'NORMAL', orderid: req.brokerOrderId }, true);
    return { brokerOrderId: req.brokerOrderId };
  }

  async getOrderBook(ctx: BrokerContext): Promise<NormalizedOrder[]> {
    const d = await this.call<Array<Record<string, unknown>> | null>('GET', PATHS.orderBook, this.headers(this.requireKey(ctx), this.requireJwt(ctx)), undefined, false);
    return (d ?? []).map((o) => normalizeAngelOrder(o, ctx.clientCode));
  }

  async getPositions(ctx: BrokerContext): Promise<NormalizedPosition[]> {
    const d = await this.call<Array<Record<string, unknown>> | null>('GET', PATHS.positions, this.headers(this.requireKey(ctx), this.requireJwt(ctx)), undefined, false);
    return (d ?? []).map((p) => ({
      symbol: String(p.tradingsymbol ?? ''),
      symbolToken: p.symboltoken != null ? String(p.symboltoken) : null,
      exchange: String(p.exchange ?? ''),
      productType: p.producttype != null ? String(p.producttype) : null,
      netQuantity: num(p.netqty),
      averagePrice: num(p.netprice ?? p.avgnetprice) || null,
      ltp: num(p.ltp) || null,
      realizedPnl: p.realised != null ? num(p.realised) : null,
      unrealizedPnl: p.unrealised != null ? num(p.unrealised) : null,
    }));
  }

  /**
   * Order status WebSocket. Messages mirror the postback payload wrapped as
   * { "user-id", "status-code", "order-status": "AB00".."AB11", "orderData": {...} }.
   * VERIFY: heartbeat format — the forum recommends sending "ping" periodically.
   */
  subscribeOrderUpdates(ctx: BrokerContext, onUpdate: OrderUpdateListener, onState?: StreamStateListener): OrderStream {
    let closed = false;
    let ws: WebSocket | null = null;
    let ping: NodeJS.Timeout | null = null;
    let retry = 0;

    const connect = () => {
      if (closed) return;
      let jwt: string;
      try {
        jwt = this.requireJwt(ctx);
      } catch (e) {
        onState?.('error', (e as Error).message);
        return;
      }
      ws = new WebSocket(this.cfg.orderWsUrl, { headers: { Authorization: `Bearer ${jwt}` }, handshakeTimeout: 10_000 });
      ws.on('open', () => {
        retry = 0;
        onState?.('connected');
        ping = setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send('ping'), 10_000);
      });
      ws.on('message', (buf) => {
        const text = buf.toString();
        if (text === 'pong') return;
        try {
          const msg = JSON.parse(text) as { 'order-status'?: string; orderData?: Record<string, unknown> };
          if (!msg.orderData || msg['order-status'] === 'AB00' || !msg.orderData.orderid) return;
          onUpdate(normalizeAngelOrder(msg.orderData, ctx.clientCode), msg);
        } catch {
          /* ignore non-JSON frames */
        }
      });
      const reconnect = (why: string) => {
        if (ping) clearInterval(ping);
        ping = null;
        if (closed) return;
        onState?.('disconnected', why);
        retry += 1;
        setTimeout(connect, Math.min(30_000, 1000 * 2 ** Math.min(retry, 5)));
      };
      ws.on('close', (code) => reconnect(`closed ${code}`));
      ws.on('error', (err) => {
        onState?.('error', err.message);
      });
    };
    connect();
    return {
      close() {
        closed = true;
        if (ping) clearInterval(ping);
        ws?.close();
      },
    };
  }
}

/** SmartAPI sessions are valid until midnight IST. */
export function nextIstMidnight(now = Date.now()): Date {
  const IST = (5 * 60 + 30) * 60_000;
  const ist = new Date(now + IST);
  const midnightIstUtc = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + 1) - IST;
  return new Date(midnightIstUtc - 60_000); // 1 minute safety margin
}
