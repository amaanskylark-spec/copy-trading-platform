import { randomUUID } from 'node:crypto';
import type {
  CancelOrderRequest,
  ModifyOrderRequest,
  NormalizedOrder,
  PlaceOrderRequest,
} from '@ct/shared';
import { BrokerError } from './errors.js';
import type {
  BrokerAdapter,
  BrokerContext,
  BrokerCredentials,
  BrokerSessionTokens,
  NormalizedPosition,
  PlaceOrderResult,
} from './types.js';

/**
 * Paper (simulated) broker. Used for development, paper copy sessions and all automated tests.
 * It never talks to a real broker. Order state is held in a pluggable store so that it can be
 * persisted (Postgres) and survive worker restarts — required for realistic recovery testing.
 */

export interface PaperOrderRecord {
  order: NormalizedOrder;
  createdAtMs: number;
  /** null = never auto-fill (stays open until filled/cancelled explicitly). */
  autoFillAfterMs: number | null;
  /** Fraction of quantity to fill on auto-fill (1 = full). */
  fillRatio: number;
}

export interface PaperStore {
  insert(rec: PaperOrderRecord): Promise<void>;
  update(rec: PaperOrderRecord): Promise<void>;
  get(brokerOrderId: string): Promise<PaperOrderRecord | null>;
  listByClient(clientCode: string): Promise<PaperOrderRecord[]>;
}

export class InMemoryPaperStore implements PaperStore {
  private orders = new Map<string, PaperOrderRecord>();
  async insert(rec: PaperOrderRecord) {
    this.orders.set(rec.order.brokerOrderId, structuredClone(rec));
  }
  async update(rec: PaperOrderRecord) {
    this.orders.set(rec.order.brokerOrderId, structuredClone(rec));
  }
  async get(id: string) {
    const r = this.orders.get(id);
    return r ? structuredClone(r) : null;
  }
  async listByClient(clientCode: string) {
    return [...this.orders.values()].filter((r) => r.order.clientCode === clientCode).map((r) => structuredClone(r));
  }
  clear() {
    this.orders.clear();
  }
}

/** Fault injection, keyed by client code. Used by failure-recovery tests. */
export interface PaperFaults {
  /** Reject the next N place requests with this reason. */
  rejectNext?: { count: number; reason: string };
  /** Accept the order at the broker but throw a TIMEOUT to the caller (classic UNKNOWN case). */
  timeoutAfterAcceptNext?: number;
  /** Throw TIMEOUT without creating the order (caller still cannot know). */
  timeoutBeforeAcceptNext?: number;
  /** Throw RATE_LIMITED for the next N requests. */
  rateLimitNext?: number;
  /** Session expired: every call throws AUTH. */
  authExpired?: boolean;
  /** Order book reads fail (simulates broker outage). */
  orderBookUnavailable?: boolean;
  /** Fill only this fraction on auto-fill (partial fill). */
  partialFillRatio?: number;
  /** Override auto-fill delay for this client. */
  autoFillAfterMs?: number | null;
}

export class PaperBrokerAdapter implements BrokerAdapter {
  readonly broker = 'PAPER' as const;
  readonly supportsLive = false;
  readonly authType = 'NONE' as const;
  readonly faults = new Map<string, PaperFaults>();
  private seq = 0;

  constructor(private readonly store: PaperStore = new InMemoryPaperStore(), private readonly defaultAutoFillMs: number | null = 1500) {}

  setFaults(clientCode: string, f: PaperFaults) {
    this.faults.set(clientCode, { ...this.faults.get(clientCode), ...f });
  }
  clearFaults() {
    this.faults.clear();
  }

  private f(clientCode: string): PaperFaults {
    return this.faults.get(clientCode) ?? {};
  }

  private checkAuth(clientCode: string) {
    if (this.f(clientCode).authExpired) throw new BrokerError('AUTH', 'Paper session expired', { code: 'AG8002' });
  }

  private consume(clientCode: string, key: 'timeoutAfterAcceptNext' | 'timeoutBeforeAcceptNext' | 'rateLimitNext'): boolean {
    const f = this.f(clientCode);
    const n = f[key] ?? 0;
    if (n > 0) {
      f[key] = n - 1;
      this.faults.set(clientCode, f);
      return true;
    }
    return false;
  }

  async login(credentials: BrokerCredentials): Promise<BrokerSessionTokens> {
    this.checkAuth(credentials.clientCode);
    return { jwtToken: `paper-${randomUUID()}`, expiresAt: new Date(Date.now() + 24 * 3600_000) };
  }

