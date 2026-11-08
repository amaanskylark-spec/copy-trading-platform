/**
 * Upstox adapter (API v2 for login/reads, v3 for order place/modify/cancel).
 *
 * From the official docs (upstox.com/developer/api-documentation, reviewed Oct 2026):
 *  - Login: GET api.upstox.com/v2/login/authorization/dialog?response_type=code&client_id&redirect_uri&state
 *    → redirect ?code=…&state=…; POST /v2/login/authorization/token (form: code, client_id,
 *    client_secret, redirect_uri, grant_type=authorization_code) → access_token, user_id, user_name.
 *  - The access token expires at 3:30 AM IST the next day; Upstox issues no refresh tokens.
 *  - Orders: api-hft.upstox.com/v3/order/{place|modify|cancel}. instrument_token is an Upstox
 *    instrument key: "NSE_FO|<exchange token>" for F&O, "NSE_EQ|<ISIN>" for equity (needs the
 *    instrument master). product: I (intraday), D (delivery / F&O carry-forward), MTF.
 *    market_protection: -1 = automatic (0 would be rejected for MARKET orders from API).
 *  - Order book: GET /v2/order/retrieve-all. Positions: /v2/portfolio/short-term-positions.
 *  - Orders must come from the static IP registered on the Upstox app (SEBI, from 1-Apr-2026).
 */
import type { CancelOrderRequest, ModifyOrderRequest, NormalizedOrder, PlaceOrderRequest } from '@ct/shared';
import { BrokerError } from './errors.js';
import { RestBrokerBase, commonHttpError, looksLikeIpError, mapTextStatus, nextIstTime, num, parseIstIso, str, type RestAdapterConfig } from './rest-base.js';
import { isMarketLike, isStopLoss, orderTypeIn, orderTypeOut, productIn, productOut, requireCanonExchange, type CanonExchange } from './canonical.js';
import { upstoxSegment, type InstrumentDirectory } from './instruments.js';
import { assertTag, resolveChildInstrument } from './resolve.js';
import type { BrokerAdapter, BrokerContext, BrokerCredentials, BrokerSessionTokens, NormalizedPosition, PlaceOrderResult } from './types.js';

export interface UpstoxConfig extends RestAdapterConfig {
  /** https://api.upstox.com */
  apiBase: string;
  /** https://api-hft.upstox.com */
  orderBase: string;
}

const AUTH_CODES = new Set(['UDAPI100050', 'UDAPI100016', 'UDAPI100067']);

/** "NSE_FO|43919" → exchange token for F&O keys; equity keys carry an ISIN (null here). */
export function upstoxKeyToken(key: string): string | null {
  const [seg, id] = key.split('|');
  return seg?.endsWith('_FO') && /^\d+$/.test(id ?? '') ? id : null;
}

export function normalizeUpstoxOrder(o: Record<string, unknown>, clientCode: string): NormalizedOrder {
  const qty = num(o.quantity);
  const filled = num(o.filled_quantity);
  const exchange = str(o.exchange);
  const key = str(o.instrument_token ?? o.instrument_key);
  const orderType = orderTypeIn('UPSTOX', o.order_type);
  return {
    brokerOrderId: str(o.order_id),
    clientCode: str(o.placed_by) || clientCode,
    symbol: str(o.trading_symbol ?? o.tradingsymbol),
    symbolToken: upstoxKeyToken(key),
    exchange,
    side: str(o.transaction_type).toUpperCase() === 'SELL' ? 'SELL' : 'BUY',
    orderType,
    productType: productIn('UPSTOX', str(o.product), exchange),
    variety: o.is_amo === true ? 'AMO' : isStopLoss(orderType) ? 'STOPLOSS' : 'NORMAL',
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
    updatedAt: parseIstIso(o.exchange_timestamp ?? o.order_timestamp),
    sourceBroker: 'UPSTOX',
    brokerSymbol: key || null,
  };
}

export class UpstoxAdapter extends RestBrokerBase implements BrokerAdapter {
  readonly broker = 'UPSTOX' as const;
  readonly supportsLive = true;
  readonly authType = 'OAUTH' as const;

  constructor(
    private readonly cfg: UpstoxConfig,
    private readonly dir?: InstrumentDirectory,
  ) {
    super(cfg);
  }

