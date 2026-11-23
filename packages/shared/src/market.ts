/**
 * Market-data vocabulary shared by the API, the market-data worker and the web app.
 * Contains definitions and pure helpers only — never prices.
 */

// ───────────────────────────── Indices ─────────────────────────────

export interface IndexDef {
  /** App key used in URLs (/market/indices/:symbol). */
  key: string;
  name: string;
  shortName: string;
  exchange: 'NSE' | 'BSE';
  /** Provider instrument token (Angel One SmartAPI index token). */
  token: string;
  /** Shown on the Market Overview strip. */
  overview: boolean;
  /** Index-constituent list key in the reference data (when published). */
  constituentsKey?: string;
}

/**
 * Tokens from the Angel One SmartAPI instrument master (exch_seg NSE/BSE, instrumenttype AMXIDX).
 * The worker re-validates them against the live instrument master at startup.
 */
export const INDICES: IndexDef[] = [
  { key: 'NIFTY50', name: 'NIFTY 50', shortName: 'NIFTY', exchange: 'NSE', token: '99926000', overview: true, constituentsKey: 'NIFTY50' },
  { key: 'SENSEX', name: 'S&P BSE SENSEX', shortName: 'SENSEX', exchange: 'BSE', token: '99919000', overview: true },
  { key: 'BANKNIFTY', name: 'NIFTY BANK', shortName: 'BANK NIFTY', exchange: 'NSE', token: '99926009', overview: true, constituentsKey: 'BANKNIFTY' },
  { key: 'FINNIFTY', name: 'NIFTY FINANCIAL SERVICES', shortName: 'FIN NIFTY', exchange: 'NSE', token: '99926037', overview: true, constituentsKey: 'FINNIFTY' },
  { key: 'NIFTYIT', name: 'NIFTY IT', shortName: 'NIFTY IT', exchange: 'NSE', token: '99926008', overview: true, constituentsKey: 'NIFTYIT' },
  { key: 'NIFTYMIDCAP50', name: 'NIFTY MIDCAP 50', shortName: 'MIDCAP 50', exchange: 'NSE', token: '99926014', overview: true, constituentsKey: 'NIFTYMIDCAP50' },
  { key: 'NIFTYNEXT50', name: 'NIFTY NEXT 50', shortName: 'NEXT 50', exchange: 'NSE', token: '99926013', overview: true, constituentsKey: 'NIFTYNEXT50' },
  { key: 'INDIAVIX', name: 'INDIA VIX', shortName: 'INDIA VIX', exchange: 'NSE', token: '99926017', overview: true },
  { key: 'NIFTY500', name: 'NIFTY 500', shortName: 'NIFTY 500', exchange: 'NSE', token: '99926004', overview: false, constituentsKey: 'NIFTY500' },
  { key: 'NIFTYPHARMA', name: 'NIFTY PHARMA', shortName: 'PHARMA', exchange: 'NSE', token: '99926023', overview: false, constituentsKey: 'NIFTYPHARMA' },
  { key: 'NIFTYAUTO', name: 'NIFTY AUTO', shortName: 'AUTO', exchange: 'NSE', token: '99926029', overview: false, constituentsKey: 'NIFTYAUTO' },
  { key: 'NIFTYFMCG', name: 'NIFTY FMCG', shortName: 'FMCG', exchange: 'NSE', token: '99926021', overview: false, constituentsKey: 'NIFTYFMCG' },
  { key: 'NIFTYENERGY', name: 'NIFTY ENERGY', shortName: 'ENERGY', exchange: 'NSE', token: '99926020', overview: false, constituentsKey: 'NIFTYENERGY' },
  { key: 'NIFTYMETAL', name: 'NIFTY METAL', shortName: 'METAL', exchange: 'NSE', token: '99926030', overview: false, constituentsKey: 'NIFTYMETAL' },
  { key: 'NIFTYREALTY', name: 'NIFTY REALTY', shortName: 'REALTY', exchange: 'NSE', token: '99926018', overview: false, constituentsKey: 'NIFTYREALTY' },
  { key: 'NIFTYINFRA', name: 'NIFTY INFRASTRUCTURE', shortName: 'INFRA', exchange: 'NSE', token: '99926019', overview: false, constituentsKey: 'NIFTYINFRA' },
  { key: 'NIFTYPSUBANK', name: 'NIFTY PSU BANK', shortName: 'PSU BANK', exchange: 'NSE', token: '99926025', overview: false },
  { key: 'NIFTYPVTBANK', name: 'NIFTY PRIVATE BANK', shortName: 'PVT BANK', exchange: 'NSE', token: '99926047', overview: false },
  { key: 'NIFTYMEDIA', name: 'NIFTY MEDIA', shortName: 'MEDIA', exchange: 'NSE', token: '99926031', overview: false },
  { key: 'BANKEX', name: 'S&P BSE BANKEX', shortName: 'BANKEX', exchange: 'BSE', token: '99919012', overview: false },
];

