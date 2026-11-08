/**
 * Dhan (DhanHQ v2) adapter.
 *
 * From the official docs (dhanhq.co/docs/v2, reviewed Oct 2026):
 *  - Token: POST auth.dhan.co/app/generateAccessToken?dhanClientId&pin&totp → { dhanClientId,
 *    dhanClientName, accessToken, expiryTime } (24-hour validity). Alternatively the user pastes a
 *    24-hour token generated on web.dhan.co (My Profile → DhanHQ Trading APIs).
 *  - REST base https://api.dhan.co/v2, headers "access-token" (+ "client-id").
 *  - Orders: POST /orders, PUT /orders/{id}, DELETE /orders/{id}; GET /orders (book),
 *    GET /orders/external/{correlationId}; GET /positions; GET /profile (no holder name).
 *    securityId IS the exchange token → no instrument lookup needed.
 *    correlationId: max 30 chars [a-zA-Z0-9 _-]. exchangeSegment NSE_EQ | NSE_FNO | BSE_EQ | BSE_FNO.
 *  - Status: TRANSIT, PENDING, PART_TRADED, TRADED, REJECTED, CANCELLED, EXPIRED.
 *  - Errors: { errorType, errorCode: DH-901 auth, DH-902 access, DH-904 rate limit, DH-905 input,
 *    DH-906 order, DH-907 data, DH-908 server, DH-909 network, DH-910 other, errorMessage }.
 *  - Limits: order APIs 10/s, 250/min, 1000/h, 7000/day; 25 modifications per order.
 *  - Market orders via API are converted to LIMIT with MPP; orders require a whitelisted static IP.
 */
import type { CancelOrderRequest, ModifyOrderRequest, NormalizedOrder, OrderStatus, PlaceOrderRequest } from '@ct/shared';
import { BrokerError } from './errors.js';
import { RestBrokerBase, commonHttpError, jwtExpiry, looksLikeIpError, num, parseIstIso, str, type RestAdapterConfig } from './rest-base.js';
import { isStopLoss, orderTypeIn, orderTypeOut, productIn, productOut, type CanonExchange } from './canonical.js';
import type { InstrumentDirectory } from './instruments.js';
import { assertTag, resolveChildInstrument } from './resolve.js';
import { generateTotp } from './totp.js';
import type { BrokerAdapter, BrokerContext, BrokerCredentials, BrokerSessionTokens, NormalizedPosition, PlaceOrderResult } from './types.js';

export interface DhanConfig extends RestAdapterConfig {
  /** https://api.dhan.co/v2 */
  apiBase: string;
  /** https://auth.dhan.co */
  authBase: string;
}

const SEG_OUT: Record<CanonExchange, string> = { NSE: 'NSE_EQ', NFO: 'NSE_FNO', BSE: 'BSE_EQ', BFO: 'BSE_FNO' };
const SEG_IN: Record<string, string> = { NSE_EQ: 'NSE', NSE_FNO: 'NFO', BSE_EQ: 'BSE', BSE_FNO: 'BFO', MCX_COMM: 'MCX', NSE_CURRENCY: 'CDS', BSE_CURRENCY: 'BCD' };

export function mapDhanStatus(raw: string, filled: number, qty: number): OrderStatus {
  switch (raw.toUpperCase()) {
    case 'TRANSIT':
      return 'PENDING';
    case 'PENDING':
      return filled > 0 && filled < qty ? 'PARTIALLY_FILLED' : 'OPEN';
    case 'PART_TRADED':
      return 'PARTIALLY_FILLED';
    case 'TRADED':
      return 'FILLED';
    case 'REJECTED':
      return 'REJECTED';
    case 'CANCELLED':
      return 'CANCELLED';
    case 'EXPIRED':
      return 'EXPIRED';
    default:
      return 'UNKNOWN';
  }
}

/** Dhan reports IST timestamps; "expiryTime" may be "2026-01-01T00:00:00.000". */
function parseDhanExpiry(s: unknown): Date | null {
  const iso = parseIstIso(s);
  return iso ? new Date(new Date(iso).getTime() - 60_000) : null;
}

export function normalizeDhanOrder(o: Record<string, unknown>, clientCode: string): NormalizedOrder {
  const qty = num(o.quantity);
  const filled = num(o.filledQty);
  const seg = str(o.exchangeSegment);
  const exchange = SEG_IN[seg] ?? seg;
  const orderType = orderTypeIn('DHAN', o.orderType);
  const securityId = str(o.securityId);
  return {
    brokerOrderId: str(o.orderId),
    clientCode: str(o.dhanClientId) || clientCode,
    symbol: str(o.tradingSymbol) || securityId,
    symbolToken: securityId || null,
    exchange,
    side: str(o.transactionType).toUpperCase() === 'SELL' ? 'SELL' : 'BUY',
    orderType,
    productType: productIn('DHAN', str(o.productType), exchange),
    variety: o.afterMarketOrder === true ? 'AMO' : isStopLoss(orderType) ? 'STOPLOSS' : 'NORMAL',
    duration: o.validity != null ? str(o.validity) : null,
    price: num(o.price) || null,
    triggerPrice: num(o.triggerPrice) || null,
    quantity: qty,
    filledQuantity: filled,
    averagePrice: num(o.averageTradedPrice) || null,
    lotSize: null,
    status: mapDhanStatus(str(o.orderStatus), filled, qty),
    rawStatus: str(o.orderStatus),
    orderTag: o.correlationId ? str(o.correlationId) : null,
    rejectionReason: o.omsErrorDescription ? str(o.omsErrorDescription) : null,
    updatedAt: parseIstIso(o.updateTime ?? o.exchangeTime ?? o.createTime),
    sourceBroker: 'DHAN',
    brokerSymbol: securityId || null,
  };
}

