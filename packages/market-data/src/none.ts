import type { MarketDataProvider, ProviderCapabilities } from './types.js';

/**
 * Used when no authorised data source is configured. Implements nothing, so every panel shows
 * "market data not configured" instead of an invented value.
 */
export class UnconfiguredMarketProvider implements MarketDataProvider {
  readonly id = 'none';
  readonly label = 'Not configured';
  readonly capabilities: ProviderCapabilities = {
    quotes: false,
    historicalCandles: false,
    streaming: false,
    marketDepth: false,
    marketStatus: false,
    fundamentals: false,
    marketCap: false,
    latency: 'NONE',
    maxQuoteBatch: 0,
    maxStreamSubscriptions: 0,
  };
  constructor(readonly unavailableReason = 'No market-data source is configured.') {}
}
