/**
 * PositionValuationService input adapter: turns a cached quote (QuoteStore row) into the view used
 * for valuation, with its freshness under the shared QUOTE_FRESHNESS_POLICY. Pure; never fetches.
 * The valuation math itself lives in @ct/engine (paper-pnl.ts) so it is shared and unit-tested.
 */
import type { QuoteView } from '@ct/engine';
import { freshnessOf, type MarketStatus } from '@ct/shared';
import type { SnapshotRow } from '../market/quote-store.js';

export function quoteView(row: SnapshotRow | undefined, status: MarketStatus): QuoteView | undefined {
  if (!row || !(row.ltp > 0) || !Number.isFinite(row.ltp)) return undefined;
  return { ltp: row.ltp, at: row.receivedAt, freshness: freshnessOf({ receivedAt: row.receivedAt, source: row.source, sessionDate: row.sessionDate }, status) };
}
