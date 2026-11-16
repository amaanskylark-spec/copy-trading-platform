import { useEffect, useMemo, useRef, useState } from 'react';
import { createChart, CrosshairMode, LineStyle, type IChartApi, type ISeriesApi, type LogicalRange, type Time, type UTCTimestamp } from 'lightweight-charts';
import { atr, bollinger, CHART_RANGES, DEFAULT_INDICATOR_PARAMS, ema, lastValue, macd, rsi, sma, supertrend, vwap, type Candle, type ChartRange, type IndicatorParams } from '@ct/shared';
import { api, type ApiError, toApiError } from '../../lib/api';
import { fmtCompact, fmtPx } from '../../lib/format';
import { Badge, Button, Callout, cx, Spinner } from '../ui';
import { Stamp } from './MarketUI';

const IST = 19_800; // lightweight-charts renders UTC; shift so the axis reads IST

export interface HistoryResponse {
  candles: Candle[];
  interval: string;
  range: ChartRange;
  fetchedAt: string;
  cached: boolean;
  stale?: boolean;
  warning?: string;
  source: string;
}

type Overlay = 'sma' | 'ema' | 'bb' | 'vwap' | 'supertrend';
type Osc = 'none' | 'rsi' | 'macd' | 'atr';

const OVERLAY_COLORS: Record<Overlay, string> = { sma: '#f59e0b', ema: '#38bdf8', bb: '#a78bfa', vwap: '#f472b6', supertrend: '#22c55e' };

const t = (c: Candle) => (c.time + IST) as UTCTimestamp;

