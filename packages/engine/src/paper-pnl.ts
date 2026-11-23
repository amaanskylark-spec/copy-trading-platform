/**
 * PositionValuationService / AccountPerformanceService / GroupPerformanceService — pure, decimal-safe
 * paper P&L math. Used by the market-data worker (live valuation) and by tests.
 *
 *  - Positions are rebuilt from FILLS (orders.filled_quantity × orders.average_fill_price), never
 *    from requested quantities. Partial fills count for exactly what filled.
 *  - Average-cost method: adding to a position re-weights the average; reducing realizes
 *    (exit − avg) × qty for longs and (avg − exit) × qty for shorts at the unchanged average; a fill
 *    that crosses zero closes the old side and opens the remainder at the fill price (reversal).
 *  - Long unrealized = (LTP − avg) × qty × multiplier;  short = (avg − LTP) × |qty| × multiplier.
 *  - Realized P&L is attributed to the IST calendar date of the closing fill; charges likewise.
 *  - All arithmetic uses Prisma.Decimal (decimal.js) — no binary floating point on money.
 */
import { Prisma } from '@ct/database';
import { combineStatus, istParts, type PnlAccountTuple, type PnlGroupTuple, type PositionValuationDto, type ValuationStatus } from '@ct/shared';

const D = Prisma.Decimal;
type Dec = Prisma.Decimal;
export const ZERO = new D(0);

export interface PaperFill {
  orderId: string;
  accountId: string;
  exchange: string;
  token: string | null;
  symbol: string;
  productType: string | null;
  side: 'BUY' | 'SELL';
  /** Filled quantity (units). Must be > 0. */
  quantity: number;
  /** Average fill price for that quantity. */
  price: Dec | string | number;
  at: Date;
  /** Contract multiplier (1 for cash equities; brokers already quote F&O quantity in units). */
  multiplier?: number;
}

export interface ChargePolicy {
  /** Basis points of traded value. */
  bps: number;
  /** Flat amount per filled order. */
  perOrder: number;
}

export interface PositionState {
  key: string;
  accountId: string;
  exchange: string;
  token: string | null;
  symbol: string;
  productType: string | null;
  multiplier: number;
  /** Signed net quantity (negative = short). */
  qty: number;
  /** Average open price (0 when flat). */
  avg: Dec;
  realizedTotal: Dec;
  chargesTotal: Dec;
  realizedByDay: Map<string, Dec>;
  chargesByDay: Map<string, Dec>;
  lastFillAt: Date | null;
  fills: number;
}

export const positionKey = (f: Pick<PaperFill, 'accountId' | 'exchange' | 'token' | 'symbol' | 'productType'>) =>
  `${f.accountId}|${f.exchange}|${f.token ?? f.symbol.toUpperCase()}|${f.productType ?? ''}`;

function addDay(m: Map<string, Dec>, day: string, v: Dec) {
  m.set(day, (m.get(day) ?? ZERO).plus(v));
}

export function newPosition(f: PaperFill): PositionState {
  return {
    key: positionKey(f),
    accountId: f.accountId,
    exchange: f.exchange,
    token: f.token,
    symbol: f.symbol,
    productType: f.productType,
    multiplier: f.multiplier ?? 1,
    qty: 0,
    avg: ZERO,
    realizedTotal: ZERO,
    chargesTotal: ZERO,
    realizedByDay: new Map(),
    chargesByDay: new Map(),
    lastFillAt: null,
    fills: 0,
  };
}

/** Apply one fill to a position (mutates). Returns the realized P&L produced by this fill. */
export function applyFill(p: PositionState, f: PaperFill, charges: ChargePolicy = { bps: 0, perOrder: 0 }): Dec {
  if (!(f.quantity > 0) || !Number.isInteger(f.quantity)) throw new Error(`invalid fill quantity ${f.quantity}`);
  const price = new D(f.price);
  if (price.lte(0)) throw new Error(`invalid fill price ${String(f.price)}`);
  const day = istParts(f.at).date;
  const signed = f.side === 'BUY' ? f.quantity : -f.quantity;
  const mult = new D(p.multiplier);
  let realized = ZERO;

  if (p.qty === 0 || Math.sign(p.qty) === Math.sign(signed)) {
    // Open / add: weighted average cost.
    const newQty = p.qty + signed;
    p.avg = p.avg.times(Math.abs(p.qty)).plus(price.times(f.quantity)).div(Math.abs(newQty));
    p.qty = newQty;
  } else {
    const closing = Math.min(Math.abs(signed), Math.abs(p.qty));
    const dir = p.qty > 0 ? 1 : -1; // long closes with a sell: (exit − avg); short: (avg − exit)
    realized = price.minus(p.avg).times(closing).times(dir).times(mult);
    const remaining = Math.abs(signed) - closing;
    p.qty += dir === 1 ? -closing : closing;
    if (p.qty === 0) p.avg = ZERO;
    if (remaining > 0) {
      // Reversal: the rest opens a new position on the other side at the fill price.
      p.qty = signed > 0 ? remaining : -remaining;
      p.avg = price;
    }
  }
  if (!realized.isZero()) {
    p.realizedTotal = p.realizedTotal.plus(realized);
    addDay(p.realizedByDay, day, realized);
  }
  const fee = price.times(f.quantity).times(mult).times(charges.bps).div(10_000).plus(charges.perOrder);
  if (!fee.isZero()) {
    p.chargesTotal = p.chargesTotal.plus(fee);
    addDay(p.chargesByDay, day, fee);
  }
  p.fills++;
  p.lastFillAt = f.at;
  return realized;
}

