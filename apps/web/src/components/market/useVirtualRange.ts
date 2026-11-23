import { useEffect, useState, type RefObject } from 'react';

/**
 * Minimal fixed-row-height virtualizer (TanStack-Virtual-equivalent for this table): only rows in
 * the viewport (+ `overscan` rows on each side) are mounted. Scroll/resize are rAF-coalesced.
 */
export interface VirtualRange {
  /** First/last row index that is mounted (including overscan). */
  start: number;
  end: number;
  /** First/last row index that is actually visible — only these get live quotes. */
  visibleStart: number;
  visibleEnd: number;
  totalHeight: number;
}

export function computeRange(scrollTop: number, viewport: number, count: number, rowHeight: number, overscan: number): VirtualRange {
  if (count <= 0 || viewport <= 0) return { start: 0, end: -1, visibleStart: 0, visibleEnd: -1, totalHeight: Math.max(0, count) * rowHeight };
  const visibleStart = Math.min(count - 1, Math.max(0, Math.floor(scrollTop / rowHeight)));
  const visibleEnd = Math.min(count - 1, Math.floor((scrollTop + viewport - 1) / rowHeight));
  return { start: Math.max(0, visibleStart - overscan), end: Math.min(count - 1, visibleEnd + overscan), visibleStart, visibleEnd, totalHeight: count * rowHeight };
}

export function useVirtualRange(ref: RefObject<HTMLElement>, count: number, rowHeight: number, overscan: number): VirtualRange {
  const [view, setView] = useState({ top: 0, height: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let raf = 0;
    const read = () => {
      raf = 0;
      setView((v) => (v.top === el.scrollTop && v.height === el.clientHeight ? v : { top: el.scrollTop, height: el.clientHeight }));
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(read);
    };
    read();
    el.addEventListener('scroll', onScroll, { passive: true });
    const ro = new ResizeObserver(onScroll);
    ro.observe(el);
    return () => {
      el.removeEventListener('scroll', onScroll);
      ro.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [ref]);
  return computeRange(view.top, view.height, count, rowHeight, overscan);
}
