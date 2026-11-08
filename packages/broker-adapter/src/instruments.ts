/**
 * Instrument directory: maps the canonical instrument identity (exchange + exchange token) to each
 * broker's native instrument id, and back. Needed whenever the master and child are at different
 * brokers (e.g. Angel One master → Zerodha child): Zerodha places by tradingsymbol, Upstox by
 * instrument_key, Fyers by "NSE:SBIN-EQ" ticker, Angel by symbol+token; Dhan places by securityId,
 * which IS the exchange token, so Dhan needs no lookup.
 *
 * Tables are downloaded from each broker's PUBLIC instrument master, held in memory, refreshed after
 * `ttlMs`, and the last good copy is kept if a refresh fails. Loaders are injectable for tests.
 */
import { gunzipSync } from 'node:zlib';
import axios from 'axios';
import type { BrokerName } from '@ct/shared';
import { BrokerError } from './errors.js';
import { CANON_EXCHANGES, isDerivativeExchange, type CanonExchange } from './canonical.js';

export interface InstrumentRecord {
  exchange: CanonExchange;
  /** Exchange token (canonical identity). */
  token: string;
  /** Broker-native id used to place orders. */
  brokerSymbol: string;
  /** Human-readable trading symbol. */
  symbol: string;
  lotSize: number;
}

export type InstrumentLoader = (exchange: CanonExchange) => Promise<InstrumentRecord[]>;

interface Table {
  loadedAt: number;
  byToken: Map<string, InstrumentRecord>;
  byBrokerSymbol: Map<string, InstrumentRecord>;
}

export interface InstrumentDirectoryOptions {
  ttlMs?: number;
  /** Broker whose master is used for lot sizes when the asking broker has no loader (Dhan). */
  lotSizeSource?: BrokerName;
  onLoad?: (broker: BrokerName, exchange: CanonExchange, rows: number, error?: string) => void;
}

export class InstrumentDirectory {
  private tables = new Map<string, Table>();
  private inflight = new Map<string, Promise<Table>>();
  private readonly ttlMs: number;

  constructor(
    private readonly loaders: Partial<Record<BrokerName, InstrumentLoader>>,
    private readonly opts: InstrumentDirectoryOptions = {},
  ) {
    this.ttlMs = opts.ttlMs ?? 12 * 3600_000;
  }

  has(broker: BrokerName) {
    return !!this.loaders[broker];
  }

