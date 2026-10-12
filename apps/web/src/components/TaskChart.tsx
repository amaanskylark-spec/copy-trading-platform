import { useEffect, useRef } from 'react';
import { createChart, type IChartApi, type ISeriesApi, type UTCTimestamp } from 'lightweight-charts';
import type { Task } from '../lib/types';

const IST_OFFSET = 5.5 * 3600; // lightweight-charts renders UTC; shift so the axis reads IST.
const BUCKET = 600;

/** Child copy tasks per 10 minutes (today), stacked as filled vs other outcomes. */
export function TaskChart({ tasks }: { tasks: Task[] }) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const okSeries = useRef<ISeriesApi<'Histogram'> | null>(null);
  const badSeries = useRef<ISeriesApi<'Histogram'> | null>(null);

  useEffect(() => {
    if (!el.current) return;
    const c = createChart(el.current, {
      height: 180,
      layout: { background: { color: 'transparent' }, textColor: '#94a3b8', fontSize: 11 },
      grid: { vertLines: { color: 'rgba(42,52,69,0.35)' }, horzLines: { color: 'rgba(42,52,69,0.35)' } },
      rightPriceScale: { borderColor: '#1f2735' },
      timeScale: { borderColor: '#1f2735', timeVisible: true, secondsVisible: false, barSpacing: 14, rightOffset: 4 },
      handleScroll: false,
      handleScale: false,
      autoSize: true,
    });
    okSeries.current = c.addHistogramSeries({ color: 'rgba(16,185,129,0.85)', priceFormat: { type: 'volume' } });
    badSeries.current = c.addHistogramSeries({ color: 'rgba(244,63,94,0.85)', priceFormat: { type: 'volume' } });
    chart.current = c;
    return () => {
      c.remove();
      chart.current = null;
    };
  }, []);

  useEffect(() => {
    if (!okSeries.current || !badSeries.current) return;
    const total = new Map<number, number>();
    const bad = new Map<number, number>();
    for (const t of tasks) {
      const ts = Math.floor(new Date(t.createdAt).getTime() / 1000 / BUCKET) * BUCKET + IST_OFFSET;
      total.set(ts, (total.get(ts) ?? 0) + 1);
      if (['REJECTED', 'FAILED', 'UNKNOWN', 'BLOCKED'].includes(t.status)) bad.set(ts, (bad.get(ts) ?? 0) + 1);
    }
    const keys = [...total.keys()].sort((a, b) => a - b);
    // Total bar in green, problem count overlaid in red.
    okSeries.current.setData(keys.map((k) => ({ time: k as UTCTimestamp, value: total.get(k)! })));
    badSeries.current.setData(keys.map((k) => ({ time: k as UTCTimestamp, value: bad.get(k) ?? 0 })));
    // Few buckets: keep fixed bar width instead of stretching one bar across the panel.
    if (keys.length > 40) chart.current?.timeScale().fitContent();
    else chart.current?.timeScale().scrollToRealTime();
  }, [tasks]);

  return <div ref={el} className="h-[180px] w-full" />;
}