export class DhanAdapter extends RestBrokerBase implements BrokerAdapter {
  readonly broker = 'DHAN' as const;
  readonly supportsLive = true;
  readonly authType = 'PASSWORD_TOTP' as const;

  constructor(
    private readonly cfg: DhanConfig,
    private readonly dir?: InstrumentDirectory,
  ) {
    super(cfg);
  }

  /**
   * PIN + TOTP (preferred: renewable without the browser) or a pasted 24-hour access token.
   */
  async login(credentials: BrokerCredentials, opts: { totp?: string } = {}): Promise<BrokerSessionTokens> {
    if (credentials.pin) {
      const totp = opts.totp ?? (credentials.totpSecret ? generateTotp(credentials.totpSecret) : undefined);
      if (totp) {
        const res = await this.send(
          { method: 'POST', url: '/app/generateAccessToken', baseURL: this.cfg.authBase, params: { dhanClientId: credentials.clientCode, pin: credentials.pin, totp } },
          false,
        );
        const d = (res.data ?? {}) as { accessToken?: string; dhanClientId?: string; dhanClientName?: string; expiryTime?: string; message?: string; errorMessage?: string };
        if (res.status >= 300 || !d.accessToken) {
          const common = commonHttpError(res, false);
          if (common) throw common;
          throw new BrokerError('AUTH', d.errorMessage || d.message || `Dhan token generation failed (HTTP ${res.status})`);
        }
        return {
          jwtToken: d.accessToken,
          expiresAt: parseDhanExpiry(d.expiryTime) ?? jwtExpiry(d.accessToken) ?? new Date(Date.now() + 23 * 3600_000),
          profileHint: { clientCode: d.dhanClientId, name: d.dhanClientName },
        };
      }
      if (!credentials.accessToken) throw new BrokerError('AUTH', 'TOTP required (no TOTP secret stored)', { code: 'TOTP_REQUIRED' });
    }
    if (credentials.accessToken) {
      const exp = jwtExpiry(credentials.accessToken) ?? new Date(Date.now() + 23 * 3600_000);
      if (exp.getTime() <= Date.now()) throw new BrokerError('AUTH', 'The pasted Dhan access token has expired: generate a new one on web.dhan.co');
      return { jwtToken: credentials.accessToken, expiresAt: exp };
    }
    throw new BrokerError('AUTH', 'Dhan PIN or access token not configured');
  }

  private auth(ctx: BrokerContext): Record<string, string> {
    if (!ctx.tokens?.jwtToken) throw new BrokerError('AUTH', 'No active session');
    if (ctx.tokens.expiresAt.getTime() <= Date.now()) throw new BrokerError('AUTH', 'Session expired');
    return { 'access-token': ctx.tokens.jwtToken, 'client-id': ctx.clientCode };
  }

