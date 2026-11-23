import { z } from 'zod';

const bool = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === 'boolean' ? v : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())));

const schema = z.object({
  NODE_ENV: z.string().default('development'),
  DATABASE_URL: z.string().min(1),
  CREDENTIALS_ENCRYPTION_KEY: z.string().default(''),
  LIVE_TRADING_ALLOWED: bool.default(false),
  UNKNOWN_RECONCILE_GRACE_SECONDS: z.coerce.number().int().min(5).default(60),
  MAX_COPY_DELAY_SECONDS: z.coerce.number().int().min(5).default(60),
  MAX_TASK_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  ANGEL_API_BASE: z.string().default('https://apiconnect.angelone.in'),
  ANGEL_ORDER_WS_URL: z.string().default('wss://tns.angelone.in/smart-order-update'),
  ANGEL_CLIENT_LOCAL_IP: z.string().default('127.0.0.1'),
  ANGEL_CLIENT_PUBLIC_IP: z.string().default(''),
  ANGEL_MAC_ADDRESS: z.string().default('00:00:00:00:00:00'),
  ANGEL_MAX_ORDERS_PER_SECOND: z.coerce.number().min(1).max(9).default(8),
  ANGEL_HTTP_TIMEOUT_MS: z.coerce.number().int().min(1000).default(8000),
  ANGEL_MASTER_POLL_MS: z.coerce.number().int().min(500).default(3000),
  PAPER_MASTER_POLL_MS: z.coerce.number().int().min(100).default(500),
  // ─── Other brokers (Zerodha, Upstox, Fyers, Dhan) ───
  ZERODHA_API_BASE: z.string().default('https://api.kite.trade'),
  ZERODHA_LOGIN_BASE: z.string().default('https://kite.zerodha.com'),
  UPSTOX_API_BASE: z.string().default('https://api.upstox.com'),
  UPSTOX_ORDER_BASE: z.string().default('https://api-hft.upstox.com'),
  FYERS_API_BASE: z.string().default('https://api-t1.fyers.in/api/v3'),
  DHAN_API_BASE: z.string().default('https://api.dhan.co/v2'),
  DHAN_AUTH_BASE: z.string().default('https://auth.dhan.co'),
  BROKER_HTTP_TIMEOUT_MS: z.coerce.number().int().min(1000).default(8000),
  /** Local cap per API key. Exchanges require algo registration above 10 orders/second. */
  BROKER_MAX_ORDERS_PER_SECOND: z.coerce.number().min(1).max(10).default(8),
  /** Master order-book polling interval for brokers without an order stream in this app. */
  BROKER_MASTER_POLL_MS: z.coerce.number().int().min(1000).default(3000),
  /** Download public instrument masters for cross-broker copies. false → only same-broker copies + Dhan. */
  INSTRUMENT_MASTERS_ENABLED: bool.default(true),
  INSTRUMENT_REFRESH_HOURS: z.coerce.number().min(1).max(48).default(12),
  PAPER_AUTO_FILL_MS: z.coerce.number().int().min(0).default(1500),
  WORKER_ID: z.string().optional(),
  WORKER_POLL_MS: z.coerce.number().int().min(20).default(250),
  WORKER_LEASE_SECONDS: z.coerce.number().int().min(5).default(30),
  WORKER_HEARTBEAT_SECONDS: z.coerce.number().int().min(1).default(5),
  RISK_SNAPSHOT_SECONDS: z.coerce.number().int().min(5).default(60),
  LOG_LEVEL: z.string().default('info'),
  // ─── Market data (informational; separate process, never on the order path) ───
  /** Master switch for the market-data worker and live market panels. */
  MARKET_DATA_ENABLED: bool.default(true),
  ANGEL_MARKET_WS_URL: z.string().default('wss://smartapisocket.angelone.in/smart-stream'),
  /** Local cap for SmartAPI REST quotes (documented 10/s · 500/min · 5000/h per client code; we stay well below). */
  MARKET_QUOTE_RATE_PER_SEC: z.coerce.number().min(0.2).max(10).default(2),
  /** JSON overrides for broker REST rate-limit policies, e.g. {"ANGEL_ONE":{"quote":{"perSecond":5}}}. */
  BROKER_RATE_LIMITS: z.string().optional(),
  /** Keep a released market-data subscription this long before unsubscribing (avoids churn while scrolling). */
  MARKET_UNSUBSCRIBE_GRACE_SECONDS: z.coerce.number().int().min(0).max(600).default(30),
  /** Who keeps a live slot when the 1000-subscription cap is reached (highest first). */
  MARKET_SUBSCRIPTION_PRIORITY: z.string().default('POSITION,ALERT,INDEX,DETAIL,VISIBLE,WATCHLIST,UNIVERSE'),
  // ─── Paper P&L (server-side mark-to-market in the market-data worker) ───
  PAPER_PNL_ENABLED: bool.default(true),
  /** Throttle for P&L pushes to browsers (event-driven, coalesced). */
  PAPER_PNL_PUBLISH_MS: z.coerce.number().int().min(200).default(1000),
  /** Checkpoint interval for paper_pnl_snapshots (only changed accounts are written; never per tick). */
  PAPER_PNL_SNAPSHOT_SECONDS: z.coerce.number().int().min(5).default(30),
  /** Safety poll for new paper fills (fills also trigger an immediate reload via NOTIFY). */
  PAPER_PNL_RELOAD_SECONDS: z.coerce.number().int().min(2).default(10),
  /** Estimated paper charges: basis points of traded value + flat amount per filled order (both default 0). */
  PAPER_CHARGES_BPS: z.coerce.number().min(0).max(100).default(0),
  PAPER_CHARGES_PER_ORDER: z.coerce.number().min(0).max(1000).default(0),
  /** How often changed quotes are persisted to market_data_snapshots (latest value only). */
  MARKET_SNAPSHOT_FLUSH_MS: z.coerce.number().int().min(500).default(2000),
  /** Full REST refresh while the market is closed (last-session values). */
  MARKET_CLOSED_REFRESH_MINUTES: z.coerce.number().int().min(5).default(30),
  /** Full REST refresh during market hours (52-week range, circuits — not in QUOTE ticks). */
  MARKET_OPEN_REFRESH_MINUTES: z.coerce.number().int().min(1).default(10),
  /** Stream the index-constituent universe only while a page that needs it is open. */
  MARKET_STREAM_MAX_SUBSCRIPTIONS: z.coerce.number().int().min(20).max(1000).default(1000),
  MARKET_NEWS_ENABLED: bool.default(true),
  MARKET_NEWS_REFRESH_SECONDS: z.coerce.number().int().min(60).default(300),
  /** JSON array overriding the default feed list: [{key,source,url,categories,official?,companyTitle?}] */
  MARKET_NEWS_FEEDS: z.string().optional(),
  MARKET_NEWS_RETENTION_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  /** Extra exchange holidays (yyyy-mm-dd, comma separated) beyond the bundled NSE calendar. */
  MARKET_EXTRA_HOLIDAYS: z.string().default(''),
  MARKET_INSTRUMENT_REFRESH_HOURS: z.coerce.number().min(1).max(48).default(12),
  /** Candle cache TTLs in the API (historical data is fetched on demand, not stored). */
  MARKET_CANDLE_CACHE_SECONDS: z.coerce.number().int().min(5).default(60),
});

export const marketExtraHolidays = (cfg: EngineConfig): string[] =>
  cfg.MARKET_EXTRA_HOLIDAYS.split(',')
    .map((s) => s.trim())
    .filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s));

export type EngineConfig = z.infer<typeof schema>;

let cached: EngineConfig | undefined;

export function loadEngineConfig(overrides: Partial<Record<keyof EngineConfig, unknown>> = {}): EngineConfig {
  const parsed = schema.safeParse({ ...process.env, ...overrides });
  if (!parsed.success) {
    throw new Error('Invalid engine configuration: ' + parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  }
  cached = parsed.data;
  return cached;
}

export function engineConfig(): EngineConfig {
  return cached ?? loadEngineConfig();
}
