/**
 * Market-data module — pure logic: Angel WS binary parser, RSS parsing/dedupe, alert evaluation,
 * indicators, market calendar/freshness and the worker's latest-value quote store.
 * No network, no live data.
 */
import { describe, expect, it } from 'vitest';
import { alertDedupeKey, encodeAngelTick, evaluateAlert, exchangeSubject, parseAngelTick, parseFeed, type AlertRule } from '@ct/market-data';
import { atr, bollinger, ema, freshnessOf, lastValue, macd, marketStatus, pctChange, rsi, sma, supertrend, vwap, type Candle } from '@ct/shared';
import { QuoteStore } from '../../apps/worker/src/market/quote-store';

// 2026-11-16 is a Monday (regular NSE trading day).
const IST = (hhmm: string, date = '2026-11-16') => new Date(`${date}T${hhmm}:00+05:30`);

describe('Angel SmartAPI WebSocket 2.0 parser', () => {
  const ts = IST('10:30').getTime();

  it('decodes an LTP packet (little-endian, paise → rupees, NUL-terminated token)', () => {
    const p = parseAngelTick(encodeAngelTick({ mode: 1, exchangeType: 1, token: '2885', exchangeTimeMs: ts, ltp: 2501.35, sequence: 42 }))!;
    expect(p).toMatchObject({ exchange: 'NSE', token: '2885', ltp: 2501.35, sequence: 42, fields: 'LTP', open: null, volume: null });
    expect(p.exchangeTime?.getTime()).toBe(ts);
  });

  it('decodes QUOTE fields', () => {
    const p = parseAngelTick(encodeAngelTick({ mode: 2, exchangeType: 3, token: '99919000', exchangeTimeMs: ts, ltp: 81234.5, open: 81000, high: 81400.25, low: 80900, close: 80950, volume: 1234567, avgPrice: 81111.11, totalBuyQty: 1000, totalSellQty: 2000 }))!;
    expect(p).toMatchObject({ exchange: 'BSE', token: '99919000', fields: 'QUOTE', open: 81000, high: 81400.25, low: 80900, prevClose: 80950, volume: 1234567, avgPrice: 81111.11, totalBuyQty: 1000, totalSellQty: 2000 });
  });

  it('decodes SNAP depth, circuits and 52-week range; bids sorted high→low, asks low→high', () => {
    const p = parseAngelTick(
      encodeAngelTick({
        mode: 3,
        exchangeType: 1,
        token: '11536',
        exchangeTimeMs: ts,
        ltp: 4000,
        open: 3990,
        high: 4010,
        low: 3980,
        close: 3995,
        volume: 10,
        bids: [
          { price: 3999.5, quantity: 10, orders: 2 },
          { price: 3999.9, quantity: 5, orders: 1 },
        ],
        asks: [
          { price: 4000.5, quantity: 7, orders: 3 },
          { price: 4000.1, quantity: 4, orders: 1 },
        ],
        upperCircuit: 4394.5,
        lowerCircuit: 3595.5,
        week52High: 4592.25,
        week52Low: 3056,
      }),
    )!;
    expect(p.fields).toBe('FULL');
    expect(p.depth!.buy.map((l) => l.price)).toEqual([3999.9, 3999.5]);
    expect(p.depth!.sell.map((l) => l.price)).toEqual([4000.1, 4000.5]);
    expect(p).toMatchObject({ upperCircuit: 4394.5, lowerCircuit: 3595.5, week52High: 4592.25, week52Low: 3056 });
  });

  it('rejects truncated packets instead of guessing', () => {
    expect(parseAngelTick(new Uint8Array(20))).toBeNull();
  });
});

