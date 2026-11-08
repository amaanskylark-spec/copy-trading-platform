/**
 * Canonical trading vocabulary used by the copy engine (it is Angel One's vocabulary, which the
 * engine used first) and the per-broker translations.
 *
 *   exchange:    NSE | BSE (cash) · NFO | BFO (equity derivatives)       [MCX/CDS: Angel/Paper only]
 *   symbolToken: the EXCHANGE token of the instrument (identical across brokers)
 *   orderType:   MARKET | LIMIT | STOPLOSS_LIMIT | STOPLOSS_MARKET
 *   productType: INTRADAY | DELIVERY | CARRYFORWARD | MARGIN(=MTF)
 *
 * Anything we cannot translate with certainty is REFUSED before sending (BrokerError REJECTED,
 * which the engine knows was never accepted) instead of guessed.
 */
import type { BrokerName } from '@ct/shared';
import { BrokerError } from './errors.js';

export type CanonExchange = 'NSE' | 'BSE' | 'NFO' | 'BFO';
export const CANON_EXCHANGES: readonly CanonExchange[] = ['NSE', 'BSE', 'NFO', 'BFO'];
export const isDerivativeExchange = (ex: string) => ex === 'NFO' || ex === 'BFO';

export function requireCanonExchange(broker: BrokerName, exchange: string): CanonExchange {
  const ex = exchange.toUpperCase();
  if ((CANON_EXCHANGES as readonly string[]).includes(ex)) return ex as CanonExchange;
  throw new BrokerError('REJECTED', `${broker}: exchange ${exchange} is not supported for copying yet (NSE, BSE, NFO, BFO only)`, { code: 'UNSUPPORTED_EXCHANGE' });
}

type ProductMap = Record<string, string>;

const PRODUCT_OUT: Partial<Record<BrokerName, { cash: ProductMap; deriv: ProductMap }>> = {
  ZERODHA: { cash: { INTRADAY: 'MIS', DELIVERY: 'CNC', MARGIN: 'MTF' }, deriv: { INTRADAY: 'MIS', CARRYFORWARD: 'NRML' } },
  // Upstox uses D for both equity delivery and F&O carry-forward.
  UPSTOX: { cash: { INTRADAY: 'I', DELIVERY: 'D', MARGIN: 'MTF' }, deriv: { INTRADAY: 'I', CARRYFORWARD: 'D' } },
  FYERS: { cash: { INTRADAY: 'INTRADAY', DELIVERY: 'CNC', MARGIN: 'MTF' }, deriv: { INTRADAY: 'INTRADAY', CARRYFORWARD: 'MARGIN' } },
  DHAN: { cash: { INTRADAY: 'INTRADAY', DELIVERY: 'CNC', MARGIN: 'MTF' }, deriv: { INTRADAY: 'INTRADAY', CARRYFORWARD: 'MARGIN' } },
};

/** Canonical → broker product. Cross-segment aliases (DELIVERY on F&O ≡ CARRYFORWARD) are accepted. */
export function productOut(broker: BrokerName, product: string | null | undefined, exchange: CanonExchange): string {
  const p = (product ?? 'INTRADAY').toUpperCase();
  const maps = PRODUCT_OUT[broker];
  if (!maps) throw new BrokerError('UNSUPPORTED', `No product mapping for ${broker}`);
  const deriv = isDerivativeExchange(exchange);
  const alias = deriv && p === 'DELIVERY' ? 'CARRYFORWARD' : !deriv && p === 'CARRYFORWARD' ? 'DELIVERY' : p;
  const out = (deriv ? maps.deriv : maps.cash)[alias];
  if (!out) throw new BrokerError('REJECTED', `${broker}: product ${p} is not supported on ${exchange}`, { code: 'UNSUPPORTED_PRODUCT' });
  return out;
}

/** Broker → canonical product (for master orders). Unknown values pass through unchanged. */
export function productIn(broker: BrokerName, raw: string | null | undefined, exchange: string): string | null {
  if (!raw) return null;
  const r = raw.toUpperCase();
  const deriv = isDerivativeExchange(exchange);
  switch (broker) {
    case 'ZERODHA':
      return { MIS: 'INTRADAY', CNC: 'DELIVERY', NRML: 'CARRYFORWARD', MTF: 'MARGIN' }[r] ?? r;
    case 'UPSTOX':
      return { I: 'INTRADAY', D: deriv ? 'CARRYFORWARD' : 'DELIVERY', MTF: 'MARGIN' }[r] ?? r;
    case 'FYERS':
    case 'DHAN':
      return { INTRADAY: 'INTRADAY', CNC: 'DELIVERY', MARGIN: 'CARRYFORWARD', MTF: 'MARGIN' }[r] ?? r;
    default:
      return r;
  }
}

const KITE_TYPES: Record<string, string> = { MARKET: 'MARKET', LIMIT: 'LIMIT', STOPLOSS_LIMIT: 'SL', STOPLOSS_MARKET: 'SL-M' };
const DHAN_TYPES: Record<string, string> = { MARKET: 'MARKET', LIMIT: 'LIMIT', STOPLOSS_LIMIT: 'STOP_LOSS', STOPLOSS_MARKET: 'STOP_LOSS_MARKET' };
/** Fyers: 1 limit, 2 market, 3 stop (SL-M), 4 stop-limit (SL-L). */
const FYERS_TYPES: Record<string, number> = { LIMIT: 1, MARKET: 2, STOPLOSS_MARKET: 3, STOPLOSS_LIMIT: 4 };

export function orderTypeOut(broker: BrokerName, t: string): string | number {
  const key = t.toUpperCase();
  const v = broker === 'FYERS' ? FYERS_TYPES[key] : broker === 'DHAN' ? DHAN_TYPES[key] : KITE_TYPES[key];
  if (v === undefined) throw new BrokerError('REJECTED', `${broker}: order type ${t} is not supported`, { code: 'UNSUPPORTED_ORDER_TYPE' });
  return v;
}

export function orderTypeIn(broker: BrokerName, raw: unknown): string {
  if (broker === 'FYERS') return ({ 1: 'LIMIT', 2: 'MARKET', 3: 'STOPLOSS_MARKET', 4: 'STOPLOSS_LIMIT' } as Record<number, string>)[Number(raw)] ?? String(raw);
  const r = String(raw ?? '').toUpperCase();
  const table = broker === 'DHAN' ? DHAN_TYPES : KITE_TYPES;
  return Object.entries(table).find(([, v]) => v === r)?.[0] ?? r;
}

export const isStopLoss = (canonicalType: string) => canonicalType.startsWith('STOPLOSS');
export const isMarketLike = (canonicalType: string) => canonicalType === 'MARKET' || canonicalType === 'STOPLOSS_MARKET';