/** Rebuild every position from fills (sorted by time, then order id for determinism). */
export function buildPositions(fills: PaperFill[], charges?: ChargePolicy): Map<string, PositionState> {
  const sorted = [...fills].sort((a, b) => a.at.getTime() - b.at.getTime() || a.orderId.localeCompare(b.orderId));
  const out = new Map<string, PositionState>();
  for (const f of sorted) {
    const k = positionKey(f);
    let p = out.get(k);
    if (!p) out.set(k, (p = newPosition(f)));
    applyFill(p, f, charges);
  }
  return out;
}

export function unrealizedOf(p: Pick<PositionState, 'qty' | 'avg' | 'multiplier'>, ltp: number | string | Dec | null | undefined): Dec | null {
  if (p.qty === 0) return ZERO;
  if (ltp == null) return null;
  const px = new D(ltp);
  if (!px.isFinite() || px.lte(0)) return null;
  // (LTP − avg) × signed qty covers both sides: short → (avg − LTP) × |qty|.
  return px.minus(p.avg).times(p.qty).times(p.multiplier);
}

export interface QuoteView {
  ltp: number;
  at: Date;
  freshness: 'LIVE' | 'DELAYED' | 'CACHED' | 'STALE';
}

export interface AccountValuation {
  accountId: string;
  userId: string;
  realizedToday: Dec;
  realizedTotal: Dec;
  chargesToday: Dec;
  chargesTotal: Dec;
  unrealized: Dec;
  openPositions: number;
  stale: number;
  unpriced: number;
  quoteAsOf: Date | null;
  status: ValuationStatus;
  computedAt: Date;
  positions: PositionValuationDto[];
}

/** Value one account's positions against the quote cache. Never fetches anything. */
export function valueAccount(
  accountId: string,
  userId: string,
  positions: Iterable<PositionState>,
  quoteFor: (p: PositionState) => QuoteView | undefined,
  now = new Date(),
): AccountValuation {
  const today = istParts(now).date;
  let realizedToday = ZERO;
  let realizedTotal = ZERO;
  let chargesToday = ZERO;
  let chargesTotal = ZERO;
  let unrealized = ZERO;
  let open = 0;
  let stale = 0;
  let unpriced = 0;
  let closeValued = 0;
  let quoteAsOf: Date | null = null;
  const rows: PositionValuationDto[] = [];
  for (const p of positions) {
    realizedToday = realizedToday.plus(p.realizedByDay.get(today) ?? ZERO);
    realizedTotal = realizedTotal.plus(p.realizedTotal);
    chargesToday = chargesToday.plus(p.chargesByDay.get(today) ?? ZERO);
    chargesTotal = chargesTotal.plus(p.chargesTotal);
    // Flat positions untouched today stay in the totals but not in the position list.
    if (p.qty === 0 && (!p.lastFillAt || istParts(p.lastFillAt).date !== today)) continue;
    const q = p.qty !== 0 ? quoteFor(p) : undefined;
    const u = p.qty !== 0 ? unrealizedOf(p, q?.ltp) : ZERO;
    if (p.qty !== 0) {
      open++;
      if (!q || u == null) unpriced++;
      else {
        unrealized = unrealized.plus(u);
        if (q.freshness === 'STALE') stale++;
        if (q.freshness === 'CACHED') closeValued++;
        if (!quoteAsOf || q.at < quoteAsOf) quoteAsOf = q.at;
      }
    }
    rows.push({
      key: p.key,
      symbol: p.symbol,
      exchange: p.exchange,
      token: p.token,
      productType: p.productType,
      quantity: p.qty,
      multiplier: p.multiplier,
      avgPrice: p.avg.toFixed(4),
      ltp: q?.ltp ?? null,
      ltpAt: q?.at.toISOString() ?? null,
      quoteFreshness: p.qty === 0 ? (q?.freshness ?? 'CACHED') : q ? q.freshness : 'UNPRICED',
      unrealized: u == null ? null : u.toFixed(2),
      realizedToday: (p.realizedByDay.get(today) ?? ZERO).toFixed(2),
      realizedTotal: p.realizedTotal.toFixed(2),
    });
  }
  const status: ValuationStatus = open === 0 ? 'FLAT' : unpriced > 0 ? 'PARTIAL' : stale > 0 ? 'STALE' : closeValued > 0 ? 'CLOSE' : 'LIVE';
  return { accountId, userId, realizedToday, realizedTotal, chargesToday, chargesTotal, unrealized, openPositions: open, stale, unpriced, quoteAsOf, status, computedAt: now, positions: rows };
}