  private async call<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, ctx: BrokerContext, body: unknown, mutating: boolean): Promise<T> {
    const res = await this.send({ method, url: path, headers: this.auth(ctx), data: body }, mutating);
    const d = res.data as { errorType?: string; errorCode?: string; errorMessage?: string } | null;
    const ec = d && typeof d === 'object' && !Array.isArray(d) ? (d.errorCode ?? '') : '';
    if (res.status < 300 && !ec) return res.data as T;
    const msg = (d && typeof d === 'object' && !Array.isArray(d) ? d.errorMessage : '') ?? '';
    if (ec === 'DH-904') throw new BrokerError('RATE_LIMITED', msg || 'Dhan rate limit', { code: ec, retryAfterMs: 1000 });
    if (looksLikeIpError(msg)) throw new BrokerError('IP_NOT_ALLOWED', msg, { code: ec });
    if (ec === 'DH-901' || res.status === 401) throw new BrokerError('AUTH', msg || 'Dhan session invalid', { code: ec || 'DH-901' });
    if (ec === 'DH-902' || ec === 'DH-905' || ec === 'DH-906' || ec === 'DH-907') throw new BrokerError('REJECTED', msg || 'Rejected by Dhan', { code: ec });
    const common = commonHttpError(res, mutating);
    if (common) throw common;
    if (res.status >= 400 && res.status < 500 && !ec) throw new BrokerError('REJECTED', msg || `Dhan HTTP ${res.status}`);
    throw new BrokerError(mutating ? 'UNKNOWN' : 'SERVER_ERROR', msg || `Unexpected Dhan response (HTTP ${res.status})`, { code: ec });
  }

  /** Dhan's /profile has no holder name; the name arrives with the PIN+TOTP token (profileHint). */
  async getProfile(ctx: BrokerContext) {
    const d = await this.call<{ dhanClientId?: string }>('GET', '/profile', ctx, undefined, false);
    return { clientCode: str(d?.dhanClientId), name: undefined };
  }

  async placeOrder(ctx: BrokerContext, req: PlaceOrderRequest): Promise<PlaceOrderResult> {
    this.auth(ctx);
    assertTag('DHAN', req.orderTag, 30);
    const inst = await resolveChildInstrument('DHAN', this.dir, req, (_ex, token) => token);
    await this.throttle(ctx.clientCode);
    const body = {
      dhanClientId: ctx.clientCode,
      correlationId: req.orderTag,
      transactionType: req.side,
      exchangeSegment: SEG_OUT[inst.exchange],
      productType: productOut('DHAN', req.productType, inst.exchange),
      orderType: orderTypeOut('DHAN', req.orderType),
      validity: 'DAY',
      securityId: inst.brokerSymbol,
      quantity: req.quantity,
      disclosedQuantity: 0,
      price: req.orderType === 'LIMIT' || req.orderType === 'STOPLOSS_LIMIT' ? req.price ?? 0 : 0,
      triggerPrice: isStopLoss(req.orderType) ? req.triggerPrice ?? 0 : 0,
      afterMarketOrder: req.variety === 'AMO',
      ...(req.variety === 'AMO' ? { amoTime: 'OPEN' } : {}),
    };
    const d = await this.call<{ orderId?: string; orderStatus?: string }>('POST', '/orders', ctx, body, true);
    if (!d?.orderId) throw new BrokerError('UNKNOWN', 'Dhan place order returned no orderId');
    if (str(d.orderStatus).toUpperCase() === 'REJECTED') throw new BrokerError('REJECTED', 'Dhan rejected the order', { code: 'REJECTED' });
    return { brokerOrderId: String(d.orderId) };
  }

  async modifyOrder(ctx: BrokerContext, req: ModifyOrderRequest) {
    this.auth(ctx);
    await this.throttle(ctx.clientCode);
    const body = {
      dhanClientId: ctx.clientCode,
      orderId: req.brokerOrderId,
      orderType: orderTypeOut('DHAN', req.orderType),
      quantity: req.quantity,
      price: req.orderType === 'LIMIT' || req.orderType === 'STOPLOSS_LIMIT' ? req.price ?? 0 : 0,
      triggerPrice: isStopLoss(req.orderType) ? req.triggerPrice ?? 0 : 0,
      disclosedQuantity: 0,
      validity: 'DAY',
    };
    await this.call('PUT', `/orders/${encodeURIComponent(req.brokerOrderId)}`, ctx, body, true);
    return { brokerOrderId: req.brokerOrderId };
  }

  async cancelOrder(ctx: BrokerContext, req: CancelOrderRequest) {
    this.auth(ctx);
    await this.throttle(ctx.clientCode);
    await this.call('DELETE', `/orders/${encodeURIComponent(req.brokerOrderId)}`, ctx, undefined, true);
    return { brokerOrderId: req.brokerOrderId };
  }

  async getOrderBook(ctx: BrokerContext): Promise<NormalizedOrder[]> {
    const rows = (await this.call<Array<Record<string, unknown>> | null>('GET', '/orders', ctx, undefined, false)) ?? [];
    const out: NormalizedOrder[] = [];
    for (const r of Array.isArray(rows) ? rows : []) {
      const o = normalizeDhanOrder(r, ctx.clientCode);
      o.lotSize = this.dir ? await this.dir.lotSize('DHAN', o.exchange, o.symbolToken) : o.exchange === 'NSE' || o.exchange === 'BSE' ? 1 : null;
      out.push(o);
    }
    return out;
  }

  async getPositions(ctx: BrokerContext): Promise<NormalizedPosition[]> {
    const rows = (await this.call<Array<Record<string, unknown>> | null>('GET', '/positions', ctx, undefined, false)) ?? [];
    return (Array.isArray(rows) ? rows : []).map((p) => {
      const exchange = SEG_IN[str(p.exchangeSegment)] ?? str(p.exchangeSegment);
      return {
        symbol: str(p.tradingSymbol),
        symbolToken: p.securityId != null ? str(p.securityId) : null,
        exchange,
        productType: productIn('DHAN', str(p.productType), exchange),
        netQuantity: num(p.netQty),
        averagePrice: num(p.costPrice ?? p.buyAvg) || null,
        ltp: null,
        realizedPnl: p.realizedProfit != null ? num(p.realizedProfit) : null,
        unrealizedPnl: p.unrealizedProfit != null ? num(p.unrealizedProfit) : null,
      };
    });
  }
}