  private async table(broker: BrokerName, exchange: CanonExchange): Promise<Table> {
    const loader = this.loaders[broker];
    if (!loader) throw new BrokerError('UNSUPPORTED', `No instrument master configured for ${broker}`);
    const key = `${broker}:${exchange}`;
    const cur = this.tables.get(key);
    if (cur && Date.now() - cur.loadedAt < this.ttlMs) return cur;
    const running = this.inflight.get(key);
    if (running) return running;
    const p = (async () => {
      try {
        const rows = await loader(exchange);
        const t: Table = { loadedAt: Date.now(), byToken: new Map(), byBrokerSymbol: new Map() };
        for (const r of rows) {
          if (r.exchange !== exchange || !r.token) continue;
          t.byToken.set(r.token, r);
          t.byBrokerSymbol.set(r.brokerSymbol, r);
        }
        if (!t.byToken.size) throw new Error('instrument master was empty');
        this.tables.set(key, t);
        this.opts.onLoad?.(broker, exchange, t.byToken.size);
        return t;
      } catch (e) {
        this.opts.onLoad?.(broker, exchange, 0, (e as Error).message);
        if (cur) return cur; // keep last good copy
        // Nothing was sent to any broker: safe to retry later.
        throw new BrokerError('NETWORK_BEFORE_SEND', `${broker} instrument master unavailable: ${(e as Error).message}`, { cause: e });
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, p);
    return p;
  }

  async byToken(broker: BrokerName, exchange: CanonExchange, token: string): Promise<InstrumentRecord | null> {
    return (await this.table(broker, exchange)).byToken.get(String(token)) ?? null;
  }

  async byBrokerSymbol(broker: BrokerName, exchange: CanonExchange, brokerSymbol: string): Promise<InstrumentRecord | null> {
    return (await this.table(broker, exchange)).byBrokerSymbol.get(brokerSymbol) ?? null;
  }

  /** Lot size for an instrument; 1 for cash segments. null when unknown (never guessed for F&O). */
  async lotSize(broker: BrokerName, exchange: string, token: string | null | undefined): Promise<number | null> {
    if (!isDerivativeExchange(exchange)) return 1;
    if (!token) return null;
    const src = this.loaders[broker] ? broker : this.opts.lotSizeSource;
    if (!src || !this.loaders[src]) return null;
    try {
      return (await this.byToken(src, exchange as CanonExchange, token))?.lotSize ?? null;
    } catch {
      return null;
    }
  }
}

// ─── Default loaders for the brokers' public instrument masters ───
// VERIFY before live use: URLs and column layouts are documented by the brokers but change
// occasionally. Each loader validates what it parses and an empty result is treated as a failure.

export const INSTRUMENT_MASTER_URLS = {
  ZERODHA: 'https://api.kite.trade/instruments/{EXCHANGE}',
  UPSTOX: 'https://assets.upstox.com/market-quote/instruments/exchange/{FILE}.json.gz',
  FYERS: 'https://public.fyers.in/sym_details/{FILE}.csv',
  ANGEL_ONE: 'https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json',
} as const;

async function download(url: string, timeoutMs = 60_000): Promise<Buffer> {
  const res = await axios.get<ArrayBuffer>(url, { responseType: 'arraybuffer', timeout: timeoutMs, maxContentLength: 400 * 1024 * 1024, decompress: true });
  return Buffer.from(res.data);
}

/** Minimal RFC-4180 CSV line splitter (quoted fields with commas). */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out;
}

/** Zerodha: CSV with header instrument_token,exchange_token,tradingsymbol,name,…,lot_size,…,segment,exchange */
export function parseKiteInstruments(csv: string, exchange: CanonExchange): InstrumentRecord[] {
  const lines = csv.split(/\r?\n/).filter(Boolean);
  const head = splitCsvLine(lines[0] ?? '');
  const ix = (n: string) => head.indexOf(n);
  const [iTok, iSym, iLot, iEx] = [ix('exchange_token'), ix('tradingsymbol'), ix('lot_size'), ix('exchange')];
  if (iTok < 0 || iSym < 0 || iEx < 0) throw new Error('unexpected Kite instruments header');
  const out: InstrumentRecord[] = [];
  for (let i = 1; i < lines.length; i++) {
    const c = splitCsvLine(lines[i]);
    if (c[iEx] !== exchange) continue;
    out.push({ exchange, token: c[iTok], brokerSymbol: c[iSym], symbol: c[iSym], lotSize: Number(c[iLot]) || 1 });
  }
  return out;
}

const UPSTOX_SEGMENT: Record<CanonExchange, string> = { NSE: 'NSE_EQ', NFO: 'NSE_FO', BSE: 'BSE_EQ', BFO: 'BSE_FO' };
export function upstoxSegment(exchange: CanonExchange) {
  return UPSTOX_SEGMENT[exchange];
}

/** Upstox: JSON array of { segment, instrument_key, exchange_token, trading_symbol, lot_size, … } */
export function parseUpstoxInstruments(rows: Array<Record<string, unknown>>, exchange: CanonExchange): InstrumentRecord[] {
  const seg = UPSTOX_SEGMENT[exchange];
  return rows
    .filter((r) => r.segment === seg && r.instrument_key && r.exchange_token != null)
    .map((r) => ({ exchange, token: String(r.exchange_token), brokerSymbol: String(r.instrument_key), symbol: String(r.trading_symbol ?? r.tradingsymbol ?? ''), lotSize: Number(r.lot_size) || 1 }));
}

const FYERS_FILE: Record<CanonExchange, string> = { NSE: 'NSE_CM', NFO: 'NSE_FO', BSE: 'BSE_CM', BFO: 'BSE_FO' };

/**
 * Fyers: header-less CSV. Documented columns: 0 Fytoken, 1 Symbol details, 2 Instrument type,
 * 3 Lot size, 4 Tick size, 5 ISIN, 6 Session, 7 Last update, 8 Expiry, 9 Symbol ticker,
 * 10 Exchange, 11 Segment, 12 Scrip code (exchange token), …
 * The ticker column is located by pattern ("NSE:…"/"BSE:…") for robustness.
 */
export function parseFyersSymbolCsv(csv: string, exchange: CanonExchange): InstrumentRecord[] {
  const out: InstrumentRecord[] = [];
  const prefix = exchange === 'NSE' || exchange === 'NFO' ? 'NSE:' : 'BSE:';
  for (const line of csv.split(/\r?\n/)) {
    if (!line) continue;
    const c = splitCsvLine(line);
    const ticker = c[9]?.startsWith(prefix) ? c[9] : c.find((x) => x.startsWith(prefix));
    if (!ticker) continue;
    const token = /^\d+$/.test(c[12] ?? '') ? c[12] : String(Number((c[0] ?? '').slice(4)) || '');
    if (!token) continue;
    out.push({ exchange, token, brokerSymbol: ticker, symbol: ticker.slice(prefix.length), lotSize: Number(c[3]) || 1 });
  }
  return out;
}

/** Angel One OpenAPIScripMaster.json: [{ token, symbol, name, lotsize, exch_seg, … }] */
export function parseAngelScripMaster(rows: Array<Record<string, unknown>>, exchange: CanonExchange): InstrumentRecord[] {
  return rows
    .filter((r) => r.exch_seg === exchange && r.token != null)
    .map((r) => ({ exchange, token: String(r.token), brokerSymbol: String(r.symbol), symbol: String(r.symbol), lotSize: Number(r.lotsize) || 1 }));
}

/** Memoize one download per URL for a few minutes (Upstox/Angel files cover several exchanges). */
function memoDownload<T>(parse: (buf: Buffer) => T, ttlMs = 10 * 60_000) {
  const cache = new Map<string, { at: number; p: Promise<T> }>();
  return (url: string) => {
    const hit = cache.get(url);
    if (hit && Date.now() - hit.at < ttlMs) return hit.p;
    const p = download(url).then(parse);
    p.catch(() => cache.delete(url));
    cache.set(url, { at: Date.now(), p });
    return p;
  };
}

export function defaultInstrumentLoaders(): Partial<Record<BrokerName, InstrumentLoader>> {
  const upstoxFile = memoDownload((b) => JSON.parse(gunzipSync(b).toString('utf8')) as Array<Record<string, unknown>>);
  const angelFile = memoDownload((b) => JSON.parse(b.toString('utf8')) as Array<Record<string, unknown>>);
  return {
    ZERODHA: async (ex) => parseKiteInstruments((await download(INSTRUMENT_MASTER_URLS.ZERODHA.replace('{EXCHANGE}', ex))).toString('utf8'), ex),
    UPSTOX: async (ex) => parseUpstoxInstruments(await upstoxFile(INSTRUMENT_MASTER_URLS.UPSTOX.replace('{FILE}', ex === 'NSE' || ex === 'NFO' ? 'NSE' : 'BSE')), ex),
    FYERS: async (ex) => parseFyersSymbolCsv((await download(INSTRUMENT_MASTER_URLS.FYERS.replace('{FILE}', FYERS_FILE[ex]))).toString('utf8'), ex),
    ANGEL_ONE: async (ex) => parseAngelScripMaster(await angelFile(INSTRUMENT_MASTER_URLS.ANGEL_ONE), ex),
  };
}

export { CANON_EXCHANGES };
