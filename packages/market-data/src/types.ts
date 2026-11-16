/**
 * Market-data provider contract. A provider implements ONLY what its upstream actually offers and
 * declares that in `capabilities`; callers must check before use. Market data is informational and
 * lives entirely outside the order-execution path.
 */
import type { Candle, CandleInterval, DepthLevel, MarketStatus } from '@ct/shared';

export interface InstrumentRef {
  /** NSE | BSE (cash segment). */
  exchange: string;
  token: string;
}

export interface ProviderQuote extends InstrumentRef {
  ltp: number;
  open: number | null;
  high: number | null;
  low: number | null;
  /** Previous session close. */
  prevClose: number | null;
  volume: number | null;
  /** Average traded price (VWAP) for the day. */
  avgPrice: number | null;
  totalBuyQty: number | null;
  totalSellQty: number | null;
  week52High: number | null;
  week52Low: number | null;
  upperCircuit: number | null;
  lowerCircuit: number | null;
  depth: { buy: DepthLevel[]; sell: DepthLevel[] } | null;
  exchangeTime: Date | null;
  /** Fields actually present in this update (stream packets in LTP mode carry only the price). */
  fields: 'LTP' | 'QUOTE' | 'FULL';
}

/** LTP = price only · QUOTE = + OHLC/volume/VWAP · SNAP = + best-5 depth, circuits, 52-week range. */
export type StreamMode = 'LTP' | 'QUOTE' | 'SNAP';

export interface ProviderCapabilities {
  quotes: boolean;
  historicalCandles: boolean;
  streaming: boolean;
  marketDepth: boolean;
  /** Provider-reported market status. When false, the NSE calendar is used. */
  marketStatus: boolean;
  fundamentals: boolean;
  marketCap: boolean;
  latency: 'REALTIME' | 'DELAYED' | 'NONE';
  maxQuoteBatch: number;
  maxStreamSubscriptions: number;
}

export type StreamState = 'IDLE' | 'CONNECTING' | 'OPEN' | 'RECONNECTING' | 'AUTH_FAILED' | 'CLOSED';

export interface StreamEvents {
  onTick: (q: ProviderQuote) => void;
  onState?: (s: StreamState, detail?: string) => void;
}

export interface MarketDataProvider {
  readonly id: string;
  readonly label: string;
  readonly capabilities: ProviderCapabilities;
  /** Human-readable reason when the provider cannot serve data (never a fake value). */
  readonly unavailableReason?: string;

  getIndices?(refs: InstrumentRef[]): Promise<ProviderQuote[]>;
  getQuotes?(refs: InstrumentRef[], mode: 'LTP' | 'OHLC' | 'FULL'): Promise<ProviderQuote[]>;
  getHistoricalCandles?(ref: InstrumentRef, interval: CandleInterval, from: Date, to: Date): Promise<Candle[]>;
  getMarketDepth?(ref: InstrumentRef): Promise<{ buy: DepthLevel[]; sell: DepthLevel[] } | null>;
  getMarketStatus?(): Promise<MarketStatus>;
  /** Streaming: declare the full desired subscription set; the provider diffs and (re)subscribes. */
  subscribeQuotes?(refs: InstrumentRef[], mode: StreamMode): void;
  unsubscribeQuotes?(refs: InstrumentRef[], mode?: StreamMode): void;
  startStream?(events: StreamEvents): void;
  stopStream?(): Promise<void>;
  subscriptionCount?(): number;
}

export class MarketDataError extends Error {
  constructor(
    public readonly kind: 'NOT_CONFIGURED' | 'NOT_SUPPORTED' | 'AUTH' | 'RATE_LIMITED' | 'UPSTREAM' | 'NETWORK' | 'BAD_REQUEST',
    message: string,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'MarketDataError';
  }
}
