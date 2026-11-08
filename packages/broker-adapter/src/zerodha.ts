/**
 * Zerodha Kite Connect v3 adapter.
 *
 * Implemented from the official docs (kite.trade/docs/connect/v3, reviewed Oct 2026):
 *  - Login is interactive: the user opens kite.zerodha.com/connect/login?v=3&api_key=…, Kite redirects
 *    to the redirect URL registered on the app with ?request_token=…; we POST /session/token with
 *    checksum = SHA-256(api_key + request_token + api_secret). `redirect_params` carries our OAuth state.
 *  - access_token expires at 6:00 AM IST next day (regulatory). No refresh token for retail apps.
 *  - Auth header: "Authorization: token api_key:access_token", plus "X-Kite-Version: 3".
 *  - Orders are form-encoded. tag: alphanumeric, max 20 chars. MARKET / SL-M require market_protection
 *    (the engine converts MARKET → LIMIT, but -1 = automatic protection is sent if one gets through).
 *  - Limits: 10 order requests/s, 400 orders/min, 5000/day per user/API key; 25 modifications/order.
 *  - Orders must come from the static IP registered on the Kite Connect app (SEBI, from 1-Apr-2026).
 */
import { createHash } from 'node:crypto';
import type { CancelOrderRequest, ModifyOrderRequest, NormalizedOrder, PlaceOrderRequest } from '@ct/shared';
import { BrokerError } from './errors.js';
import { RestBrokerBase, commonHttpError, looksLikeIpError, mapTextStatus, nextIstTime, num, parseIstIso, str, type RestAdapterConfig } from './rest-base.js';
import { isMarketLike, isStopLoss, orderTypeIn, orderTypeOut, productIn, productOut } from './canonical.js';
import type { InstrumentDirectory } from './instruments.js';
import { assertTag, resolveChildInstrument } from './resolve.js';
import type { BrokerAdapter, BrokerContext, BrokerCredentials, BrokerSessionTokens, NormalizedPosition, PlaceOrderResult } from './types.js';

export interface ZerodhaConfig extends RestAdapterConfig {
  /** https://kite.zerodha.com */
  loginBase: string;
}

const REJECT_TYPES = new Set(['InputException', 'OrderException', 'MarginException', 'HoldingException', 'UserException', 'PermissionException']);

export function normalizeKiteOrder(o: Record<string, unknown>, clientCode: string): NormalizedOrder {
  const qty = num(o.quantity);
  const filled = num(o.filled_quantity);
  const exchange = str(o.exchange);
  const instrumentToken = num(o.instrument_token);
  const orderType = orderTypeIn('ZERODHA', o.order_type);
  return {
    brokerOrderId: str(o.order_id),
    clientCode: str(o.placed_by) || clientCode,
    symbol: str(o.tradingsymbol),
    // instrument_token = exchange_token << 8 | segment
    symbolToken: instrumentToken ? String(Math.floor(instrumentToken / 256)) : null,
    exchange,
    side: str(o.transaction_type).toUpperCase() === 'SELL' ? 'SELL' : 'BUY',
    orderType,
    productType: productIn('ZERODHA', str(o.product), exchange),
    variety: str(o.variety) === 'amo' ? 'AMO' : isStopLoss(orderType) ? 'STOPLOSS' : 'NORMAL',
    duration: o.validity != null ? str(o.validity) : null,
    price: num(o.price) || null,
    triggerPrice: num(o.trigger_price) || null,
    quantity: qty,
    filledQuantity: filled,
    averagePrice: num(o.average_price) || null,
    lotSize: null,
    status: mapTextStatus(str(o.status), filled, qty),
    rawStatus: str(o.status),
    orderTag: o.tag ? str(o.tag) : null,
    rejectionReason: o.status_message ? str(o.status_message) : null,
    updatedAt: parseIstIso(o.exchange_update_timestamp ?? o.exchange_timestamp ?? o.order_timestamp),
    sourceBroker: 'ZERODHA',
    brokerSymbol: str(o.tradingsymbol),
  };
}

export class ZerodhaAdapter extends RestBrokerBase implements BrokerAdapter {
  readonly broker = 'ZERODHA' as const;
  readonly supportsLive = true;
  readonly authType = 'OAUTH' as const;