export function PriceChart({ endpoint, liveLtp, height = 380, defaultRange = '1D', isOpen, title }: { endpoint: string; liveLtp?: number | null; height?: number; defaultRange?: ChartRange; isOpen?: boolean; title?: string }) {
  const [range, setRange] = useState<ChartRange>(defaultRange);
  const [style, setStyle] = useState<'candle' | 'line'>('candle');
  const [data, setData] = useState<HistoryResponse | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(true);
  const [overlays, setOverlays] = useState<Record<Overlay, boolean>>({ sma: false, ema: false, bb: false, vwap: false, supertrend: false });
  const [osc, setOsc] = useState<Osc>('none');
  const [showVolume, setShowVolume] = useState(true);
  const [params, setParams] = useState<IndicatorParams>(DEFAULT_INDICATOR_PARAMS);
  const [showSettings, setShowSettings] = useState(false);
  const [legend, setLegend] = useState<Candle | null>(null);

  const el = useRef<HTMLDivElement>(null);
  const oscEl = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const oscChart = useRef<IChartApi | null>(null);
  const main = useRef<ISeriesApi<'Candlestick'> | ISeriesApi<'Line'> | null>(null);
  const vol = useRef<ISeriesApi<'Histogram'> | null>(null);
  const overlaySeries = useRef<Array<ISeriesApi<'Line'>>>([]);
  const oscSeries = useRef<Array<ISeriesApi<'Line'> | ISeriesApi<'Histogram'>>>([]);

  // ── Fetch candles ──
  useEffect(() => {
    let live = true;
    const load = async (initial: boolean) => {
      if (initial) setLoading(true);
      try {
        const r = await api.get<HistoryResponse>(endpoint, { range });
        if (live) {
          setData(r);
          setError(null);
        }
      } catch (e) {
        if (live) setError(toApiError(e));
      } finally {
        if (live) setLoading(false);
      }
    };
    void load(true);
    // Intraday ranges refresh while the market is open (history endpoint is cached server-side).
    const iv = isOpen && (range === '1D' || range === '5D') ? setInterval(() => void load(false), 60_000) : null;
    return () => {
      live = false;
      if (iv) clearInterval(iv);
    };
  }, [endpoint, range, isOpen]);

  const candles = data?.candles ?? [];
  const closes = useMemo(() => candles.map((c) => c.close), [candles]);

  // ── Create charts ──
  useEffect(() => {
    if (!el.current) return;
    const opts = {
      layout: { background: { color: 'transparent' }, textColor: '#94a3b8', fontSize: 11 },
      grid: { vertLines: { color: 'rgba(42,52,69,0.35)' }, horzLines: { color: 'rgba(42,52,69,0.35)' } },
      rightPriceScale: { borderColor: '#1f2735' },
      timeScale: { borderColor: '#1f2735', timeVisible: true, secondsVisible: false, rightOffset: 4 },
      crosshair: { mode: CrosshairMode.Normal },
      autoSize: true,
    } as const;
    const c = createChart(el.current, { ...opts, height });
    chart.current = c;
    c.subscribeCrosshairMove((p) => {
      const s = main.current;
      if (!s || !p.time) return setLegend(null);
      const d = p.seriesData.get(s) as { open?: number; high?: number; low?: number; close?: number; value?: number } | undefined;
      const v = vol.current ? (p.seriesData.get(vol.current) as { value?: number } | undefined) : undefined;
      if (!d) return setLegend(null);
      const close = d.close ?? d.value ?? 0;
      setLegend({ time: (p.time as number) - IST, open: d.open ?? close, high: d.high ?? close, low: d.low ?? close, close, volume: v?.value ?? 0 });
    });
    return () => {
      c.remove();
      chart.current = null;
      main.current = null;
      vol.current = null;
      overlaySeries.current = [];
    };
  }, [height]);

  useEffect(() => {
    if (osc === 'none' || !oscEl.current) return;
    const c = createChart(oscEl.current, {
      layout: { background: { color: 'transparent' }, textColor: '#94a3b8', fontSize: 10 },
      grid: { vertLines: { color: 'rgba(42,52,69,0.25)' }, horzLines: { color: 'rgba(42,52,69,0.25)' } },
      rightPriceScale: { borderColor: '#1f2735' },
      timeScale: { borderColor: '#1f2735', timeVisible: true, secondsVisible: false, rightOffset: 4 },
      height: 130,
      autoSize: true,
    });
    oscChart.current = c;
    const sync = (r: LogicalRange | null) => r && c.timeScale().setVisibleLogicalRange(r);
    chart.current?.timeScale().subscribeVisibleLogicalRangeChange(sync);
    return () => {
      chart.current?.timeScale().unsubscribeVisibleLogicalRangeChange(sync);
      c.remove();
      oscChart.current = null;
      oscSeries.current = [];
    };
  }, [osc]);

  // ── Main series + volume ──
  useEffect(() => {
    const c = chart.current;
    if (!c) return;
    if (main.current) c.removeSeries(main.current);
    if (vol.current) c.removeSeries(vol.current);
    vol.current = null;
    if (style === 'candle') {
      const s = c.addCandlestickSeries({ upColor: '#10b981', downColor: '#f43f5e', borderVisible: false, wickUpColor: '#10b981', wickDownColor: '#f43f5e' });
      s.setData(candles.map((k) => ({ time: t(k), open: k.open, high: k.high, low: k.low, close: k.close })));
      main.current = s;
    } else {
      const s = c.addLineSeries({ color: '#38bdf8', lineWidth: 2 });
      s.setData(candles.map((k) => ({ time: t(k), value: k.close })));
      main.current = s;
    }
    const hasVolume = candles.some((k) => k.volume > 0);
    if (showVolume && hasVolume) {
      const v = c.addHistogramSeries({ priceFormat: { type: 'volume' }, priceScaleId: 'vol' });
      c.priceScale('vol').applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
      v.setData(candles.map((k) => ({ time: t(k), value: k.volume, color: k.close >= k.open ? 'rgba(16,185,129,0.35)' : 'rgba(244,63,94,0.35)' })));
      vol.current = v;
    }
    c.timeScale().fitContent();
  }, [candles, style, showVolume]);

  // ── Overlays ──
  useEffect(() => {
    const c = chart.current;
    if (!c) return;
    overlaySeries.current.forEach((s) => c.removeSeries(s));
    overlaySeries.current = [];
    if (!candles.length) return;
    const line = (vals: Array<number | null>, color: string, dashed = false) => {
      const s = c.addLineSeries({ color, lineWidth: 1, lineStyle: dashed ? LineStyle.Dashed : LineStyle.Solid, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
      s.setData(candles.flatMap((k, i) => (vals[i] != null ? [{ time: t(k), value: vals[i]! }] : [])));
      overlaySeries.current.push(s);
    };
    if (overlays.sma) line(sma(closes, params.sma.period), OVERLAY_COLORS.sma);
    if (overlays.ema) line(ema(closes, params.ema.period), OVERLAY_COLORS.ema);
    if (overlays.bb) {
      const b = bollinger(closes, params.bb.period, params.bb.mult);
      line(b.upper, OVERLAY_COLORS.bb, true);
      line(b.middle, OVERLAY_COLORS.bb);
      line(b.lower, OVERLAY_COLORS.bb, true);
    }
    if (overlays.vwap && candles.some((k) => k.volume > 0)) line(vwap(candles, data?.interval === 'ONE_DAY' ? 'none' : 'session'), OVERLAY_COLORS.vwap);
    if (overlays.supertrend) {
      const st = supertrend(candles, params.supertrend.period, params.supertrend.mult);
      line(st.value.map((v, i) => (st.direction[i] === 1 ? v : null)), '#22c55e');
      line(st.value.map((v, i) => (st.direction[i] === -1 ? v : null)), '#f43f5e');
    }
  }, [candles, closes, overlays, params, data?.interval]);

  // ── Oscillator pane ──
  useEffect(() => {
    const c = oscChart.current;
    if (!c) return;
    oscSeries.current.forEach((s) => c.removeSeries(s));
    oscSeries.current = [];
    if (!candles.length || osc === 'none') return;
    const line = (vals: Array<number | null>, color: string) => {
      const s = c.addLineSeries({ color, lineWidth: 1, priceLineVisible: false });
      s.setData(candles.flatMap((k, i) => (vals[i] != null ? [{ time: t(k), value: vals[i]! }] : [])));
      oscSeries.current.push(s);
      return s;
    };
    if (osc === 'rsi') {
      const s = line(rsi(closes, params.rsi.period), '#eab308');
      s.createPriceLine({ price: 70, color: 'rgba(244,63,94,0.5)', lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: false, title: '' });
      s.createPriceLine({ price: 30, color: 'rgba(16,185,129,0.5)', lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: false, title: '' });
    } else if (osc === 'macd') {
      const m = macd(closes, params.macd.fast, params.macd.slow, params.macd.signal);
      const h = c.addHistogramSeries({ priceLineVisible: false });
      h.setData(candles.flatMap((k, i) => (m.histogram[i] != null ? [{ time: t(k), value: m.histogram[i]!, color: m.histogram[i]! >= 0 ? 'rgba(16,185,129,0.5)' : 'rgba(244,63,94,0.5)' }] : [])));
      oscSeries.current.push(h);
      line(m.macd, '#38bdf8');
      line(m.signal, '#f59e0b');
    } else if (osc === 'atr') line(atr(candles, params.atr.period), '#a78bfa');
    const r = chart.current?.timeScale().getVisibleLogicalRange();
    if (r) c.timeScale().setVisibleLogicalRange(r);
  }, [candles, closes, osc, params]);

  // ── Live price on the last bar (intraday) ──
  useEffect(() => {
    const s = main.current;
    const last = candles[candles.length - 1];
    if (!s || !last || liveLtp == null || !isOpen || data?.interval === 'ONE_DAY') return;
    const bar = { ...last, close: liveLtp, high: Math.max(last.high, liveLtp), low: Math.min(last.low, liveLtp) };
    if (style === 'candle') (s as ISeriesApi<'Candlestick'>).update({ time: t(bar), open: bar.open, high: bar.high, low: bar.low, close: bar.close });
    else (s as ISeriesApi<'Line'>).update({ time: t(bar), value: bar.close });
  }, [liveLtp, candles, style, isOpen, data?.interval]);

  const lastBar = legend ?? candles[candles.length - 1] ?? null;
  const values = useMemo(() => {
    if (!candles.length) return [];
    const out: Array<[string, string]> = [];
    if (overlays.sma) out.push([`SMA ${params.sma.period}`, fmtPx(lastValue(sma(closes, params.sma.period)))]);
    if (overlays.ema) out.push([`EMA ${params.ema.period}`, fmtPx(lastValue(ema(closes, params.ema.period)))]);
    if (overlays.bb) {
      const b = bollinger(closes, params.bb.period, params.bb.mult);
      out.push([`BB ${params.bb.period},${params.bb.mult}`, `${fmtPx(lastValue(b.lower))} – ${fmtPx(lastValue(b.upper))}`]);
    }
    if (overlays.vwap && candles.some((k) => k.volume > 0)) out.push(['VWAP', fmtPx(lastValue(vwap(candles, data?.interval === 'ONE_DAY' ? 'none' : 'session')))]);
    if (overlays.supertrend) {
      const st = supertrend(candles, params.supertrend.period, params.supertrend.mult);
      const d = st.direction[st.direction.length - 1];
      out.push([`Supertrend ${params.supertrend.period},${params.supertrend.mult}`, `${fmtPx(lastValue(st.value))} ${d === 1 ? '(up)' : d === -1 ? '(down)' : ''}`]);
    }
    if (osc === 'rsi') out.push([`RSI ${params.rsi.period}`, fmtPx(lastValue(rsi(closes, params.rsi.period)))]);
    if (osc === 'macd') {
      const m = macd(closes, params.macd.fast, params.macd.slow, params.macd.signal);
      out.push([`MACD ${params.macd.fast},${params.macd.slow},${params.macd.signal}`, `${fmtPx(lastValue(m.macd))} / sig ${fmtPx(lastValue(m.signal))}`]);
    }
    if (osc === 'atr') out.push([`ATR ${params.atr.period}`, fmtPx(lastValue(atr(candles, params.atr.period)))]);
    if (showVolume && candles.some((k) => k.volume > 0)) out.push([`Vol MA ${params.volume.maPeriod}`, fmtCompact(lastValue(sma(candles.map((k) => k.volume), params.volume.maPeriod)))]);
    return out;
  }, [candles, closes, overlays, osc, params, showVolume, data?.interval]);

  const setP = <K extends keyof IndicatorParams>(k: K, field: keyof IndicatorParams[K], v: number) => setParams((p) => ({ ...p, [k]: { ...p[k], [field]: v } }));

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        {title && <span className="mr-2 text-sm font-semibold text-white">{title}</span>}
        <div className="inline-flex rounded-lg border border-ink-600 p-0.5" role="group" aria-label="Range">
          {CHART_RANGES.map((r) => (
            <button key={r} onClick={() => setRange(r)} className={cx('rounded-md px-2 py-1 text-xs', r === range ? 'bg-ink-600 text-white' : 'text-slate-400 hover:text-white')}>
              {r}
            </button>
          ))}
        </div>
        <div className="inline-flex rounded-lg border border-ink-600 p-0.5" role="group" aria-label="Chart type">
          {(['candle', 'line'] as const).map((s) => (
            <button key={s} onClick={() => setStyle(s)} className={cx('rounded-md px-2 py-1 text-xs capitalize', s === style ? 'bg-ink-600 text-white' : 'text-slate-400 hover:text-white')}>
              {s === 'candle' ? 'Candles' : 'Line'}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {(Object.keys(OVERLAY_COLORS) as Overlay[]).map((o) => (
            <button key={o} onClick={() => setOverlays((s) => ({ ...s, [o]: !s[o] }))} className={cx('rounded-md border px-1.5 py-0.5 text-[11px] uppercase', overlays[o] ? 'border-transparent text-ink-950' : 'border-ink-600 text-slate-400 hover:text-white')} style={overlays[o] ? { background: OVERLAY_COLORS[o] } : undefined}>
              {o === 'supertrend' ? 'ST' : o}
            </button>
          ))}
          <button onClick={() => setShowVolume((v) => !v)} className={cx('rounded-md border px-1.5 py-0.5 text-[11px] uppercase', showVolume ? 'border-slate-500 bg-ink-600 text-white' : 'border-ink-600 text-slate-400')}>
            Vol
          </button>
          <select value={osc} onChange={(e) => setOsc(e.target.value as Osc)} className="h-6 rounded-md border border-ink-600 bg-ink-800 px-1 text-[11px] text-slate-300" aria-label="Oscillator">
            <option value="none">No oscillator</option>
            <option value="rsi">RSI</option>
            <option value="macd">MACD</option>
            <option value="atr">ATR</option>
          </select>
          <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" onClick={() => setShowSettings((s) => !s)}>
            Parameters
          </Button>
        </div>
        {loading && <Spinner className="h-3.5 w-3.5 text-slate-400" />}
      </div>

      {showSettings && (
        <div className="mb-2 grid grid-cols-2 gap-2 rounded-lg border border-ink-700 bg-ink-850 p-2 text-[11px] text-slate-400 sm:grid-cols-4 lg:grid-cols-8">
          {(
            [
              ['SMA period', 'sma', 'period'],
              ['EMA period', 'ema', 'period'],
              ['RSI period', 'rsi', 'period'],
              ['MACD fast', 'macd', 'fast'],
              ['MACD slow', 'macd', 'slow'],
              ['MACD signal', 'macd', 'signal'],
              ['BB period', 'bb', 'period'],
              ['BB σ', 'bb', 'mult'],
              ['ST period', 'supertrend', 'period'],
              ['ST multiplier', 'supertrend', 'mult'],
              ['ATR period', 'atr', 'period'],
              ['Vol MA', 'volume', 'maPeriod'],
            ] as Array<[string, keyof IndicatorParams, string]>
          ).map(([label, k, f]) => (
            <label key={label} className="flex flex-col gap-0.5">
              {label}
              <input
                type="number"
                min={1}
                max={500}
                step={f === 'mult' ? 0.5 : 1}
                value={(params[k] as Record<string, number>)[f]}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (v > 0 && v <= 500) setP(k, f as never, v);
                }}
                className="h-7 rounded border border-ink-600 bg-ink-800 px-1.5 text-slate-200"
              />
            </label>
          ))}
        </div>
      )}

      <div className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] tabular-nums text-slate-400">
        {lastBar ? (
          <>
            <span>{new Date(lastBar.time * 1000).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: data?.interval === 'ONE_DAY' ? 'numeric' : undefined, hour: data?.interval === 'ONE_DAY' ? undefined : '2-digit', minute: data?.interval === 'ONE_DAY' ? undefined : '2-digit', hour12: false, timeZone: 'Asia/Kolkata' })}</span>
            <span>O <b className="text-slate-200">{fmtPx(lastBar.open)}</b></span>
            <span>H <b className="text-slate-200">{fmtPx(lastBar.high)}</b></span>
            <span>L <b className="text-slate-200">{fmtPx(lastBar.low)}</b></span>
            <span>C <b className={lastBar.close >= lastBar.open ? 'text-emerald-400' : 'text-rose-400'}>{fmtPx(lastBar.close)}</b></span>
            {lastBar.volume > 0 && <span>Vol <b className="text-slate-200">{fmtCompact(lastBar.volume)}</b></span>}
          </>
        ) : (
          <span>&nbsp;</span>
        )}
        {values.map(([k, v]) => (
          <span key={k}>
            {k} <b className="text-slate-200">{v}</b>
          </span>
        ))}
      </div>

      {error && !candles.length ? (
        <Callout tone={error.status === 503 ? 'info' : 'warn'} title="Chart unavailable" className="mb-2">
          {error.message}
        </Callout>
      ) : null}
      {data?.warning && <Callout tone="warn" className="mb-2">Showing cached candles: {data.warning}</Callout>}
      <div className="relative">
        <div ref={el} style={{ height }} className={cx(!candles.length && 'opacity-40')} />
        {!loading && !error && !candles.length && <div className="absolute inset-0 flex items-center justify-center text-sm text-slate-500">No candles returned for this range.</div>}
      </div>
      {osc !== 'none' && <div ref={oscEl} style={{ height: 130 }} className="mt-1 border-t border-ink-700" />}
      <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
        <Stamp at={data?.fetchedAt} label="Candles fetched" source={data ? `${data.source} · ${data.interval.replace(/_/g, ' ').toLowerCase()}${data.cached ? ' · cached' : ''}` : undefined} />
        <Badge tone="slate" title="Indicators are computed in your browser from the candles above. They are informational only and never place orders.">
          Indicators: informational only
        </Badge>
      </div>
    </div>
  );
}

export type { Time };
