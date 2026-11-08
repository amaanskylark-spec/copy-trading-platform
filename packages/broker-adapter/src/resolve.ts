import type { BrokerName } from '@ct/shared';
import { BrokerError } from './errors.js';
import { isDerivativeExchange, requireCanonExchange, type CanonExchange } from './canonical.js';
import type { InstrumentDirectory } from './instruments.js';

export interface ResolvedInstrument {
  exchange: CanonExchange;
  brokerSymbol: string;
  symbol: string;
  lotSize: number | null;
}

export interface ResolvableRequest {
  symbol: string;
  symbolToken?: string | null;
  exchange: string;
  quantity?: number;
  sourceBroker?: BrokerName | null;
  brokerSymbol?: string | null;
}

/**
 * Work out which instrument a child order at `broker` must use.
 *  1. Same broker as the master → reuse the master's native id (no lookup).
 *  2. `direct(exchange, token)` → brokers whose id derives from the exchange token (Dhan; Upstox F&O).
 *  3. Otherwise look the exchange token up in the broker's instrument master.
 * Anything unresolvable is REFUSED before sending: never trade a guessed instrument.
 */
export async function resolveChildInstrument(
  broker: BrokerName,
  dir: InstrumentDirectory | undefined,
  req: ResolvableRequest,
  direct?: (exchange: CanonExchange, token: string) => string | null,
): Promise<ResolvedInstrument> {
  const exchange = requireCanonExchange(broker, req.exchange);
  // Events created before multi-broker support carry no sourceBroker: they came from Angel One.
  const source = req.sourceBroker ?? 'ANGEL_ONE';
  if (source === broker && req.brokerSymbol) return { exchange, brokerSymbol: req.brokerSymbol, symbol: req.symbol, lotSize: null };
  const token = req.symbolToken ? String(req.symbolToken) : '';
  if (!token) {
    throw new BrokerError('REJECTED', `${broker}: the master order has no exchange token for ${req.symbol}, so it cannot be mapped to this broker`, { code: 'INSTRUMENT_UNMAPPED' });
  }
  const d = direct?.(exchange, token);
  if (d) return { exchange, brokerSymbol: d, symbol: req.symbol, lotSize: null };
  if (!dir || !dir.has(broker)) {
    throw new BrokerError('REJECTED', `${broker}: no instrument master configured to map ${exchange} token ${token}`, { code: 'INSTRUMENT_MASTER_MISSING' });
  }
  const rec = await dir.byToken(broker, exchange, token);
  if (!rec) {
    throw new BrokerError('REJECTED', `${broker}: no instrument with ${exchange} token ${token} (${req.symbol}) in today's instrument list`, { code: 'INSTRUMENT_NOT_FOUND' });
  }
  if (req.quantity && isDerivativeExchange(exchange) && rec.lotSize > 1 && req.quantity % rec.lotSize !== 0) {
    throw new BrokerError('REJECTED', `${broker}: quantity ${req.quantity} is not a multiple of lot size ${rec.lotSize} for ${rec.symbol}`, { code: 'QTY_NOT_LOT_MULTIPLE' });
  }
  return { exchange, brokerSymbol: rec.brokerSymbol, symbol: rec.symbol, lotSize: rec.lotSize };
}

/** Order tags: every supported broker accepts 1–20 alphanumerics (Kite is the strictest). */
export function assertTag(broker: BrokerName, tag: string, max = 20) {
  if (!/^[A-Za-z0-9]+$/.test(tag) || tag.length > max) {
    throw new BrokerError('REJECTED', `${broker}: order tag must be 1–${max} alphanumeric characters`, { code: 'BAD_TAG' });
  }
}
