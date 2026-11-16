import { useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { MarketQuote, MarketStatus } from '@ct/shared';
import type { IndexItem, StockRow } from '../../lib/market';
import { fmtCompact, fmtPx, fmtTime } from '../../lib/format';
import { cx, Table, Td, Th } from '../ui';
import { Change, Freshness, toneOf } from './MarketUI';

/** Overview card for an index (value, change, OHLC, prev close, updated, freshness). */
export function IndexCard({ item, status, active, onClick }: { item: IndexItem; status?: MarketStatus; active?: boolean; onClick?: () => void }) {
  const q = item.quote;
  const body = (
    <>
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">{item.shortName}</div>
          <div className={cx('mt-0.5 text-xl font-semibold tabular-nums', q ? toneOf(q.changePct) : 'text-slate-500')}>{q ? fmtPx(q.ltp) : '—'}</div>
        </div>
        <Freshness quote={q} status={status} compact />
      </div>
      <div className="mt-0.5 text-sm">{q ? <Change change={q.change} pct={q.changePct} /> : <span className="text-xs text-slate-500">No data received yet</span>}</div>
      <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-0.5 text-[11px] tabular-nums text-slate-400">
        <dt>Open</dt>
        <dd className="text-right text-slate-300">{fmtPx(q?.open)}</dd>
        <dt>High</dt>
        <dd className="text-right text-slate-300">{fmtPx(q?.high)}</dd>
        <dt>Low</dt>
        <dd className="text-right text-slate-300">{fmtPx(q?.low)}</dd>
        <dt>Prev close</dt>
        <dd className="text-right text-slate-300">{fmtPx(q?.prevClose)}</dd>
      </dl>
      <div className="mt-1.5 text-[10px] text-slate-500">Updated {q ? fmtTime(q.receivedAt, true) : '—'} IST</div>
    </>
  );
  const cls = cx('block rounded-xl border bg-ink-900 p-3 text-left shadow-panel transition-colors', active ? 'border-emerald-500/60' : 'border-ink-700 hover:border-ink-500');
  if (onClick)
    return (
      <button type="button" onClick={onClick} className={cx(cls, 'w-full')} aria-pressed={active}>
        {body}
      </button>
    );
  return (
    <Link to={`/market/indices/${item.key}`} className={cls}>
      {body}
    </Link>
  );
}

export type QuoteCol = 'ltp' | 'change' | 'changePct' | 'open' | 'high' | 'low' | 'prevClose' | 'volume' | 'vwap' | 'tradedValue' | 'updated' | 'sector';
const COL_LABEL: Record<QuoteCol, string> = { ltp: 'LTP', change: 'Change', changePct: '% Chg', open: 'Open', high: 'High', low: 'Low', prevClose: 'Prev close', volume: 'Volume', vwap: 'VWAP', tradedValue: 'Value', updated: 'Updated', sector: 'Sector' };

export type SortState = { key: string; dir: 'asc' | 'desc' };

/** Sortable quote table. `sort` may be controlled (server-side) or left internal (client-side). */
export function QuoteTable({
  rows,
  status,
  cols = ['ltp', 'change', 'changePct', 'open', 'high', 'low', 'prevClose', 'volume', 'vwap', 'updated'],
  sort: controlled,
  onSort,
  actions,
  empty = 'No instruments',
  rank,
}: {
  rows: StockRow[];
  status?: MarketStatus;
  cols?: QuoteCol[];
  sort?: SortState;
  onSort?: (s: SortState) => void;
  actions?: (r: StockRow) => ReactNode;
  empty?: ReactNode;
  rank?: boolean;
}) {
  const nav = useNavigate();
  const [internal, setInternal] = useState<SortState>({ key: 'symbol', dir: 'asc' });
  const sort = controlled ?? internal;
  const setSort = (key: string) => {
    const next: SortState = { key, dir: sort.key === key && sort.dir === 'desc' ? 'asc' : sort.key === key ? 'desc' : key === 'symbol' || key === 'name' ? 'asc' : 'desc' };
    if (onSort) onSort(next);
    else setInternal(next);
  };
  const sorted = useMemo(() => {
    if (controlled) return rows;
    const mul = sort.dir === 'asc' ? 1 : -1;
    const val = (r: StockRow): number | string | null => {
      if (sort.key === 'symbol') return r.symbol;
      if (sort.key === 'name') return r.name;
      if (sort.key === 'sector') return r.sector ?? null;
      if (!r.quote) return null;
      if (sort.key === 'updated') return Date.parse(r.quote.receivedAt);
      return (r.quote as unknown as Record<string, number | null>)[sort.key] ?? null;
    };
    return [...rows].sort((a, b) => {
      const x = val(a);
      const y = val(b);
      if (x == null && y == null) return 0;
      if (x == null) return 1;
      if (y == null) return -1;
      return (typeof x === 'string' ? x.localeCompare(String(y)) : x - (y as number)) * mul;
    });
  }, [rows, sort, controlled]);

  const H = ({ k, children, right = true }: { k: string; children: ReactNode; right?: boolean }) => (
    <Th className={right ? 'text-right' : undefined}>
      <button type="button" onClick={() => setSort(k === 'updated' ? (controlled ? 'receivedAt' : 'updated') : k)} className={cx('inline-flex items-center gap-1 hover:text-white', (sort.key === k || (k === 'updated' && sort.key === 'receivedAt')) && 'text-white')}>
        {children}
        {(sort.key === k || (k === 'updated' && sort.key === 'receivedAt')) && <span aria-hidden>{sort.dir === 'asc' ? '↑' : '↓'}</span>}
      </button>
    </Th>
  );

  const cell = (c: QuoteCol, q: MarketQuote | null, r: StockRow) => {
    if (c === 'sector') return <Td className="max-w-[10rem] truncate text-xs text-slate-400">{r.sector ?? '—'}</Td>;
    if (!q) return <Td className="text-right text-slate-600">—</Td>;
    switch (c) {
      case 'ltp':
        return <Td className={cx('text-right font-medium tabular-nums', toneOf(q.changePct))}>{fmtPx(q.ltp)}</Td>;
      case 'change':
        return <Td className={cx('text-right tabular-nums', toneOf(q.change))}>{q.change == null ? '—' : `${q.change > 0 ? '+' : ''}${fmtPx(q.change)}`}</Td>;
      case 'changePct':
        return (
          <Td className="text-right">
            <Change change={q.change} pct={q.changePct} showAbs={false} />
          </Td>
        );
      case 'volume':
        return <Td className="text-right tabular-nums text-slate-300">{fmtCompact(q.volume)}</Td>;
      case 'tradedValue':
        return <Td className="text-right tabular-nums text-slate-300">{q.tradedValue == null ? '—' : `₹${fmtCompact(q.tradedValue)}`}</Td>;
      case 'updated':
        return (
          <Td className="text-right">
            <Freshness quote={q} status={status} />
          </Td>
        );
      default:
        return <Td className="text-right tabular-nums text-slate-300">{fmtPx(q[c])}</Td>;
    }
  };

  return (
    <Table>
      <thead>
        <tr>
          {rank && <Th className="w-8">#</Th>}
          <H k="symbol" right={false}>
            Symbol
          </H>
          {cols.map((c) => (
            <H key={c} k={c} right={c !== 'sector'}>
              {COL_LABEL[c]}
            </H>
          ))}
          {actions && <Th />}
        </tr>
      </thead>
      <tbody>
        {sorted.length === 0 && (
          <tr>
            <Td colSpan={cols.length + 3} className="py-8 text-center text-slate-500">
              {empty}
            </Td>
          </tr>
        )}
        {sorted.map((r, i) => (
          <tr key={`${r.exchange}:${r.token}`} className="cursor-pointer hover:bg-ink-800/60" onClick={() => nav(`/market/stocks/${r.symbol}`)}>
            {rank && <Td className="text-xs text-slate-500">{i + 1}</Td>}
            <Td>
              <div className="font-mono text-xs font-semibold text-white">{r.symbol}</div>
              <div className="max-w-[14rem] truncate text-[11px] text-slate-500">{r.name}</div>
            </Td>
            {cols.map((c) => (
              <FragmentCell key={c}>{cell(c, r.quote, r)}</FragmentCell>
            ))}
            {actions && (
              <td className="border-b border-ink-800 px-3 py-2 text-right align-middle" onClick={(e) => e.stopPropagation()}>
                {actions(r)}
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

const FragmentCell = ({ children }: { children: ReactNode }) => <>{children}</>;

export function BreadthBar({ advances, declines, unchanged }: { advances: number; declines: number; unchanged: number }) {
  const total = advances + declines + unchanged;
  if (!total) return <div className="text-xs text-slate-500">Breadth: no data</div>;
  return (
    <div>
      <div className="flex h-2 overflow-hidden rounded-full bg-ink-700">
        <div className="bg-emerald-500" style={{ width: `${(advances / total) * 100}%` }} />
        <div className="bg-slate-500" style={{ width: `${(unchanged / total) * 100}%` }} />
        <div className="bg-rose-500" style={{ width: `${(declines / total) * 100}%` }} />
      </div>
      <div className="mt-1 flex justify-between text-[11px] tabular-nums">
        <span className="text-emerald-400">{advances} advancing</span>
        <span className="text-slate-500">{unchanged} unch.</span>
        <span className="text-rose-400">{declines} declining</span>
      </div>
    </div>
  );
}