describe('RSS headline parsing', () => {
  const now = new Date('2026-11-16T10:00:00Z');
  const publisher = `<?xml version="1.0"?><rss><channel>
    <item><title><![CDATA[Sensex jumps 500 pts &amp; Nifty tops 25,000]]></title><link>https://example.com/a?x=1</link>
      <description><![CDATA[<p>Markets <b>rallied</b> today</p>]]></description><pubDate>Mon, 16 Nov 2026 14:30:00 +0530</pubDate></item>
    <item><title>No link item</title></item>
    <item><title>Future-dated</title><link>https://example.com/f</link><pubDate>Mon, 16 Nov 2027 14:30:00 +0530</pubDate></item>
  </channel></rss>`;

  it('extracts headline, link, plain-text summary and date; skips items without a link', () => {
    const items = parseFeed(publisher, now);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ title: 'Sensex jumps 500 pts & Nifty tops 25,000', url: 'https://example.com/a?x=1', summary: 'Markets rallied today' });
    expect(items[0]!.publishedAt.toISOString()).toBe('2026-11-16T09:00:00.000Z');
  });

  it('clamps future-dated items to now', () => {
    expect(parseFeed(publisher, now)[1]!.publishedAt.getTime()).toBe(now.getTime());
  });

  it('publisher identity ignores the publish time (edited timestamps never duplicate a story)', () => {
    const a = parseFeed(publisher, now)[0]!.hash;
    const b = parseFeed(publisher.replace('14:30:00 +0530', '15:45:00 +0530'), now)[0]!.hash;
    expect(a).toBe(b);
  });

  it('exchange feeds include publish time (NSE reuses one link and title across filings)', () => {
    const nse = (t: string) => `<rss><channel><item><title>ABC Limited</title><link>https://nsearchives.nseindia.com/x.pdf</link><description>ABC|SUBJECT: Outcome of Board Meeting</description><pubDate>16-Nov-2026 ${t}</pubDate></item></channel></rss>`;
    const a = parseFeed(nse('13:47:42'), now, { timeInIdentity: true })[0]!;
    const b = parseFeed(nse('14:02:10'), now, { timeInIdentity: true })[0]!;
    expect(a.hash).not.toBe(b.hash);
    expect(a.publishedAt.toISOString()).toBe('2026-11-16T08:17:42.000Z'); // NSE time is IST
    expect(exchangeSubject(a.summary)).toBe('Outcome of Board Meeting');
  });
});

describe('market alert evaluation', () => {
  const rule = (r: Partial<AlertRule>): AlertRule => ({ type: 'PRICE_ABOVE', threshold: 100, direction: 'EITHER', referenceLevel: null, referenceSession: null, symbol: 'ABC', ...r });
  const q = { ltp: 100, high: 101, low: 95, prevClose: 98, changePct: 2.04, volume: 5000 };
  const ctx = { sessionDate: '2026-11-16' };

  it('price above / below', () => {
    expect(evaluateAlert(rule({}), q, ctx).triggered).toBe(true);
    expect(evaluateAlert(rule({ threshold: 100.5 }), q, ctx).triggered).toBe(false);
    expect(evaluateAlert(rule({ type: 'PRICE_BELOW', threshold: 100 }), q, ctx).triggered).toBe(true);
    expect(evaluateAlert(rule({ type: 'PRICE_BELOW', threshold: 99 }), q, ctx).triggered).toBe(false);
  });

  it('% move honours direction', () => {
    expect(evaluateAlert(rule({ type: 'PERCENT_CHANGE', threshold: 2 }), q, ctx).triggered).toBe(true);
    expect(evaluateAlert(rule({ type: 'PERCENT_CHANGE', threshold: 2, direction: 'DOWN' }), q, ctx).triggered).toBe(false);
    expect(evaluateAlert(rule({ type: 'PERCENT_CHANGE', threshold: 2, direction: 'DOWN' }), { ...q, changePct: -2.5 }, ctx).triggered).toBe(true);
    expect(evaluateAlert(rule({ type: 'PERCENT_CHANGE', threshold: 1 }), { ...q, changePct: null }, ctx).triggered).toBe(false);
  });

  it('day-high breakout arms on the first evaluation of a session, then fires above the armed level', () => {
    const r = rule({ type: 'DAY_HIGH_BREAKOUT', threshold: 0 });
    const first = evaluateAlert(r, q, ctx);
    expect(first.triggered).toBe(false);
    expect(first.rearm).toEqual({ level: 101, session: '2026-11-16' });
    const armed = { ...r, referenceLevel: 101, referenceSession: '2026-11-16' };
    expect(evaluateAlert(armed, { ...q, ltp: 101 }, ctx).triggered).toBe(false);
    expect(evaluateAlert(armed, { ...q, ltp: 101.05, high: 101.05 }, ctx).triggered).toBe(true);
    // A new session re-arms instead of firing on yesterday's level.
    expect(evaluateAlert(armed, { ...q, ltp: 150, high: 150 }, { sessionDate: '2026-11-17' }).rearm?.session).toBe('2026-11-17');
  });

  it('day-low breakdown with a % buffer', () => {
    const armed = rule({ type: 'DAY_LOW_BREAKDOWN', threshold: 1, referenceLevel: 100, referenceSession: '2026-11-16' });
    expect(evaluateAlert(armed, { ...q, ltp: 99.5 }, ctx).triggered).toBe(false);
    expect(evaluateAlert(armed, { ...q, ltp: 98.9 }, ctx).triggered).toBe(true);
  });

  it('index level crossing needs two observations on either side', () => {
    const r = rule({ type: 'INDEX_LEVEL_CROSS', threshold: 25000 });
    expect(evaluateAlert(r, { ...q, ltp: 25010 }, { ...ctx, prevLtp: null }).triggered).toBe(false);
    expect(evaluateAlert(r, { ...q, ltp: 25010 }, { ...ctx, prevLtp: 24990 }).triggered).toBe(true);
    expect(evaluateAlert(r, { ...q, ltp: 24990 }, { ...ctx, prevLtp: 25010 }).triggered).toBe(true);
    expect(evaluateAlert({ ...r, direction: 'UP' }, { ...q, ltp: 24990 }, { ...ctx, prevLtp: 25010 }).triggered).toBe(false);
  });

  it('volume threshold', () => {
    expect(evaluateAlert(rule({ type: 'VOLUME_ABOVE', threshold: 5000 }), q, ctx).triggered).toBe(true);
    expect(evaluateAlert(rule({ type: 'VOLUME_ABOVE', threshold: 5001 }), q, ctx).triggered).toBe(false);
  });

  it('dedupe key is stable and distinguishes rules', () => {
    const base = { userId: 'u', exchange: 'NSE', token: '1', type: 'PRICE_ABOVE', threshold: 100, direction: 'EITHER' };
    expect(alertDedupeKey(base)).toBe(alertDedupeKey({ ...base }));
    expect(alertDedupeKey(base)).not.toBe(alertDedupeKey({ ...base, threshold: 101 }));
    expect(alertDedupeKey(base)).not.toBe(alertDedupeKey({ ...base, userId: 'v' }));
  });
});