export interface Totals {
  realized: Dec;
  charges: Dec;
  unrealized: Dec;
  net: Dec;
  openPositions: number;
  accounts: number;
  status: ValuationStatus;
}

/** Sum DISTINCT accounts (an account in two groups is counted once). */
export function sumAccounts(list: Array<Pick<AccountValuation, 'accountId' | 'realizedToday' | 'chargesToday' | 'unrealized' | 'openPositions' | 'status'>>): Totals {
  const seen = new Set<string>();
  let realized = ZERO;
  let charges = ZERO;
  let unrealized = ZERO;
  let open = 0;
  const st: ValuationStatus[] = [];
  for (const a of list) {
    if (seen.has(a.accountId)) continue;
    seen.add(a.accountId);
    realized = realized.plus(a.realizedToday);
    charges = charges.plus(a.chargesToday);
    unrealized = unrealized.plus(a.unrealized);
    open += a.openPositions;
    st.push(a.status);
  }
  return { realized, charges, unrealized, net: realized.minus(charges).plus(unrealized), openPositions: open, accounts: seen.size, status: combineStatus(st) };
}

export function accountTuple(a: AccountValuation): PnlAccountTuple {
  return [a.accountId, a.realizedToday.toFixed(2), a.unrealized.toFixed(2), a.chargesToday.toFixed(2), a.openPositions, a.stale, a.unpriced, a.quoteAsOf?.getTime() ?? null, a.status, a.realizedTotal.toFixed(2)];
}

export function groupTuples(groups: Array<{ id: string; memberIds: string[] }>, byAccount: Map<string, AccountValuation>): PnlGroupTuple[] {
  return groups.map((g) => {
    const members = [...new Set(g.memberIds)].map((id) => byAccount.get(id)).filter((a): a is AccountValuation => !!a);
    const t = sumAccounts(members);
    return [g.id, t.realized.toFixed(2), t.unrealized.toFixed(2), t.charges.toFixed(2), t.openPositions, new Set(g.memberIds).size, t.status];
  });
}

export interface LoadedFill extends PaperFill {
  userId: string;
}

/**
 * Paper fills from the orders table (is_paper = true). Live-broker orders are NEVER included —
 * paper and live P&L stay separate. Orders with no fill (or no fill price) contribute nothing.
 */
export async function loadPaperFills(
  db: import('@ct/database').Db,
  opts: { userId?: string; accountIds?: string[]; resolveToken?: (exchange: string, symbol: string) => string | null } = {},
): Promise<LoadedFill[]> {
  const rows = await db.order.findMany({
    where: {
      isPaper: true,
      filledQuantity: { gt: 0 },
      averageFillPrice: { not: null },
      account: { deletedAt: null, ...(opts.userId ? { userId: opts.userId } : {}) },
      ...(opts.accountIds ? { accountId: { in: opts.accountIds } } : {}),
    },
    select: { id: true, accountId: true, exchange: true, symbolToken: true, symbol: true, productType: true, side: true, filledQuantity: true, averageFillPrice: true, createdAt: true, account: { select: { userId: true } } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  return rows.map((r) => ({
    orderId: r.id,
    accountId: r.accountId,
    userId: r.account.userId,
    exchange: r.exchange,
    token: r.symbolToken ?? opts.resolveToken?.(r.exchange, r.symbol) ?? null,
    symbol: r.symbol,
    productType: r.productType,
    side: r.side as 'BUY' | 'SELL',
    quantity: r.filledQuantity,
    price: r.averageFillPrice!,
    at: r.createdAt,
  }));
}