  async getProfile(ctx: BrokerContext) {
    this.checkAuth(ctx.clientCode);
    return { clientCode: ctx.clientCode, name: `Paper ${ctx.clientCode}` };
  }

  private newOrderId(): string {
    this.seq = (this.seq + 1) % 100000;
    return `P${Date.now().toString(36).toUpperCase()}${this.seq.toString().padStart(5, '0')}${Math.floor(Math.random() * 1000)}`;
  }

  /** Place with explicit simulation options (used by the master-order simulator). */
  async placeSimulated(clientCode: string, req: PlaceOrderRequest & { lotSize?: number }, opts: { autoFillAfterMs?: number | null } = {}): Promise<PlaceOrderResult> {
    const id = this.newOrderId();
    const isMarket = req.orderType === 'MARKET' || req.orderType === 'STOPLOSS_MARKET';
    const order: NormalizedOrder = {
      brokerOrderId: id,
      clientCode,
      symbol: req.symbol,
      symbolToken: req.symbolToken ?? null,
      exchange: req.exchange,
      side: req.side,
      orderType: req.orderType,
      productType: req.productType ?? null,
      variety: req.variety ?? 'NORMAL',
      duration: req.duration ?? 'DAY',
      price: req.price ?? null,
      triggerPrice: req.triggerPrice ?? null,
      quantity: req.quantity,
      filledQuantity: 0,
      averagePrice: null,
      lotSize: req.lotSize ?? 1,
      status: req.orderType.startsWith('STOPLOSS') ? 'TRIGGER_PENDING' : 'OPEN',
      rawStatus: 'open',
      orderTag: req.orderTag || null,
      updatedAt: new Date().toISOString(),
    };
    const f = this.f(clientCode);
    const autoFill = opts.autoFillAfterMs !== undefined ? opts.autoFillAfterMs : f.autoFillAfterMs !== undefined ? f.autoFillAfterMs : isMarket ? 0 : this.defaultAutoFillMs;
    await this.store.insert({ order, createdAtMs: Date.now(), autoFillAfterMs: autoFill, fillRatio: f.partialFillRatio ?? 1 });
    return { brokerOrderId: id, uniqueOrderId: id };
  }

  async placeOrder(ctx: BrokerContext, req: PlaceOrderRequest): Promise<PlaceOrderResult> {
    const cc = ctx.clientCode;
    this.checkAuth(cc);
    if (this.consume(cc, 'rateLimitNext')) throw new BrokerError('RATE_LIMITED', 'Paper rate limit', { retryAfterMs: 1000 });
    if (this.consume(cc, 'timeoutBeforeAcceptNext')) throw new BrokerError('TIMEOUT', 'Paper timeout (not accepted)');
    const f = this.f(cc);
    if (f.rejectNext && f.rejectNext.count > 0) {
      f.rejectNext.count -= 1;
      throw new BrokerError('REJECTED', f.rejectNext.reason, { code: 'PAPER_REJECT' });
    }
    if (!Number.isInteger(req.quantity) || req.quantity <= 0) throw new BrokerError('REJECTED', 'Invalid quantity');
    if (req.orderType === 'LIMIT' && !(req.price && req.price > 0)) throw new BrokerError('REJECTED', 'Limit price required');
    const res = await this.placeSimulated(cc, req);
    if (this.consume(cc, 'timeoutAfterAcceptNext')) throw new BrokerError('TIMEOUT', 'Paper timeout (order WAS accepted)');
    return res;
  }

  async modifyOrder(ctx: BrokerContext, req: ModifyOrderRequest) {
    this.checkAuth(ctx.clientCode);
    if (this.consume(ctx.clientCode, 'rateLimitNext')) throw new BrokerError('RATE_LIMITED', 'Paper rate limit');
    const rec = await this.store.get(req.brokerOrderId);
    if (!rec || rec.order.clientCode !== ctx.clientCode) throw new BrokerError('NOT_FOUND', 'Order not found', { code: 'AB1013' });
    if (!['OPEN', 'TRIGGER_PENDING', 'PARTIALLY_FILLED', 'PENDING'].includes(rec.order.status)) {
      throw new BrokerError('REJECTED', `Cannot modify order in status ${rec.order.status}`);
    }
    if (req.quantity < rec.order.filledQuantity) throw new BrokerError('REJECTED', 'Quantity below filled quantity');
    rec.order = {
      ...rec.order,
      orderType: req.orderType,
      price: req.price ?? rec.order.price,
      triggerPrice: req.triggerPrice ?? rec.order.triggerPrice,
      quantity: req.quantity,
      rawStatus: 'modified',
      updatedAt: new Date().toISOString(),
    };
    await this.store.update(rec);
    return { brokerOrderId: req.brokerOrderId };
  }