describe('technical indicators (informational)', () => {
  const closes = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.1, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.0, 46.03, 46.41, 46.22, 45.64];
  const candles: Candle[] = closes.map((c, i) => ({ time: 1_700_000_000 + i * 60, open: c - 0.1, high: c + 0.3, low: c - 0.3, close: c, volume: 1000 + i * 10 }));

  it('SMA / EMA warm-up and values', () => {
    const s = sma([1, 2, 3, 4, 5], 3);
    expect(s).toEqual([null, null, 2, 3, 4]);
    const e = ema([1, 2, 3, 4, 5], 3);
    expect(e[2]).toBeCloseTo(2);
    expect(e[4]).toBeCloseTo(4);
  });

  it('RSI (Wilder) matches the classic reference value', () => {
    const r = rsi(closes, 14);
    expect(r[13]).toBeNull();
    expect(r[14]).toBeCloseTo(70.46, 1);
    for (const v of r) if (v != null) expect(v).toBeGreaterThanOrEqual(0), expect(v).toBeLessThanOrEqual(100);
  });

  it('MACD, Bollinger, ATR, VWAP, Supertrend shapes and invariants', () => {
    const m = macd(closes, 3, 6, 3);
    expect(m.macd).toHaveLength(closes.length);
    const last = closes.length - 1;
    expect(m.histogram[last]).toBeCloseTo(m.macd[last]! - m.signal[last]!);
    const b = bollinger(closes, 10, 2);
    expect(b.upper[last]!).toBeGreaterThan(b.middle[last]!);
    expect(b.lower[last]!).toBeLessThan(b.middle[last]!);
    expect(lastValue(atr(candles, 5))!).toBeGreaterThan(0);
    const vw = lastValue(vwap(candles, 'none'))!;
    expect(vw).toBeGreaterThan(Math.min(...closes));
    expect(vw).toBeLessThan(Math.max(...closes) + 0.3);
    const st = supertrend(candles, 5, 2);
    expect(st.direction.filter((d) => d != null).length).toBeGreaterThan(0);
  });
});

