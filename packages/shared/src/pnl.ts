/**
 * Paper P&L — shared DTOs, realtime wire format and date-range helpers.
 *
 * Valuation happens ONLY on the server (market-data worker). Amounts travel as decimal strings
 * (2 dp for display, 4 dp for prices) so no client ever re-derives P&L with floating point.
 */
import { istParts } from './market.js';

/** Worker → API: P&L deltas (pg NOTIFY). */
export const PNL_REALTIME_CHANNEL = 'ct_pnl';
/** API → market worker: "frontend demand changed, re-sync subscriptions now" (pg NOTIFY, no payload needed). */
export const MARKET_DEMAND_CHANNEL = 'ct_market_demand';

export type PnlRange = 'today' | '7d' | '30d' | 'custom';
export const PNL_RANGES: PnlRange[] = ['today', '7d', '30d', 'custom'];

/**
 * How trustworthy the unrealized figure is right now.
 *  LIVE          every open position priced by a live quote
 *  CLOSE         market closed — valued at the last traded / closing price (correct, not live)
 *  STALE         at least one quote stopped updating during market hours (last valuation kept)
 *  PARTIAL       at least one open position has never been priced (unrealized excludes it)
 *  FLAT          no open positions
 */
export type ValuationStatus = 'LIVE' | 'CLOSE' | 'STALE' | 'PARTIAL' | 'FLAT';

export interface PositionValuationDto {
  key: string;
  symbol: string;
  exchange: string;
  token: string | null;
  productType: string | null;
  /** Signed net quantity from FILLS (negative = short). */
  quantity: number;
  multiplier: number;
  avgPrice: string;
  ltp: number | null;
  ltpAt: string | null;
  quoteFreshness: 'LIVE' | 'DELAYED' | 'CACHED' | 'STALE' | 'UNPRICED';
  unrealized: string | null;
  realizedToday: string;
  realizedTotal: string;
}

export interface AccountPnlDto {
  accountId: string;
  displayName: string;
  broker: string;
  /** Realized P&L (gross) attributed to closing fills inside the requested range. */
  realized: string;
  /** Estimated charges inside the range (PAPER_CHARGES_*; 0 unless configured). */
  charges: string;
  /** Mark-to-market of positions open NOW (independent of the date range). */
  unrealized: string;
  /** realized − charges + unrealized */
  net: string;
  openPositions: number;
  staleQuotes: number;
  unpriced: number;
  status: ValuationStatus;
  /** Oldest quote used in the unrealized figure. */
  quoteAsOf: string | null;
  computedAt: string | null;
  groupIds: string[];
  /** Part of `realized` / `charges` that belongs to today (IST); '0.00' when today is outside the range. Lets clients apply live updates in place. */
  realizedToday: string;
  chargesToday: string;
}

export interface GroupPnlDto {
  groupId: string;
  name: string;
  memberCount: number;
  realized: string;
  charges: string;
  unrealized: string;
  net: string;
  openPositions: number;
  status: ValuationStatus;
  realizedToday: string;
  chargesToday: string;
}

export interface PnlTotalsDto {
  realized: string;
  charges: string;
  unrealized: string;
  net: string;
  openPositions: number;
  accounts: number;
  status: ValuationStatus;
  quoteAsOf: string | null;
  computedAt: string | null;
}

export interface PnlSummaryDto {
  mode: 'PAPER';
  range: { key: PnlRange; from: string; to: string; todayIncluded: boolean };
  scope: { kind: 'all' | 'account' | 'group'; id: string | null };
  totals: PnlTotalsDto;
  /** True when the market-data worker (the valuation engine) is not running — figures are the last checkpoint. */
  engineOffline: boolean;
  engineHeartbeatAt: string | null;
  notes: string[];
}

export interface PnlHistoryPoint {
  date: string;
  realized: string;
  charges: string;
  /** End-of-day (or latest) unrealized from checkpoints; null when no checkpoint exists for that day. */
  unrealized: string | null;
}

/**
 * Wire tuple per account (NOTIFY + Socket.IO):
 * [accountId, realizedToday, unrealized, chargesToday, openPositions, stale, unpriced, quoteAsOfMs|null, status, realizedTotal]
 */
export type PnlAccountTuple = [string, string, string, string, number, number, number, number | null, ValuationStatus, string];
/** [groupId, realizedToday, unrealized, chargesToday, openPositions, members, status] — distinct members only. */
export type PnlGroupTuple = [string, string, string, string, number, number, ValuationStatus];

export interface PnlUserMessage {
  v: 1;
  /** Engine epoch (worker start ms) + monotonic sequence: clients drop anything older. */
  e: number;
  s: number;
  u: string;
  at: number;
  /** Totals for the user (distinct accounts — never double counted across overlapping groups). */
  t: [string, string, string, number, number, ValuationStatus];
  a: PnlAccountTuple[];
  g: PnlGroupTuple[];
  /** Present when the payload was split across several NOTIFYs. */
  part?: [number, number];
}

/** Positions for one account (sent to pnl:account:<id> rooms). Tuple: [key, symbol, qty, avg, ltp, unrealized, freshness, ltpAtMs] */
export type PnlPositionTuple = [string, string, number, string, number | null, string | null, PositionValuationDto['quoteFreshness'], number | null];
export interface PnlAccountPositionsMessage {
  v: 1;
  k: 'p';
  e: number;
  s: number;
  u: string;
  acc: string;
  at: number;
  p: PnlPositionTuple[];
}

/** Inclusive IST calendar-date range for a P&L filter. */
export function pnlRangeDates(range: PnlRange, opts: { from?: string; to?: string; now?: Date } = {}): { from: string; to: string } {
  const today = istParts(opts.now ?? new Date()).date;
  const minus = (days: number) => {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - days);
    return d.toISOString().slice(0, 10);
  };
  switch (range) {
    case 'today':
      return { from: today, to: today };
    case '7d':
      return { from: minus(6), to: today };
    case '30d':
      return { from: minus(29), to: today };
    case 'custom': {
      const re = /^\d{4}-\d{2}-\d{2}$/;
      if (!opts.from || !re.test(opts.from)) throw new Error('custom range needs from=YYYY-MM-DD');
      const to = opts.to && re.test(opts.to) ? opts.to : today;
      if (to < opts.from) throw new Error('to must not be before from');
      return { from: opts.from, to };
    }
  }
}

/** Worst-of status when combining several accounts. */
export function combineStatus(list: ValuationStatus[]): ValuationStatus {
  const rank: Record<ValuationStatus, number> = { FLAT: 0, LIVE: 1, CLOSE: 2, PARTIAL: 3, STALE: 4 };
  let out: ValuationStatus = 'FLAT';
  for (const s of list) if (rank[s] > rank[out]) out = s;
  return out;
}