  constructor(
    private readonly cfg: ZerodhaConfig,
    private readonly dir?: InstrumentDirectory,
  ) {
    super(cfg);
  }

  getLoginUrl(credentials: BrokerCredentials, state: string): string {
    if (!credentials.apiKey) throw new BrokerError('AUTH', 'Kite API key not configured');
    const q = new URLSearchParams({ v: '3', api_key: credentials.apiKey, redirect_params: `state=${state}` });
    return `${this.cfg.loginBase}/connect/login?${q.toString()}`;
  }

  async exchangeAuthCode(credentials: BrokerCredentials, query: Record<string, string>): Promise<BrokerSessionTokens> {
    if (query.status && query.status !== 'success') throw new BrokerError('AUTH', `Kite login was not completed (${query.status})`);
    const requestToken = query.request_token;
    if (!requestToken) throw new BrokerError('AUTH', 'Kite did not return a request_token');
    if (!credentials.apiKey || !credentials.apiSecret) throw new BrokerError('AUTH', 'Kite API key/secret not configured');
    const checksum = createHash('sha256').update(credentials.apiKey + requestToken + credentials.apiSecret).digest('hex');
    const d = await this.call<{ access_token: string; user_id?: string; user_name?: string }>('POST', '/session/token', null, { api_key: credentials.apiKey, request_token: requestToken, checksum }, false);
    if (!d?.access_token) throw new BrokerError('AUTH', 'Kite token exchange returned no access_token');
    return { jwtToken: d.access_token, expiresAt: nextIstTime(6, 0), profileHint: { clientCode: d.user_id, name: d.user_name } };
  }

  async login(): Promise<BrokerSessionTokens> {
    throw new BrokerError('AUTH', 'Zerodha needs a browser login: use "Login with Zerodha"', { code: 'OAUTH_REQUIRED' });
  }

  private auth(ctx: BrokerContext): Record<string, string> {
    if (!ctx.credentials.apiKey) throw new BrokerError('AUTH', 'Kite API key not configured');
    if (!ctx.tokens?.jwtToken) throw new BrokerError('AUTH', 'No active session');
    if (ctx.tokens.expiresAt.getTime() <= Date.now()) throw new BrokerError('AUTH', 'Session expired');
    return { Authorization: `token ${ctx.credentials.apiKey}:${ctx.tokens.jwtToken}` };
  }