  async cancelOrder(ctx: BrokerContext, req: CancelOrderRequest) {
    this.checkAuth(ctx.clientCode);
    const rec = await this.store.get(req.brokerOrderId);
    if (!rec || rec.order.clientCode !== ctx.clientCode) throw new BrokerError('NOT_FOUND', 'Order not found', { code: 'AB1013' });
    if (!['OPEN', 'TRIGGER_PENDING', 'PARTIALLY_FILLED', 'PENDING'].includes(rec.order.status)) {
      throw new BrokerError('REJECTED', `Cannot cancel order in status ${rec.order.status}`);
    }
    rec.order = { ...rec.order, status: 'CANCELLED', rawStatus: 'cancelled', updatedAt: new Date().toISOString() };
    await this.store.update(rec);
    return { brokerOrderId: req.brokerOrderId };
  }

  /** Explicitly fill (fully or partially) an order — simulator control for master orders. */
  async fill(clientCode: string, brokerOrderId: string, quantity?: number, price?: number) {
    const rec = await this.store.get(brokerOrderId);
    if (!rec || rec.order.clientCode !== clientCode) throw new BrokerError('NOT_FOUND', 'Order not found');
    if (!['OPEN', 'TRIGGER_PENDING', 'PARTIALLY_FILLED', 'PENDING'].includes(rec.order.status)) throw new BrokerError('REJECTED', 'Order not open');
    const q = Math.min(rec.order.quantity, quantity ?? rec.order.quantity);
    const filled = q;
    rec.order = {
      ...rec.order,
      filledQuantity: filled,
      averagePrice: price ?? rec.order.price ?? 100,
      status: filled >= rec.order.quantity ? 'FILLED' : 'PARTIALLY_FILLED',
      rawStatus: filled >= rec.order.quantity ? 'complete' : 'open',
      updatedAt: new Date().toISOString(),
    };
    await this.store.update(rec);
  }

  private async applyAutoFill(rec: PaperOrderRecord): Promise<PaperOrderRecord> {
    const o = rec.order;
    if (rec.autoFillAfterMs == null) return rec;
    if (!['OPEN', 'TRIGGER_PENDING', 'PENDING'].includes(o.status)) return rec;
    if (Date.now() - rec.createdAtMs < rec.autoFillAfterMs) return rec;
    const fillQty = Math.max(0, Math.floor(o.quantity * rec.fillRatio));
    if (fillQty <= 0) return rec;
    rec.order = {
      ...o,
      filledQuantity: fillQty,
      averagePrice: o.price ?? 100,
      status: fillQty >= o.quantity ? 'FILLED' : 'PARTIALLY_FILLED',
      rawStatus: fillQty >= o.quantity ? 'complete' : 'open',
      updatedAt: new Date().toISOString(),
    };
    await this.store.update(rec);
    return rec;
  }

  async getOrderBook(ctx: BrokerContext): Promise<NormalizedOrder[]> {
    this.checkAuth(ctx.clientCode);
    if (this.f(ctx.clientCode).orderBookUnavailable) throw new BrokerError('SERVER_ERROR', 'Paper order book unavailable');
    const recs = await this.store.listByClient(ctx.clientCode);
    const out: NormalizedOrder[] = [];
    for (const r of recs) out.push((await this.applyAutoFill(r)).order);
    return out;
  }

  async getPositions(ctx: BrokerContext): Promise<NormalizedPosition[]> {
    const book = await this.getOrderBook(ctx);
    const map = new Map<string, NormalizedPosition>();
    for (const o of book) {
      if (o.filledQuantity <= 0) continue;
      const key = `${o.exchange}:${o.symbol}:${o.productType ?? ''}`;
      const p = map.get(key) ?? { symbol: o.symbol, symbolToken: o.symbolToken, exchange: o.exchange, productType: o.productType, netQuantity: 0, averagePrice: null };
      p.netQuantity += o.side === 'BUY' ? o.filledQuantity : -o.filledQuantity;
      p.averagePrice = o.averagePrice ?? p.averagePrice;
      map.set(key, p);
    }
    return [...map.values()];
  }
}
