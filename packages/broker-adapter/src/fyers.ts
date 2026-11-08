/**
 * Fyers API v3 adapter.
 *
 * From the official docs (fyers.in/api-docs/v3, reviewed Oct 2026):
 *  - Login: GET api-t1.fyers.in/api/v3/generate-authcode?client_id=<APPID-100>&redirect_uri&response_type=code&state
 *    → redirect ?s=ok&auth_code=…&state=…; POST /validate-authcode {grant_type: authorization_code,
 *    appIdHash: SHA-256("<app_id>:<app_secret>"), code} → access_token + refresh_token.
 *  - Access tokens expire daily (~6:30 AM IST). POST /validate-refresh-token {grant_type: refresh_token,
 *    appIdHash, refresh_token, pin} issues a new access token while the refresh token (~15 days) lasts.
 *  - Auth header: "Authorization: <app_id>:<access_token>".
 *  - Orders: POST/PATCH/DELETE /orders/sync. type 1 limit, 2 market, 3 SL-M, 4 SL-L; side 1 / -1;
 *    productType CNC | INTRADAY | MARGIN | MTF. Order book GET /orders, positions GET /positions.
 *  - Order status: 1 cancelled, 2 traded, 4 transit, 5 rejected, 6 pending, 7 expired.
 *  - Rate limits: 10 req/s, 200 req/min. Static IP registered on the app is required for orders.
 * VERIFY before live: orderTag echo format in the order book (handled defensively: "N:" prefixes stripped).
 */
import { createHash } from 'node:crypto';
import type { CancelOrderRequest, ModifyOrderRequest, NormalizedOrder, OrderStatus, PlaceOrderRequest } from '@ct/shared';
import { BrokerError } from './errors.js';
import { RestBrokerBase, commonHttpError, jwtExpiry, looksLikeIpError, nextIstTime, num, parseIstDmy, str, type RestAdapterConfig } from './rest-base.js';
import { isStopLoss, orderTypeIn, orderTypeOut, productIn, productOut, type CanonExchange } from './canonical.js';
import type { InstrumentDirectory } from './instruments.js';
import { assertTag, resolveChildInstrument } from './resolve.js';
import type { BrokerAdapter, BrokerContext, BrokerCredentials, BrokerSessionTokens, NormalizedPosition, PlaceOrderResult } from './types.js';

export type FyersConfig = RestAdapterConfig;

/** Error codes documented/observed for invalid or expired tokens. */
const AUTH_CODES = new Set([-8, -15, -16, -17, -300, -352]);

export function fyersAppIdHash(appId: string, secret: string) {
  return createHash('sha256').update(`${appId}:${secret}`).digest('hex');
}

export function mapFyersStatus(code: number, filled: number, qty: number): OrderStatus {
  switch (code) {
    case 1:
      return 'CANCELLED';
    case 2:
      return 'FILLED';
    case 4:
      return 'PENDING';
    case 5:
      return 'REJECTED';
    case 6:
      return filled > 0 && filled < qty ? 'PARTIALLY_FILLED' : 'OPEN';
    case 7:
      return 'EXPIRED';
    default:
      return 'UNKNOWN';
  }
}

/** "NSE:SBIN-EQ" + segment code (10 cash, 11 F&O) → canonical exchange. */
export function fyersCanonExchange(symbol: string, segment: number): string {
  const ex = symbol.split(':')[0]?.toUpperCase() ?? '';
  if (segment === 11) return ex === 'BSE' ? 'BFO' : ex === 'NSE' ? 'NFO' : ex;
  if (segment === 10) return ex;
  return ex === 'MCX' ? 'MCX' : `${ex}:${segment}`;
}

export function normalizeFyersOrder(o: Record<string, unknown>, clientCode: string): NormalizedOrder {
  const qty = num(o.qty);
  const filled = num(o.filledQty);
  const ticker = str(o.symbol);
  const exchange = fyersCanonExchange(ticker, num(o.segment));
  const fyToken = str(o.fyToken ?? o.fytoken);
  const orderType = orderTypeIn('FYERS', o.type);
  const tag = str(o.orderTag).replace(/^\d+:/, '');
  return {
    brokerOrderId: str(o.id),
    clientCode: str(o.clientId) || clientCode,
    symbol: ticker.includes(':') ? ticker.split(':')[1] : ticker,
    // fyToken = 4-digit exchange/segment code + zero-padded exchange token (refined via the master).
    symbolToken: fyToken.length > 4 ? String(Number(fyToken.slice(4))) : null,
    exchange,
    side: num(o.side) === -1 ? 'SELL' : 'BUY',
    orderType,
    productType: productIn('FYERS', str(o.productType), exchange),
    variety: o.offlineOrder === true ? 'AMO' : isStopLoss(orderType) ? 'STOPLOSS' : 'NORMAL',
    duration: o.orderValidity != null ? str(o.orderValidity) : null,
    price: num(o.limitPrice) || null,
    triggerPrice: num(o.stopPrice) || null,
    quantity: qty,
    filledQuantity: filled,
    averagePrice: num(o.tradedPrice) || null,
    lotSize: null,
    status: mapFyersStatus(num(o.status), filled, qty),
    rawStatus: str(o.status),
    orderTag: tag && tag.toLowerCase() !== 'untagged' ? tag : null,
    rejectionReason: o.message ? str(o.message) : null,
    updatedAt: parseIstDmy(o.orderDateTime),
    sourceBroker: 'FYERS',
    brokerSymbol: ticker || null,
  };
}