  private async call<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, ctx: BrokerContext | null, body: Record<string, unknown> | undefined, mutating: boolean): Promise<T> {
    const headers = { 'X-Kite-Version': '3', ...(ctx ? this.auth(ctx) : {}) };
    const res = await this.send({ method, url: path, headers, data: body, form: true }, mutating);
    const common = commonHttpError(res, mutating);
    if (common) throw common;
    const d = res.data as { status?: string; data?: unknown; message?: string; error_type?: string } | string;
    if (typeof d === 'object' && d?.status === 'success') return d.data as T;
    const msg = typeof d === 'object' ? (d?.message ?? '') : '';
    const et = typeof d === 'object' ? (d?.error_type ?? '') : '';
    if (looksLikeIpError(msg)) throw new BrokerError('IP_NOT_ALLOWED', msg || 'Request IP not allowed for this Kite Connect app', { code: et });
    if (et === 'TokenException' || res.status === 401) throw new BrokerError('AUTH', msg || 'Kite session invalid', { code: et || 'TokenException' });
    if (REJECT_TYPES.has(et)) throw new BrokerError('REJECTED', msg || 'Rejected by Kite', { code: et });
    if (et === 'NetworkException' || et === 'GeneralException' || et === 'DataException') throw new BrokerError(mutating ? 'UNKNOWN' : 'SERVER_ERROR', msg || et, { code: et });
    if (res.status >= 400 && res.status < 500 && et) throw new BrokerError('REJECTED', msg || `Kite HTTP ${res.status}`, { code: et });
    throw new BrokerError(mutating ? 'UNKNOWN' : 'SERVER_ERROR', msg || `Unexpected Kite response (HTTP ${res.status})`);
  }

  async getProfile(ctx: BrokerContext) {
    const d = await this.call<{ user_id: string; user_name?: string }>('GET', '/user/profile', ctx, undefined, false);
    return { clientCode: d.user_id, name: d.user_name };
  }

  private orderFields(req: { orderType: string; price?: number | null; triggerPrice?: number | null; quantity: number }) {
    const type = String(orderTypeOut('ZERODHA', req.orderType));
    return {
      order_type: type,
      quantity: req.quantity,
      validity: 'DAY',
      price: req.orderType === 'LIMIT' || req.orderType === 'STOPLOSS_LIMIT' ? req.price ?? 0 : undefined,
      trigger_price: isStopLoss(req.orderType) ? req.triggerPrice ?? 0 : undefined,
      market_protection: isMarketLike(req.orderType) ? -1 : undefined,
    };
  }

  async placeOrder(ctx: BrokerContext, req: PlaceOrderRequest): Promise<PlaceOrderResult> {
    this.auth(ctx);
    assertTag('ZERODHA', req.orderTag);
    const inst = await resolveChildInstrument('ZERODHA', this.dir, req);
    const variety = req.variety === 'AMO' ? 'amo' : 'regular';
    await this.throttle(ctx.credentials.apiKey!);
    const body = {
      tradingsymbol: inst.brokerSymbol,
      exchange: inst.exchange,
      transaction_type: req.side,
      product: productOut('ZERODHA', req.productType, inst.exchange),
      tag: req.orderTag,
      ...this.orderFields(req),
    };
    const d = await this.call<{ order_id?: string }>('POST', `/orders/${variety}`, ctx, body, true);
    if (!d?.order_id) throw new BrokerError('UNKNOWN', 'Kite place order returned success without order_id');
    return { brokerOrderId: String(d.order_id) };
  }

  async modifyOrder(ctx: BrokerContext, req: ModifyOrderRequest) {
    this.auth(ctx);
    await this.throttle(ctx.credentials.apiKey!);
    const variety = req.variety === 'AMO' ? 'amo' : 'regular';
    await this.call('PUT', `/orders/${variety}/${encodeURIComponent(req.brokerOrderId)}`, ctx, this.orderFields(req), true);
    return { brokerOrderId: req.brokerOrderId };
  }

  async cancelOrder(ctx: BrokerContext, req: CancelOrderRequest) {
    this.auth(ctx);
    await this.throttle(ctx.credentials.apiKey!);
    const variety = req.variety === 'AMO' ? 'amo' : 'regular';
    await this.call('DELETE', `/orders/${variety}/${encodeURIComponent(req.brokerOrderId)}`, ctx, undefined, true);
    return { brokerOrderId: req.brokerOrderId };
  }

  async getOrderBook(ctx: BrokerContext): Promise<NormalizedOrder[]> {
    const rows = (await this.call<Array<Record<string, unknown>> | null>('GET', '/orders', ctx, undefined, false)) ?? [];
    const out: NormalizedOrder[] = [];
    for (const r of rows) {
      const o = normalizeKiteOrder(r, ctx.clientCode);
      o.lotSize = this.dir ? await this.dir.lotSize('ZERODHA', o.exchange, o.symbolToken) : o.exchange === 'NFO' || o.exchange === 'BFO' ? null : 1;
      out.push(o);
    }
    return out;
  }

  async getPositions(ctx: BrokerContext): Promise<NormalizedPosition[]> {
    const d = await this.call<{ net?: Array<Record<string, unknown>> }>('GET', '/portfolio/positions', ctx, undefined, false);
    return (d?.net ?? []).map((p) => ({
      symbol: str(p.tradingsymbol),
      symbolToken: num(p.instrument_token) ? String(Math.floor(num(p.instrument_token) / 256)) : null,
      exchange: str(p.exchange),
      productType: productIn('ZERODHA', str(p.product), str(p.exchange)),
      netQuantity: num(p.quantity),
      averagePrice: num(p.average_price) || null,
      ltp: num(p.last_price) || null,
      realizedPnl: p.realised != null ? num(p.realised) : null,
      unrealizedPnl: p.unrealised != null ? num(p.unrealised) : null,
    }));
  }
}

