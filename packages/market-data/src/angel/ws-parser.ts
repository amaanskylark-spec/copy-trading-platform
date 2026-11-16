/**
 * Angel One SmartAPI WebSocket 2.0 binary packet parser (little-endian).
 *
 * Layout per the official SmartAPI WebSocket 2.0 specification / smartapi-python SmartWebSocketV2:
 *   0  u8   subscription mode (1 LTP, 2 QUOTE, 3 SNAP_QUOTE, 4 DEPTH-20)
 *   1  u8   exchange type (1 nse_cm, 2 nse_fo, 3 bse_cm, 4 bse_fo, 5 mcx_fo, 7 ncx_fo, 13 cde_fo)
 *   2  25B  token (ASCII, NUL-terminated)
 *   27 i64  sequence number
 *   35 i64  exchange timestamp (epoch ms)
 *   43 i64  LTP (paise)                                  ── LTP packet ends at 51
 *   51 i64  last traded qty   59 i64 avg traded price   67 i64 volume
 *   75 f64  total buy qty     83 f64 total sell qty
 *   91 i64  open  99 i64 high  107 i64 low  115 i64 close (previous session)   ── QUOTE ends at 123
 *   123 i64 last traded time  131 i64 open interest  139 f64 OI change %
 *   147     best-5 data: 10 × 20 bytes (u16 flag, i64 qty, i64 price, u16 orders)
 *   347 i64 upper circuit  355 i64 lower circuit  363 i64 52-week high  371 i64 52-week low   ── SNAP = 379
 *
 * Prices are integers in paise for cash/F&O segments (÷100); currency segment uses ÷10^7.
 */
import type { DepthLevel } from '@ct/shared';
import type { ProviderQuote } from '../types.js';

export const ANGEL_EXCHANGE_TYPE: Record<string, number> = { NSE: 1, NFO: 2, BSE: 3, BFO: 4, MCX: 5, NCX: 7, CDS: 13 };
const EXCHANGE_BY_TYPE: Record<number, string> = Object.fromEntries(Object.entries(ANGEL_EXCHANGE_TYPE).map(([k, v]) => [v, k]));
export const ANGEL_MODE = { LTP: 1, QUOTE: 2, SNAP: 3 } as const;

export const PACKET_SIZE = { LTP: 51, QUOTE: 123, SNAP: 379 } as const;

export interface ParsedTick extends ProviderQuote {
  sequence: number;
  lastTradedQty: number | null;
  lastTradedTime: Date | null;
}

function i64(v: DataView, off: number): number {
  return Number(v.getBigInt64(off, true));
}

export function parseAngelTick(buf: ArrayBuffer | Uint8Array | Buffer): ParsedTick | null {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes.byteLength < PACKET_SIZE.LTP) return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const mode = v.getUint8(0);
  const exType = v.getUint8(1);
  let token = '';
  for (let i = 2; i < 27; i++) {
    const c = bytes[i]!;
    if (c === 0) break;
    token += String.fromCharCode(c);
  }
  const div = exType === 13 ? 10_000_000 : 100;
  const px = (off: number) => i64(v, off) / div;
  const ts = i64(v, 35);
  const q: ParsedTick = {
    exchange: EXCHANGE_BY_TYPE[exType] ?? String(exType),
    token,
    sequence: i64(v, 27),
    exchangeTime: ts > 0 ? new Date(ts) : null,
    ltp: px(43),
    open: null,
    high: null,
    low: null,
    prevClose: null,
    volume: null,
    avgPrice: null,
    totalBuyQty: null,
    totalSellQty: null,
    week52High: null,
    week52Low: null,
    upperCircuit: null,
    lowerCircuit: null,
    depth: null,
    lastTradedQty: null,
    lastTradedTime: null,
    fields: 'LTP',
  };
  if (mode >= ANGEL_MODE.QUOTE && bytes.byteLength >= PACKET_SIZE.QUOTE) {
    q.fields = 'QUOTE';
    q.lastTradedQty = i64(v, 51);
    q.avgPrice = nz(px(59));
    q.volume = i64(v, 67);
    q.totalBuyQty = v.getFloat64(75, true);
    q.totalSellQty = v.getFloat64(83, true);
    q.open = nz(px(91));
    q.high = nz(px(99));
    q.low = nz(px(107));
    q.prevClose = nz(px(115));
  }
  if (mode === ANGEL_MODE.SNAP && bytes.byteLength >= PACKET_SIZE.SNAP) {
    q.fields = 'FULL';
    const ltt = i64(v, 123);
    q.lastTradedTime = ltt > 0 ? new Date(ltt * (ltt < 1e11 ? 1000 : 1)) : null;
    q.depth = parseBest5(v, 147, div);
    q.upperCircuit = nz(px(347));
    q.lowerCircuit = nz(px(355));
    q.week52High = nz(px(363));
    q.week52Low = nz(px(371));
  }
  return q;
}