export const indexByKey = (key: string): IndexDef | undefined => INDICES.find((i) => i.key.toUpperCase() === key.toUpperCase());

export interface SectorDef {
  key: string;
  name: string;
  /** Sector index used for the sector's % change. */
  indexKey: string;
}

export const SECTORS: SectorDef[] = [
  { key: 'BANKING', name: 'Banking', indexKey: 'BANKNIFTY' },
  { key: 'IT', name: 'IT', indexKey: 'NIFTYIT' },
  { key: 'PHARMA', name: 'Pharma', indexKey: 'NIFTYPHARMA' },
  { key: 'AUTO', name: 'Auto', indexKey: 'NIFTYAUTO' },
  { key: 'FMCG', name: 'FMCG', indexKey: 'NIFTYFMCG' },
  { key: 'ENERGY', name: 'Energy', indexKey: 'NIFTYENERGY' },
  { key: 'METAL', name: 'Metal', indexKey: 'NIFTYMETAL' },
  { key: 'REALTY', name: 'Realty', indexKey: 'NIFTYREALTY' },
  { key: 'FINSERV', name: 'Financial Services', indexKey: 'FINNIFTY' },
  { key: 'INFRA', name: 'Infrastructure', indexKey: 'NIFTYINFRA' },
];

// ───────────────────────────── Session calendar ─────────────────────────────

/**
 * NSE trading holidays (equity segment) as published in the exchange circular for each year.
 * Update yearly (or set MARKET_EXTRA_HOLIDAYS). Years not listed fall back to weekday-only logic
 * and the status reports `calendarKnown: false`.
 */
export const NSE_HOLIDAYS: Record<number, string[]> = {
  2026: [
    '2026-01-15', '2026-01-26', '2026-03-03', '2026-03-26', '2026-03-31', '2026-04-03', '2026-04-14', '2026-05-01',
    '2026-05-28', '2026-06-26', '2026-09-14', '2026-10-02', '2026-10-20', '2026-11-10', '2026-11-24', '2026-12-25',
  ],
};

export type MarketPhase = 'PRE_OPEN' | 'OPEN' | 'CLOSED' | 'HOLIDAY' | 'WEEKEND';

export interface MarketStatus {
  phase: MarketPhase;
  isOpen: boolean;
  label: string;
  /** IST calendar date (yyyy-mm-dd) of `now`. */
  istDate: string;
  /** IST date of the current or most recent trading session. */
  sessionDate: string;
  nextOpen: string | null;
  holiday: boolean;
  calendarKnown: boolean;
  source: 'NSE_CALENDAR';
  at: string;
}

const IST_OFFSET_MS = 330 * 60_000;

/** IST wall-clock parts for an instant. */
export function istParts(d: Date): { date: string; minutes: number; dow: number } {
  const t = new Date(d.getTime() + IST_OFFSET_MS);
  return { date: t.toISOString().slice(0, 10), minutes: t.getUTCHours() * 60 + t.getUTCMinutes(), dow: t.getUTCDay() };
}

/** Instant for an IST wall-clock time on `date`. */
export function istInstant(date: string, hh: number, mm: number): Date {
  return new Date(Date.parse(`${date}T00:00:00Z`) + (hh * 60 + mm) * 60_000 - IST_OFFSET_MS);
}

function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

export function isTradingDay(date: string, extraHolidays: string[] = []): boolean {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  if (dow === 0 || dow === 6) return false;
  const year = Number(date.slice(0, 4));
  return !(NSE_HOLIDAYS[year]?.includes(date) || extraHolidays.includes(date));
}

const OPEN_MIN = 9 * 60 + 15;
const CLOSE_MIN = 15 * 60 + 30;
const PRE_OPEN_MIN = 9 * 60;