describe('market calendar and freshness labels', () => {
  it('phases: pre-open, open, closed, weekend, NSE holiday', () => {
    expect(marketStatus(IST('09:05')).phase).toBe('PRE_OPEN');
    expect(marketStatus(IST('10:00')).isOpen).toBe(true);
    expect(marketStatus(IST('15:31')).phase).toBe('CLOSED');
    expect(marketStatus(IST('11:00', '2026-11-14')).phase).toBe('WEEKEND');
    const h = marketStatus(IST('11:00', '2026-11-24')); // Guru Nanak Jayanti
    expect(h.phase).toBe('HOLIDAY');
    expect(h.sessionDate).toBe('2026-11-23');
  });

  it('session date before pre-open points at the previous trading day', () => {
    expect(marketStatus(IST('08:00')).sessionDate).toBe('2026-11-13'); // Monday morning → Friday
  });

  it('LIVE vs STALE vs CACHED — never "live" when the market is closed', () => {
    const open = { isOpen: true, sessionDate: '2026-11-16' };
    const now = IST('10:00').getTime();
    expect(freshnessOf({ receivedAt: new Date(now - 2_000), source: 'STREAM', sessionDate: '2026-11-16' }, open, { now })).toBe('LIVE');
    expect(freshnessOf({ receivedAt: new Date(now - 10 * 60_000), source: 'STREAM', sessionDate: '2026-11-16' }, open, { now })).toBe('STALE');
    expect(freshnessOf({ receivedAt: new Date(now - 2_000), source: 'REST', sessionDate: '2026-11-13' }, open, { now })).toBe('STALE');
    expect(freshnessOf({ receivedAt: new Date(now - 2_000), source: 'STREAM', sessionDate: '2026-11-16' }, { isOpen: false, sessionDate: '2026-11-16' }, { now })).toBe('CACHED');
  });

  it('pctChange handles missing previous close', () => {
    expect(pctChange(110, 100)).toBeCloseTo(10);
    expect(pctChange(110, null)).toBeNull();
    expect(pctChange(110, 0)).toBeNull();
  });
});

describe('worker quote store (latest value only)', () => {
  const meta = () => ({ symbol: 'ABC', kind: 'STOCK' as const });
  const base = { exchange: 'NSE', token: '1', exchangeTime: IST('10:00'), open: null, high: null, low: null, prevClose: null, volume: null, avgPrice: null, totalBuyQty: null, totalSellQty: null, week52High: null, week52Low: null, upperCircuit: null, lowerCircuit: null, depth: null, fields: 'LTP' as const };

  it('merges partial updates without erasing fields and recomputes change', () => {
    const s = new QuoteStore(meta);
    s.apply({ ...base, ltp: 100, prevClose: 95, week52High: 120, high: 101, low: 99, volume: 10, avgPrice: 100, fields: 'FULL' }, 'REST', IST('10:00'));
    const r = s.apply({ ...base, exchangeTime: new Date(IST('10:00').getTime() + 5000), ltp: 102 }, 'STREAM', IST('10:00'))!;
    expect(r).toMatchObject({ ltp: 102, prevClose: 95, week52High: 120, high: 102, source: 'STREAM', symbol: 'ABC' });
    expect(r.change).toBeCloseTo(7);
    expect(r.changePct).toBeCloseTo((7 / 95) * 100);
    expect(r.tradedValue).toBe(1000);
  });

  it('ignores older data except to fill gaps', () => {
    const s = new QuoteStore(meta);
    s.apply({ ...base, exchangeTime: IST('10:05'), ltp: 105 }, 'STREAM', IST('10:05'));
    const r = s.apply({ ...base, exchangeTime: IST('10:00'), ltp: 100, prevClose: 95 }, 'REST', IST('10:05'))!;
    expect(r.ltp).toBe(105);
    expect(r.prevClose).toBe(95);
  });

  it('resets session fields on a new trading day', () => {
    const s = new QuoteStore(meta);
    s.apply({ ...base, ltp: 100, high: 110, low: 90, volume: 1000, prevClose: 95, fields: 'QUOTE' }, 'STREAM', IST('15:00'));
    const r = s.apply({ ...base, exchangeTime: IST('09:16', '2026-11-17'), ltp: 101 }, 'STREAM', IST('09:16', '2026-11-17'))!;
    expect(r).toMatchObject({ sessionDate: '2026-11-17', high: null, low: null, volume: null, prevClose: null, change: null });
  });

  it('rejects non-positive prices and chunks NOTIFY payloads under the limit', () => {
    const s = new QuoteStore(meta);
    expect(s.apply({ ...base, ltp: 0 }, 'STREAM')).toBeNull();
    for (let i = 0; i < 300; i++) s.apply({ ...base, token: String(i), ltp: 100 + i, prevClose: 99, volume: 123456789 }, 'STREAM');
    const chunks = s.drainNotifyChunks();
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(Buffer.byteLength(c)).toBeLessThan(8000);
    expect(chunks.flatMap((c) => (JSON.parse(c) as { t: unknown[] }).t)).toHaveLength(300);
    expect(s.drainNotifyChunks()).toEqual([]);
  });
});
