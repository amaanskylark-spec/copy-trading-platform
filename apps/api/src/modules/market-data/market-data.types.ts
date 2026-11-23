/** DTOs for the market-data module's metadata / quote / status endpoints. */
import type { MarketQuote } from '@ct/shared';

/** Instrument metadata — deliberately WITHOUT price fields (quotes are fetched for visible rows only). */
export interface InstrumentDto {
  key: string;
  exchange: string;
  token: string;
  symbol: string;
  name: string;
  sector: string | null;
  indices: string[];
  kind: 'STOCK' | 'INDEX';
}

/**
 * Live-slot state of an instrument in the worker's subscription registry:
 *  STREAMING   subscribed on the broker stream (ACTIVE or within its release grace period)
 *  DEFERRED    over the subscription cap — no live updates; any price shown is cached, never "live"
 *  NONE        not subscribed (nobody needs it right now)
 */
export type LiveSlot = 'STREAMING' | 'DEFERRED' | 'NONE';

export interface QuoteItemDto {
  key: string;
  quote: MarketQuote | null;
  liveSlot: LiveSlot;
}