/** Schedule-based NSE equity market status (regular session 09:15–15:30 IST, pre-open 09:00). */
export function marketStatus(now: Date = new Date(), extraHolidays: string[] = []): MarketStatus {
  const { date, minutes, dow } = istParts(now);
  const year = Number(date.slice(0, 4));
  const calendarKnown = !!NSE_HOLIDAYS[year];
  const trading = isTradingDay(date, extraHolidays);
  let sessionDate = date;
  if (!trading || minutes < PRE_OPEN_MIN) {
    sessionDate = addDays(date, -1);
    for (let i = 0; i < 10 && !isTradingDay(sessionDate, extraHolidays); i++) sessionDate = addDays(sessionDate, -1);
  }
  let nextDate = trading && minutes < OPEN_MIN ? date : addDays(date, 1);
  for (let i = 0; i < 10 && !isTradingDay(nextDate, extraHolidays); i++) nextDate = addDays(nextDate, 1);
  let phase: MarketPhase;
  if (dow === 0 || dow === 6) phase = 'WEEKEND';
  else if (!trading) phase = 'HOLIDAY';
  else if (minutes >= OPEN_MIN && minutes < CLOSE_MIN) phase = 'OPEN';
  else if (minutes >= PRE_OPEN_MIN && minutes < OPEN_MIN) phase = 'PRE_OPEN';
  else phase = 'CLOSED';
  const isOpen = phase === 'OPEN';
  const label = { OPEN: 'Market open', PRE_OPEN: 'Pre-open session', CLOSED: 'Market closed', HOLIDAY: 'Exchange holiday', WEEKEND: 'Weekend — market closed' }[phase];
  return {
    phase,
    isOpen,
    label,
    istDate: date,
    sessionDate,
    nextOpen: isOpen ? null : istInstant(nextDate, 9, 15).toISOString(),
    holiday: phase === 'HOLIDAY',
    calendarKnown,
    source: 'NSE_CALENDAR',
    at: now.toISOString(),
  };
}

// ───────────────────────────── Quotes & freshness ─────────────────────────────

/**
 * LIVE      streamed/polled during market hours and recent
 * DELAYED   provider declares delayed data
 * CACHED    last stored value while the market is closed (last session)
 * STALE     market open but no update within the freshness window (feed problem)
 */
export type Freshness = 'LIVE' | 'DELAYED' | 'CACHED' | 'STALE';

export const LIVE_WINDOW_MS = { STREAM: 30_000, REST: 120_000 } as const;

export function freshnessOf(
  q: { receivedAt: string | Date; source: 'STREAM' | 'REST'; sessionDate?: string | null },
  status: Pick<MarketStatus, 'isOpen' | 'sessionDate'>,
  opts: { delayed?: boolean; now?: number } = {},
): Freshness {
  const age = (opts.now ?? Date.now()) - new Date(q.receivedAt).getTime();
  if (!status.isOpen) return 'CACHED';
  if (q.sessionDate && q.sessionDate !== status.sessionDate) return 'STALE';
  if (age > LIVE_WINDOW_MS[q.source]) return 'STALE';
  return opts.delayed ? 'DELAYED' : 'LIVE';
}

/**
 * Freshness / cache policies (single source of truth for worker, API and web).
 *  marketOpen   a quote is LIVE while it keeps updating inside the window for its source; after that STALE
 *  marketClosed the last stored value is CACHED (last session) — correct for valuation, never "live"
 *  historical   candle cache TTLs (API, in memory)
 *  metadata     instrument lists / search results (API, in memory) and the instrument-master refresh
 */
export const QUOTE_FRESHNESS_POLICY = {
  marketOpen: { liveWindowMs: LIVE_WINDOW_MS },
  marketClosed: { label: 'CACHED' as const },
  historical: { intradayOpenTtlMs: 60_000, defaultTtlMs: 900_000 },
  metadata: { instrumentListTtlMs: 60_000, searchTtlMs: 300_000, instrumentMasterRefreshHours: 12 },
} as const;

export interface DepthLevel {
  price: number;
  quantity: number;
  orders: number;
}

export interface MarketQuote {
  exchange: string;
  token: string;
  symbol: string;
  name: string;
  kind: 'STOCK' | 'INDEX';
  ltp: number;
  open: number | null;
  high: number | null;
  low: number | null;
  prevClose: number | null;
  change: number | null;
  changePct: number | null;
  volume: number | null;
  /** Average traded price for the day (VWAP) as reported by the exchange feed. */
  vwap: number | null;
  /** ≈ volume × average traded price. */
  tradedValue: number | null;
  week52High: number | null;
  week52Low: number | null;
  upperCircuit: number | null;
  lowerCircuit: number | null;
  totalBuyQty: number | null;
  totalSellQty: number | null;
  depth: { buy: DepthLevel[]; sell: DepthLevel[] } | null;
  exchangeTime: string | null;
  receivedAt: string;
  source: 'STREAM' | 'REST';
  sessionDate: string;
  freshness: Freshness;
  sector?: string | null;
}