/**
 * Best-5 block. The specification documents flag 1 = buy, 0 = sell. Because SDK samples label the
 * sides inconsistently, the result is sanity-checked: bids must not be priced above asks — if they
 * are, the sides are swapped. (VERIFY against a live SnapQuote feed.)
 */
export function parseBest5(v: DataView, start: number, div = 100): { buy: DepthLevel[]; sell: DepthLevel[] } {
  let buy: DepthLevel[] = [];
  let sell: DepthLevel[] = [];
  for (let i = 0; i < 10; i++) {
    const o = start + i * 20;
    const flag = v.getUint16(o, true);
    const level: DepthLevel = { quantity: i64(v, o + 2), price: i64(v, o + 10) / div, orders: v.getUint16(o + 18, true) };
    if (level.price <= 0 && level.quantity <= 0) continue;
    (flag === 1 ? buy : sell).push(level);
  }
  buy.sort((a, b) => b.price - a.price);
  sell.sort((a, b) => a.price - b.price);
  if (buy.length && sell.length && buy[0]!.price > sell[0]!.price) [buy, sell] = [sell.sort((a, b) => b.price - a.price), buy.sort((a, b) => a.price - b.price)];
  return { buy, sell };
}

const nz = (n: number) => (Number.isFinite(n) && n !== 0 ? n : null);

/** Build a binary packet — used by tests and the mock provider (never served as live data). */
export function encodeAngelTick(t: {
  mode: 1 | 2 | 3;
  exchangeType: number;
  token: string;
  sequence?: number;
  exchangeTimeMs: number;
  ltp: number;
  open?: number;
  high?: number;
  low?: number;
  close?: number;
  volume?: number;
  avgPrice?: number;
  totalBuyQty?: number;
  totalSellQty?: number;
  bids?: DepthLevel[];
  asks?: DepthLevel[];
  week52High?: number;
  week52Low?: number;
  upperCircuit?: number;
  lowerCircuit?: number;
}): Uint8Array {
  const size = t.mode === 1 ? PACKET_SIZE.LTP : t.mode === 2 ? PACKET_SIZE.QUOTE : PACKET_SIZE.SNAP;
  const b = new Uint8Array(size);
  const v = new DataView(b.buffer);
  const p = (n = 0) => BigInt(Math.round(n * 100));
  v.setUint8(0, t.mode);
  v.setUint8(1, t.exchangeType);
  for (let i = 0; i < t.token.length && i < 24; i++) b[2 + i] = t.token.charCodeAt(i);
  v.setBigInt64(27, BigInt(t.sequence ?? 1), true);
  v.setBigInt64(35, BigInt(t.exchangeTimeMs), true);
  v.setBigInt64(43, p(t.ltp), true);
  if (t.mode >= 2) {
    v.setBigInt64(51, 1n, true);
    v.setBigInt64(59, p(t.avgPrice), true);
    v.setBigInt64(67, BigInt(t.volume ?? 0), true);
    v.setFloat64(75, t.totalBuyQty ?? 0, true);
    v.setFloat64(83, t.totalSellQty ?? 0, true);
    v.setBigInt64(91, p(t.open), true);
    v.setBigInt64(99, p(t.high), true);
    v.setBigInt64(107, p(t.low), true);
    v.setBigInt64(115, p(t.close), true);
  }
  if (t.mode === 3) {
    v.setBigInt64(123, BigInt(Math.floor(t.exchangeTimeMs / 1000)), true);
    const levels = [...(t.bids ?? []).map((l) => [1, l] as const), ...(t.asks ?? []).map((l) => [0, l] as const)].slice(0, 10);
    levels.forEach(([flag, l], i) => {
      const o = 147 + i * 20;
      v.setUint16(o, flag, true);
      v.setBigInt64(o + 2, BigInt(l.quantity), true);
      v.setBigInt64(o + 10, p(l.price), true);
      v.setUint16(o + 18, l.orders, true);
    });
    v.setBigInt64(347, p(t.upperCircuit), true);
    v.setBigInt64(355, p(t.lowerCircuit), true);
    v.setBigInt64(363, p(t.week52High), true);
    v.setBigInt64(371, p(t.week52Low), true);
  }
  return b;
}
