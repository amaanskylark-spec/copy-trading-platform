/**
 * Broker REST rate-limit policies — DATA, not code. Every value carries its source so it can be
 * re-verified; any value can be overridden at deploy time with BROKER_RATE_LIMITS (JSON), e.g.
 *
 *   BROKER_RATE_LIMITS='{"ANGEL_ONE":{"quote":{"perSecond":5},"candles":{"perMinute":30}}}'
 *
 * Endpoint groups are budgeted independently, so market-data traffic can never consume the order
 * budget. Groups marked `enforced: false` are documented but not throttled locally (we do not call
 * those endpoints, or the limit could not be verified).
 */

export type ProviderId = 'ANGEL_ONE' | 'ZERODHA' | 'UPSTOX' | 'FYERS' | 'DHAN' | 'PAPER';

export type EndpointGroup =
  | 'orders' // place / modify / cancel (cumulative where the broker says so)
  | 'orderDetails'
  | 'orderBook'
  | 'tradeBook'
  | 'positions'
  | 'holdings'
  | 'quote' // REST market quotes (batch)
  | 'ltp'
  | 'candles'
  | 'login'
  | 'session' // token refresh
  | 'profile'
  | 'funds'
  | 'other';

export interface EndpointPolicy {
  perSecond?: number;
  perMinute?: number;
  perHour?: number;
  perDay?: number;
  /** Max requests in flight at once for one key (client code). */
  concurrency?: number;
  /** Bounded wait queue per key. Overflow evicts the lowest-priority waiter (or rejects). */
  maxQueue?: number;
  /** Max instruments per request where the endpoint supports batching. */
  batchMax?: number;
  /** Fraction of each window LOW-priority (UI) work may use; the rest is headroom for backend work. */
  lowPriorityShare?: number;
  /** Circuit breaker for this group (never for order mutations — those are reconciled instead). */
  circuit?: boolean;
  /** false = documented only, not throttled locally. */
  enforced?: boolean;
}

export interface WebSocketPolicy {
  maxConnections: number;
  maxSubscriptionsPerConnection: number;
  /** Each token+mode pair counts once toward the quota (duplicates are ignored by the broker). */
  countsPerTokenMode: boolean;
  heartbeatSeconds: number;
}

export interface ProviderPolicy {
  provider: ProviderId;
  source: string;
  verifiedOn: string;
  /** How the broker reports an exceeded limit. */
  overLimitResponse?: string;
  groups: Partial<Record<EndpointGroup, EndpointPolicy>>;
  websocket?: WebSocketPolicy;
}