  getLoginUrl(credentials: BrokerCredentials, state: string, redirectUri: string): string {
    if (!credentials.apiKey) throw new BrokerError('AUTH', 'Upstox API key not configured');
    const q = new URLSearchParams({ response_type: 'code', client_id: credentials.apiKey, redirect_uri: redirectUri, state });
    return `${this.cfg.apiBase}/v2/login/authorization/dialog?${q.toString()}`;
  }

  async exchangeAuthCode(credentials: BrokerCredentials, query: Record<string, string>, redirectUri: string): Promise<BrokerSessionTokens> {
    if (!query.code) throw new BrokerError('AUTH', query.error_description || query.error || 'Upstox did not return an authorization code');
    if (!credentials.apiKey || !credentials.apiSecret) throw new BrokerError('AUTH', 'Upstox API key/secret not configured');
    const res = await this.send(
      { method: 'POST', url: '/v2/login/authorization/token', form: true, data: { code: query.code, client_id: credentials.apiKey, client_secret: credentials.apiSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' } },
      false,
    );
    const d = (res.data ?? {}) as { access_token?: string; user_id?: string; user_name?: string; data?: { access_token?: string; user_id?: string; user_name?: string } };
    const t = d.access_token ? d : (d.data ?? {});
    if (res.status !== 200 || !t.access_token) throw this.toError(res.status, res.data, false, res.text);
    return { jwtToken: t.access_token, expiresAt: nextIstTime(3, 30), profileHint: { clientCode: t.user_id, name: t.user_name } };
  }

  async login(): Promise<BrokerSessionTokens> {
    throw new BrokerError('AUTH', 'Upstox needs a browser login: use "Login with Upstox"', { code: 'OAUTH_REQUIRED' });
  }

  private auth(ctx: BrokerContext): Record<string, string> {
    if (!ctx.tokens?.jwtToken) throw new BrokerError('AUTH', 'No active session');
    if (ctx.tokens.expiresAt.getTime() <= Date.now()) throw new BrokerError('AUTH', 'Session expired');
    return { Authorization: `Bearer ${ctx.tokens.jwtToken}` };
  }

  private toError(status: number, data: unknown, mutating: boolean, text: string): BrokerError {
    const common = commonHttpError({ status, data, text }, mutating);
    if (common) return common;
    const errs = (data as { errors?: Array<{ errorCode?: string; error_code?: string; message?: string }> })?.errors ?? [];
    const code = errs[0]?.errorCode ?? errs[0]?.error_code ?? '';
    const msg = errs[0]?.message ?? '';
    if (looksLikeIpError(msg)) return new BrokerError('IP_NOT_ALLOWED', msg, { code });
    if (status === 401 || AUTH_CODES.has(code)) return new BrokerError('AUTH', msg || 'Upstox session invalid', { code });
    if (status >= 400 && status < 500) return new BrokerError('REJECTED', msg || `Upstox HTTP ${status}`, { code });
    return new BrokerError(mutating ? 'UNKNOWN' : 'SERVER_ERROR', msg || `Unexpected Upstox response (HTTP ${status})`, { code });
  }

  private async call<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, ctx: BrokerContext, opts: { data?: unknown; params?: Record<string, unknown>; hft?: boolean }, mutating: boolean): Promise<T> {
    const res = await this.send({ method, url: path, headers: this.auth(ctx), data: opts.data, params: opts.params, baseURL: opts.hft ? this.cfg.orderBase : undefined }, mutating);
    const d = res.data as { status?: string; data?: unknown };
    if (res.status < 300 && typeof d === 'object' && d?.status === 'success') return d.data as T;
    throw this.toError(res.status, res.data, mutating, res.text);
  }

  async getProfile(ctx: BrokerContext) {
    const d = await this.call<{ user_id: string; user_name?: string }>('GET', '/v2/user/profile', ctx, {}, false);
    return { clientCode: d.user_id, name: d.user_name };
  }

  private direct = (ex: CanonExchange, token: string) => (ex === 'NFO' || ex === 'BFO' ? `${upstoxSegment(ex)}|${token}` : null);

  async placeOrder(ctx: BrokerContext, req: PlaceOrderRequest): Promise<PlaceOrderResult> {
    this.auth(ctx);
    assertTag('UPSTOX', req.orderTag);
    const inst = await resolveChildInstrument('UPSTOX', this.dir, req, this.direct);
    await this.throttle(ctx.credentials.apiKey ?? ctx.clientCode);
    const body = {
      quantity: req.quantity,
      product: productOut('UPSTOX', req.productType, inst.exchange),
      validity: 'DAY',
      price: req.orderType === 'LIMIT' || req.orderType === 'STOPLOSS_LIMIT' ? req.price ?? 0 : 0,
      tag: req.orderTag,
      instrument_token: inst.brokerSymbol,
      order_type: orderTypeOut('UPSTOX', req.orderType),
      transaction_type: req.side,
      disclosed_quantity: 0,
      trigger_price: isStopLoss(req.orderType) ? req.triggerPrice ?? 0 : 0,
      is_amo: req.variety === 'AMO',
      slice: false,
      ...(isMarketLike(req.orderType) ? { market_protection: -1 } : {}),
    };
    const d = await this.call<{ order_ids?: string[]; order_id?: string }>('POST', '/v3/order/place', ctx, { data: body, hft: true }, true);
    const id = d?.order_ids?.[0] ?? d?.order_id;
    if (!id) throw new BrokerError('UNKNOWN', 'Upstox place order returned success without order id');
    return { brokerOrderId: String(id) };
  }

  async modifyOrder(ctx: BrokerContext, req: ModifyOrderRequest) {
    this.auth(ctx);
    requireCanonExchange('UPSTOX', req.exchange);
    await this.throttle(ctx.credentials.apiKey ?? ctx.clientCode);
    const body = {
      order_id: req.brokerOrderId,
      quantity: req.quantity,
      validity: 'DAY',
      price: req.orderType === 'LIMIT' || req.orderType === 'STOPLOSS_LIMIT' ? req.price ?? 0 : 0,
      order_type: orderTypeOut('UPSTOX', req.orderType),
      disclosed_quantity: 0,
      trigger_price: isStopLoss(req.orderType) ? req.triggerPrice ?? 0 : 0,
      ...(isMarketLike(req.orderType) ? { market_protection: -1 } : {}),
    };
    await this.call('PUT', '/v3/order/modify', ctx, { data: body, hft: true }, true);
    return { brokerOrderId: req.brokerOrderId };
  }

  async cancelOrder(ctx: BrokerContext, req: CancelOrderRequest) {
    this.auth(ctx);
    await this.throttle(ctx.credentials.apiKey ?? ctx.clientCode);
    await this.call('DELETE', '/v3/order/cancel', ctx, { params: { order_id: req.brokerOrderId }, hft: true }, true);
    return { brokerOrderId: req.brokerOrderId };
  }

  async getOrderBook(ctx: BrokerContext): Promise<NormalizedOrder[]> {
    const rows = (await this.call<Array<Record<string, unknown>> | null>('GET', '/v2/order/retrieve-all', ctx, {}, false)) ?? [];
    const out: NormalizedOrder[] = [];
    for (const r of rows) {
      const o = normalizeUpstoxOrder(r, ctx.clientCode);
      // Equity keys carry an ISIN: look up the exchange token so other brokers can copy it.
      if (!o.symbolToken && o.brokerSymbol && this.dir?.has('UPSTOX') && (o.exchange === 'NSE' || o.exchange === 'BSE')) {
        o.symbolToken = (await this.dir.byBrokerSymbol('UPSTOX', o.exchange, o.brokerSymbol).catch(() => null))?.token ?? null;
      }
      o.lotSize = this.dir ? await this.dir.lotSize('UPSTOX', o.exchange, o.symbolToken) : o.exchange === 'NFO' || o.exchange === 'BFO' ? null : 1;
      out.push(o);
    }
    return out;
  }

  async getPositions(ctx: BrokerContext): Promise<NormalizedPosition[]> {
    const rows = (await this.call<Array<Record<string, unknown>> | null>('GET', '/v2/portfolio/short-term-positions', ctx, {}, false)) ?? [];
    return rows.map((p) => ({
      symbol: str(p.trading_symbol ?? p.tradingsymbol),
      symbolToken: upstoxKeyToken(str(p.instrument_token)),
      exchange: str(p.exchange),
      productType: productIn('UPSTOX', str(p.product), str(p.exchange)),
      netQuantity: num(p.quantity),
      averagePrice: num(p.average_price) || null,
      ltp: num(p.last_price) || null,
      realizedPnl: p.realised != null ? num(p.realised) : null,
      unrealizedPnl: p.unrealised != null ? num(p.unrealised) : null,
    }));
  }
}
