/**
 * Technical indicators — pure functions over candles, for INFORMATIONAL display only.
 * Nothing in the platform places orders from these values.
 *
 * Every function returns an array aligned 1:1 with the input; positions without enough history
 * are `null` (never padded with invented values).
 */
import type { Candle } from './market.js';

type Series = Array<number | null>;

export function sma(values: number[], period: number): Series {
  const out: Series = new Array(values.length).fill(null);
  if (period < 1) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]!;
    if (i >= period) sum -= values[i - period]!;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/** EMA seeded with the SMA of the first `period` values. */
export function ema(values: number[], period: number): Series {
  const out: Series = new Array(values.length).fill(null);
  if (period < 1 || values.length < period) return out;
  const k = 2 / (period + 1);
  let prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i]! * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/** EMA over a series that may begin with nulls. */
function emaSparse(values: Series, period: number): Series {
  const first = values.findIndex((v) => v != null);
  const out: Series = new Array(values.length).fill(null);
  if (first < 0) return out;
  const tail = ema(values.slice(first) as number[], period);
  for (let i = 0; i < tail.length; i++) out[first + i] = tail[i]!;
  return out;
}

/** Wilder's RSI. */
export function rsi(closes: number[], period = 14): Series {
  const out: Series = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (d >= 0) gain += d;
    else loss -= d;
  }
  let avgG = gain / period;
  let avgL = loss / period;
  out[period] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i]! - closes[i - 1]!;
    avgG = (avgG * (period - 1) + Math.max(d, 0)) / period;
    avgL = (avgL * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  }
  return out;
}

export function macd(closes: number[], fast = 12, slow = 26, signal = 9): { macd: Series; signal: Series; histogram: Series } {
  const f = ema(closes, fast);
  const s = ema(closes, slow);
  const line: Series = closes.map((_, i) => (f[i] != null && s[i] != null ? f[i]! - s[i]! : null));
  const sig = emaSparse(line, signal);
  const hist: Series = line.map((v, i) => (v != null && sig[i] != null ? v - sig[i]! : null));
  return { macd: line, signal: sig, histogram: hist };
}

export function bollinger(closes: number[], period = 20, mult = 2): { middle: Series; upper: Series; lower: Series } {
  const mid = sma(closes, period);
  const upper: Series = new Array(closes.length).fill(null);
  const lower: Series = new Array(closes.length).fill(null);
  for (let i = period - 1; i < closes.length; i++) {
    const m = mid[i]!;
    let v = 0;
    for (let j = i - period + 1; j <= i; j++) v += (closes[j]! - m) ** 2;
    const sd = Math.sqrt(v / period);
    upper[i] = m + mult * sd;
    lower[i] = m - mult * sd;
  }
  return { middle: mid, upper, lower };
}

export function trueRange(c: Candle[]): number[] {
  return c.map((b, i) => (i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - c[i - 1]!.close), Math.abs(b.low - c[i - 1]!.close))));
}

/** Wilder's ATR. */
export function atr(c: Candle[], period = 14): Series {
  const tr = trueRange(c);
  const out: Series = new Array(c.length).fill(null);
  if (c.length < period) return out;
  let prev = tr.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = prev;
  for (let i = period; i < c.length; i++) {
    prev = (prev * (period - 1) + tr[i]!) / period;
    out[i] = prev;
  }
  return out;
}

/**
 * VWAP from candles: typical price × volume, cumulative. With `anchor: 'session'` the sum resets at
 * each IST trading day (intraday charts); with 'none' it is cumulative over the whole series.
 */
export function vwap(c: Candle[], anchor: 'session' | 'none' = 'session'): Series {
  const out: Series = new Array(c.length).fill(null);
  let pv = 0;
  let vol = 0;
  let day = '';
  for (let i = 0; i < c.length; i++) {
    const b = c[i]!;
    const d = new Date((b.time + 19_800) * 1000).toISOString().slice(0, 10);
    if (anchor === 'session' && d !== day) {
      pv = 0;
      vol = 0;
      day = d;
    }
    pv += ((b.high + b.low + b.close) / 3) * b.volume;
    vol += b.volume;
    out[i] = vol > 0 ? pv / vol : null;
  }
  return out;
}

/** Supertrend (ATR-based). `direction` 1 = up-trend, -1 = down-trend. */
export function supertrend(c: Candle[], period = 10, mult = 3): { value: Series; direction: Array<1 | -1 | null> } {
  const a = atr(c, period);
  const value: Series = new Array(c.length).fill(null);
  const direction: Array<1 | -1 | null> = new Array(c.length).fill(null);
  let upper = 0;
  let lower = 0;
  let dir: 1 | -1 = 1;
  let started = false;
  for (let i = 0; i < c.length; i++) {
    if (a[i] == null) continue;
    const b = c[i]!;
    const hl2 = (b.high + b.low) / 2;
    const bu = hl2 + mult * a[i]!;
    const bl = hl2 - mult * a[i]!;
    if (!started) {
      upper = bu;
      lower = bl;
      dir = b.close >= hl2 ? 1 : -1;
      started = true;
    } else {
      const pc = c[i - 1]!.close;
      upper = bu < upper || pc > upper ? bu : upper;
      lower = bl > lower || pc < lower ? bl : lower;
      if (dir === 1 && b.close < lower) dir = -1;
      else if (dir === -1 && b.close > upper) dir = 1;
    }
    value[i] = dir === 1 ? lower : upper;
    direction[i] = dir;
  }
  return { value, direction };
}

export interface IndicatorParams {
  sma: { period: number };
  ema: { period: number };
  rsi: { period: number };
  macd: { fast: number; slow: number; signal: number };
  bb: { period: number; mult: number };
  supertrend: { period: number; mult: number };
  atr: { period: number };
  volume: { maPeriod: number };
}

export const DEFAULT_INDICATOR_PARAMS: IndicatorParams = {
  sma: { period: 20 },
  ema: { period: 50 },
  rsi: { period: 14 },
  macd: { fast: 12, slow: 26, signal: 9 },
  bb: { period: 20, mult: 2 },
  supertrend: { period: 10, mult: 3 },
  atr: { period: 14 },
  volume: { maPeriod: 20 },
};

export const lastValue = (s: Series): number | null => {
  for (let i = s.length - 1; i >= 0; i--) if (s[i] != null) return s[i]!;
  return null;
};