export const DEFAULT_RATE_POLICIES: Record<ProviderId, ProviderPolicy> = {
  ANGEL_ONE: {
    provider: 'ANGEL_ONE',
    source: 'https://smartapi.angelone.in/docs/RateLimit (limits are per client code); WebSocket: https://smartapi.angelone.in/docs/WebSocket2',
    verifiedOn: '2026-11-23',
    overLimitResponse: 'HTTP 403 "Access denied because of exceeding rate limit" (429 also handled)',
    groups: {
      // "The rate limit for order APIs is enforced cumulatively across place, modify and cancel … must not exceed 9 requests per second."
      orders: { perSecond: 9, perMinute: 500, perHour: 1000, concurrency: 4, maxQueue: 200, circuit: false },
      orderDetails: { perSecond: 10, perMinute: 500, perHour: 5000, concurrency: 4, maxQueue: 200, circuit: true },
      orderBook: { perSecond: 1, concurrency: 1, maxQueue: 50, circuit: true },
      tradeBook: { perSecond: 1, concurrency: 1, maxQueue: 20, circuit: true },
      positions: { perSecond: 1, concurrency: 1, maxQueue: 20, circuit: true },
      holdings: { perSecond: 1, concurrency: 1, maxQueue: 20, circuit: true },
      ltp: { perSecond: 10, perMinute: 500, perHour: 5000, concurrency: 2, maxQueue: 100, circuit: true },
      quote: { perSecond: 10, perMinute: 500, perHour: 5000, concurrency: 2, maxQueue: 100, batchMax: 50, lowPriorityShare: 0.6, circuit: true },
      candles: { perSecond: 2, perMinute: 40, perHour: 2000, concurrency: 2, maxQueue: 60, lowPriorityShare: 0.75, circuit: true },
      login: { perSecond: 1, concurrency: 1, maxQueue: 10, circuit: false },
      session: { perSecond: 1, perHour: 1000, concurrency: 1, maxQueue: 10, circuit: false },
      profile: { perSecond: 3, perHour: 1000, concurrency: 1, maxQueue: 20, circuit: true },
      funds: { perSecond: 2, concurrency: 1, maxQueue: 20, circuit: true },
    },
    // "Each client code can have up to three concurrent WebSocket connections … 1000 token subscriptions per session."
    websocket: { maxConnections: 3, maxSubscriptionsPerConnection: 1000, countsPerTokenMode: true, heartbeatSeconds: 10 },
  },
  ZERODHA: {
    provider: 'ZERODHA',
    source: 'https://kite.trade/docs/connect/v3/exceptions/#api-rate-limit (reviewed for the broker adapters, Oct 2026)',
    verifiedOn: '2026-10',
    groups: {
      orders: { perSecond: 10, perMinute: 400, perDay: 5000, concurrency: 4, maxQueue: 200, circuit: false },
      // Market-data endpoints are not used: this app's market data comes from the Angel One source only.
      quote: { perSecond: 1, enforced: false },
      candles: { perSecond: 3, enforced: false },
    },
  },
  UPSTOX: {
    provider: 'UPSTOX',
    source: 'https://upstox.com/developer/api-documentation (order limits not re-verified; set BROKER_RATE_LIMITS to tighten)',
    verifiedOn: 'unverified',
    groups: { orders: { perSecond: 10, concurrency: 4, maxQueue: 200, circuit: false } },
  },
  FYERS: {
    provider: 'FYERS',
    source: 'https://myapi.fyers.in/docsv3 (reviewed for the broker adapters, Oct 2026)',
    verifiedOn: '2026-10',
    groups: { orders: { perSecond: 10, perMinute: 200, concurrency: 4, maxQueue: 200, circuit: false } },
  },
  DHAN: {
    provider: 'DHAN',
    source: 'https://dhanhq.co/docs/v2/ (reviewed for the broker adapters, Oct 2026)',
    verifiedOn: '2026-10',
    groups: { orders: { perSecond: 10, perMinute: 250, perHour: 1000, perDay: 7000, concurrency: 4, maxQueue: 200, circuit: false } },
  },
  PAPER: { provider: 'PAPER', source: 'simulated — no limits', verifiedOn: 'n/a', groups: {} },
};

/** Deep-merge JSON overrides (BROKER_RATE_LIMITS) onto the defaults. Unknown keys are rejected loudly. */
export function resolveRatePolicies(overridesJson?: string | null): Record<ProviderId, ProviderPolicy> {
  const out = structuredClone(DEFAULT_RATE_POLICIES);
  if (!overridesJson?.trim()) return out;
  let o: unknown;
  try {
    o = JSON.parse(overridesJson);
  } catch {
    throw new Error('BROKER_RATE_LIMITS is not valid JSON');
  }
  if (!o || typeof o !== 'object') throw new Error('BROKER_RATE_LIMITS must be an object');
  const numeric = ['perSecond', 'perMinute', 'perHour', 'perDay', 'concurrency', 'maxQueue', 'batchMax', 'lowPriorityShare'];
  for (const [prov, groups] of Object.entries(o as Record<string, unknown>)) {
    if (!(prov in out)) throw new Error(`BROKER_RATE_LIMITS: unknown provider ${prov}`);
    for (const [g, pol] of Object.entries((groups ?? {}) as Record<string, Record<string, unknown>>)) {
      if (g === 'websocket') {
        Object.assign((out[prov as ProviderId].websocket ??= { maxConnections: 1, maxSubscriptionsPerConnection: 1000, countsPerTokenMode: true, heartbeatSeconds: 10 }), pol);
        continue;
      }
      const cur = (out[prov as ProviderId].groups[g as EndpointGroup] ??= {});
      for (const [k, v] of Object.entries(pol ?? {})) {
        if (numeric.includes(k)) {
          if (typeof v !== 'number' || !(v > 0)) throw new Error(`BROKER_RATE_LIMITS: ${prov}.${g}.${k} must be a positive number`);
        } else if (k !== 'circuit' && k !== 'enforced') throw new Error(`BROKER_RATE_LIMITS: unknown field ${prov}.${g}.${k}`);
        (cur as Record<string, unknown>)[k] = v;
      }
    }
  }
  return out;
}