export class FyersAdapter extends RestBrokerBase implements BrokerAdapter {
  readonly broker = 'FYERS' as const;
  readonly supportsLive = true;
  readonly authType = 'OAUTH' as const;

  constructor(
    private readonly cfg: FyersConfig,
    private readonly dir?: InstrumentDirectory,
  ) {
    super(cfg);
  }

  getLoginUrl(credentials: BrokerCredentials, state: string, redirectUri: string): string {
    if (!credentials.apiKey) throw new BrokerError('AUTH', 'Fyers App ID not configured');
    const q = new URLSearchParams({ client_id: credentials.apiKey, redirect_uri: redirectUri, response_type: 'code', state });
    return `${this.cfg.apiBase}/generate-authcode?${q.toString()}`;
  }

  private tokensFrom(d: { access_token?: string; refresh_token?: string }, previousRefresh?: string): BrokerSessionTokens {
    if (!d.access_token) throw new BrokerError('AUTH', 'Fyers returned no access_token');
    return { jwtToken: d.access_token, refreshToken: d.refresh_token ?? previousRefresh, expiresAt: jwtExpiry(d.access_token) ?? nextIstTime(6, 30) };
  }

  async exchangeAuthCode(credentials: BrokerCredentials, query: Record<string, string>): Promise<BrokerSessionTokens> {
    if (query.s && query.s !== 'ok') throw new BrokerError('AUTH', query.message || 'Fyers login was not completed');
    const code = query.auth_code;
    if (!code) throw new BrokerError('AUTH', 'Fyers did not return an auth_code');
    if (!credentials.apiKey || !credentials.apiSecret) throw new BrokerError('AUTH', 'Fyers App ID / secret not configured');
    const d = await this.call<{ access_token?: string; refresh_token?: string }>('POST', '/validate-authcode', null, { grant_type: 'authorization_code', appIdHash: fyersAppIdHash(credentials.apiKey, credentials.apiSecret), code }, false);
    return this.tokensFrom(d);
  }

  async login(): Promise<BrokerSessionTokens> {
    throw new BrokerError('AUTH', 'Fyers needs a browser login: use "Login with Fyers"', { code: 'OAUTH_REQUIRED' });
  }

  /** Renew the access token from the stored refresh token (needs the PIN). */
  async refreshSession(ctx: BrokerContext): Promise<BrokerSessionTokens> {
    const { apiKey, apiSecret, pin } = ctx.credentials;
    if (!ctx.tokens?.refreshToken) throw new BrokerError('AUTH', 'No Fyers refresh token: log in with Fyers', { code: 'OAUTH_REQUIRED' });
    if (!pin) throw new BrokerError('AUTH', 'Save your Fyers PIN to renew the session automatically, or log in with Fyers', { code: 'OAUTH_REQUIRED' });
    if (!apiKey || !apiSecret) throw new BrokerError('AUTH', 'Fyers App ID / secret not configured');
    const d = await this.call<{ access_token?: string; refresh_token?: string }>('POST', '/validate-refresh-token', null, { grant_type: 'refresh_token', appIdHash: fyersAppIdHash(apiKey, apiSecret), refresh_token: ctx.tokens.refreshToken, pin }, false);
    return this.tokensFrom(d, ctx.tokens.refreshToken);
  }

  private auth(ctx: BrokerContext): Record<string, string> {
    if (!ctx.credentials.apiKey) throw new BrokerError('AUTH', 'Fyers App ID not configured');
    if (!ctx.tokens?.jwtToken) throw new BrokerError('AUTH', 'No active session');
    if (ctx.tokens.expiresAt.getTime() <= Date.now()) throw new BrokerError('AUTH', 'Session expired');
    return { Authorization: `${ctx.credentials.apiKey}:${ctx.tokens.jwtToken}` };
  }