/** Compact realtime tick (Socket.IO `market:quotes`). Index positions are fixed — see TICK_FIELDS. */
export const TICK_FIELDS = ['exchange', 'token', 'ltp', 'open', 'high', 'low', 'prevClose', 'volume', 'vwap', 'receivedAt', 'source', 'totalBuyQty', 'totalSellQty'] as const;
export type CompactTick = [string, string, number, number | null, number | null, number | null, number | null, number | null, number | null, number, 'S' | 'R', number | null, number | null];

/** Postgres NOTIFY channel carrying compact quote batches from the market-data worker to the API. */
export const MARKET_REALTIME_CHANNEL = 'ct_market';

export const instrumentKey = (exchange: string, token: string) => `${exchange}:${token}`;

export function pctChange(ltp: number, prevClose: number | null | undefined): number | null {
  if (prevClose == null || !Number.isFinite(prevClose) || prevClose === 0) return null;
  return ((ltp - prevClose) / prevClose) * 100;
}

// ───────────────────────────── Feed status & sources ─────────────────────────────

export type FeedState = 'NOT_CONFIGURED' | 'WAITING_FOR_SESSION' | 'CONNECTING' | 'STREAMING' | 'POLLING' | 'DEGRADED' | 'ERROR' | 'STOPPED';

export interface MarketFeedInfo {
  provider: string;
  providerLabel: string;
  state: FeedState;
  message: string | null;
  latency: 'REALTIME' | 'DELAYED' | 'NONE';
  workerAlive: boolean;
  heartbeatAt: string | null;
  lastTickAt: string | null;
  lastRestAt: string | null;
  lastNewsAt: string | null;
  subscribedCount: number;
  sourceAccount: { id: string; label: string; broker: string } | null;
}

export type CandleInterval = 'ONE_MINUTE' | 'THREE_MINUTE' | 'FIVE_MINUTE' | 'TEN_MINUTE' | 'FIFTEEN_MINUTE' | 'THIRTY_MINUTE' | 'ONE_HOUR' | 'ONE_DAY';
export type ChartRange = '1D' | '5D' | '1M' | '3M' | '6M' | '1Y' | '5Y';
export const CHART_RANGES: ChartRange[] = ['1D', '5D', '1M', '3M', '6M', '1Y', '5Y'];

/** Default candle interval per chart range (kept within SmartAPI per-request day limits). */
export const RANGE_INTERVAL: Record<ChartRange, CandleInterval> = {
  '1D': 'ONE_MINUTE',
  '5D': 'FIVE_MINUTE',
  '1M': 'THIRTY_MINUTE',
  '3M': 'ONE_HOUR',
  '6M': 'ONE_DAY',
  '1Y': 'ONE_DAY',
  '5Y': 'ONE_DAY',
};

/** Calendar days of history requested per range. */
export const RANGE_DAYS: Record<ChartRange, number> = { '1D': 1, '5D': 7, '1M': 31, '3M': 92, '6M': 183, '1Y': 366, '5Y': 1830 };

export interface Candle {
  /** Bar open time, epoch seconds (UTC). */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export const MARKET_ALERT_TYPES = ['PRICE_ABOVE', 'PRICE_BELOW', 'PERCENT_CHANGE', 'DAY_HIGH_BREAKOUT', 'DAY_LOW_BREAKDOWN', 'INDEX_LEVEL_CROSS', 'VOLUME_ABOVE'] as const;
export type MarketAlertType = (typeof MARKET_ALERT_TYPES)[number];
export const MARKET_ALERT_LABEL: Record<MarketAlertType, string> = {
  PRICE_ABOVE: 'Price above',
  PRICE_BELOW: 'Price below',
  PERCENT_CHANGE: '% move from previous close',
  DAY_HIGH_BREAKOUT: 'Day-high breakout',
  DAY_LOW_BREAKDOWN: 'Day-low breakdown',
  INDEX_LEVEL_CROSS: 'Index level crossing',
  VOLUME_ABOVE: 'Volume above',
};

export const NEWS_CATEGORIES = ['MARKET', 'INDEX', 'COMPANY', 'CORPORATE', 'EARNINGS', 'ECONOMY', 'RBI', 'IPO'] as const;
export type NewsCategory = (typeof NEWS_CATEGORIES)[number];