  private async call<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, ctx: BrokerContext | null, body: unknown, mutating: boolean): Promise<T> {
    const res = await this.send({ method, url: path, headers: ctx ? this.auth(ctx) : {}, data: body }, mutating);
    const common = commonHttpError(res, mutating);
    if (common) throw common;
    const d = res.data as { s?: string; code?: number; message?: string } | string;
    if (typeof d === 'object' && d?.s === 'ok' && res.status < 300) return d as T;
    const msg = typeof d === 'object' ? (d?.message ?? '') : '';
    const code = typeof d === 'object' ? Number(d?.code ?? 0) : 0;
    if (looksLikeIpError(msg)) throw new BrokerError('IP_NOT_ALLOWED', msg, { code: String(code) });
    if (res.status === 401 || AUTH_CODES.has(code) || /token.*(expired|invalid)|(expired|invalid).*token/i.test(msg)) throw new BrokerError('AUTH', msg || 'Fyers session invalid', { code: String(code) });
    if (typeof d === 'object' && d?.s === 'error' && res.status < 500) throw new BrokerError('REJECTED', msg || 'Rejected by Fyers', { code: String(code) });
    throw new BrokerError(mutating ? 'UNKNOWN' : 'SERVER_ERROR', msg || `Unexpected Fyers response (HTTP ${res.status})`);
  }

  async getProfile(ctx: BrokerContext) {
    const d = await this.call<{ data?: { fy_id?: string; name?: string; display_name?: string | null } }>('GET', '/profile', ctx, undefined, false);
    return { clientCode: str(d.data?.fy_id), name: d.data?.name || d.data?.display_name || undefined };
  }

  private orderFields(req: { orderType: string; price?: number | null; triggerPrice?: number | null; quantity: number }) {
    return {
      qty: req.quantity,
      type: orderTypeOut('FYERS', req.orderType),
      limitPrice: req.orderType === 'LIMIT' || req.orderType === 'STOPLOSS_LIMIT' ? req.price ?? 0 : 0,
      stopPrice: isStopLoss(req.orderType) ? req.triggerPrice ?? 0 : 0,
    };
  }

  async placeOrder(ctx: BrokerContext, req: PlaceOrderRequest): Promise<PlaceOrderResult> {
    this.auth(ctx);
    assertTag('FYERS', req.orderTag);
    const inst = await resolveChildInstrument('FYERS', this.dir, req);
    await this.throttle(ctx.credentials.apiKey!);
    const body = {
      symbol: inst.brokerSymbol,
      side: req.side === 'SELL' ? -1 : 1,
      productType: productOut('FYERS', req.productType, inst.exchange),
      validity: 'DAY',
      disclosedQty: 0,
      offlineOrder: req.variety === 'AMO',
      stopLoss: 0,
      takeProfit: 0,
      orderTag: req.orderTag,
      ...this.orderFields(req),
    };
    const d = await this.call<{ id?: string }>('POST', '/orders/sync', ctx, body, true);
    if (!d?.id) throw new BrokerError('UNKNOWN', 'Fyers place order returned ok without order id');
    return { brokerOrderId: String(d.id) };
  }

  async modifyOrder(ctx: BrokerContext, req: ModifyOrderRequest) {
    this.auth(ctx);
    await this.throttle(ctx.credentials.apiKey!);
    await this.call('PATCH', '/orders/sync', ctx, { id: req.brokerOrderId, ...this.orderFields(req) }, true);
    return { brokerOrderId: req.brokerOrderId };
  }

  async cancelOrder(ctx: BrokerContext, req: CancelOrderRequest) {
    this.auth(ctx);
    await this.throttle(ctx.credentials.apiKey!);
    await this.call('DELETE', '/orders/sync', ctx, { id: req.brokerOrderId }, true);
    return { brokerOrderId: req.brokerOrderId };
  }

  async getOrderBook(ctx: BrokerContext): Promise<NormalizedOrder[]> {
    const d = await this.call<{ orderBook?: Array<Record<string, unknown>> }>('GET', '/orders', ctx, undefined, false);
    const out: NormalizedOrder[] = [];
    for (const r of d.orderBook ?? []) {
      const o = normalizeFyersOrder(r, ctx.clientCode);
      const canon = ['NSE', 'BSE', 'NFO', 'BFO'].includes(o.exchange) ? (o.exchange as CanonExchange) : null;
      if (canon && o.brokerSymbol && this.dir?.has('FYERS')) {
        const rec = await this.dir.byBrokerSymbol('FYERS', canon, o.brokerSymbol).catch(() => null);
        if (rec) {
          o.symbolToken = rec.token;
          o.lotSize = rec.lotSize;
        }
      }
      if (o.lotSize == null) o.lotSize = canon === 'NSE' || canon === 'BSE' ? 1 : null;
      out.push(o);
    }
    return out;
  }

  async getPositions(ctx: BrokerContext): Promise<NormalizedPosition[]> {
    const d = await this.call<{ netPositions?: Array<Record<string, unknown>> }>('GET', '/positions', ctx, undefined, false);
    return (d.netPositions ?? []).map((p) => {
      const ticker = str(p.symbol);
      const exchange = fyersCanonExchange(ticker, num(p.segment));
      const fyToken = str(p.fyToken);
      return {
        symbol: ticker.includes(':') ? ticker.split(':')[1] : ticker,
        symbolToken: fyToken.length > 4 ? String(Number(fyToken.slice(4))) : null,
        exchange,
        productType: productIn('FYERS', str(p.productType), exchange),
        netQuantity: num(p.netQty),
        averagePrice: num(p.netAvg) || null,
        ltp: num(p.ltp) || null,
        realizedPnl: p.realized_profit != null ? num(p.realized_profit) : null,
        unrealizedPnl: p.unrealized_profit != null ? num(p.unrealized_profit) : null,
      };
    });
  }
}
