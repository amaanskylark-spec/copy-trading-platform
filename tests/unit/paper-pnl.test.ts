import { describe, expect, it } from 'vitest';
import { applyFill, buildPositions, groupTuples, newPosition, sumAccounts, unrealizedOf, valueAccount, type PaperFill, type PositionState, type QuoteView } from '@ct/engine';
import { combineStatus, pnlRangeDates } from '@ct/shared';

const NOW = new Date('2026-11-23T06:00:00Z'); // 11:30 IST
let n = 0;
const fill = (side: 'BUY' | 'SELL', quantity: number, price: number | string, extra: Partial<PaperFill> = {}): PaperFill => ({
  orderId: `o${++n}`,
  accountId: 'A',
  exchange: 'NSE',
  token: '2885',
  symbol: 'RELIANCE',
  productType: 'INTRADAY',
  side,
  quantity,
  price,
  at: NOW,
  ...extra,
});
const one = (fills: PaperFill[], charges?: { bps: number; perOrder: number }): PositionState => [...buildPositions(fills, charges).values()][0]!;
const q = (ltp: number, freshness: QuoteView['freshness'] = 'LIVE'): QuoteView => ({ ltp, at: NOW, freshness });

describe('paper P&L math (decimal-safe, from fills)', () => {
  it('long position: unrealized rises and falls with LTP', () => {
    const p = one([fill('BUY', 10, 100)]);
    expect(unrealizedOf(p, 105)!.toFixed(2)).toBe('50.00');
    expect(unrealizedOf(p, 95)!.toFixed(2)).toBe('-50.00');
  });

  it('short position: (avg − LTP) × qty', () => {
    const p = one([fill('SELL', 10, 100)]);
    expect(p.qty).toBe(-10);
    expect(unrealizedOf(p, 95)!.toFixed(2)).toBe('50.00');
    expect(unrealizedOf(p, 104)!.toFixed(2)).toBe('-40.00');
  });

  it('partial fills count only what filled; adding re-weights the average', () => {
    const p = one([fill('BUY', 3, 100), fill('BUY', 7, 110)]);
    expect(p.qty).toBe(10);
    expect(p.avg.toFixed(2)).toBe('107.00');
  });

  it('reducing realizes at the unchanged average; total = realized + unrealized', () => {
    const p = one([fill('BUY', 10, 100), fill('SELL', 4, 110)]);
    expect(p.qty).toBe(6);
    expect(p.avg.toFixed(2)).toBe('100.00');
    expect(p.realizedTotal.toFixed(2)).toBe('40.00');
    const v = valueAccount('A', 'U', [p], () => q(120), NOW);
    expect(v.unrealized.toFixed(2)).toBe('120.00');
    expect(v.realizedToday.plus(v.unrealized).toFixed(2)).toBe('160.00');
  });

  it('reversal: crossing zero closes the old side and opens the remainder at the fill price', () => {
    const p = one([fill('BUY', 5, 100), fill('SELL', 8, 90)]);
    expect(p.qty).toBe(-3);
    expect(p.avg.toFixed(2)).toBe('90.00');
    expect(p.realizedTotal.toFixed(2)).toBe('-50.00');
    expect(unrealizedOf(p, 85)!.toFixed(2)).toBe('15.00');
  });

  it('multipliers and charges are applied', () => {
    const p = one([fill('BUY', 2, 100, { multiplier: 50 })], { bps: 10, perOrder: 20 });
    expect(unrealizedOf(p, 101)!.toFixed(2)).toBe('100.00');
    // 10 bps of 2×100×50 = 10, + 20 per order
    expect(p.chargesTotal.toFixed(2)).toBe('30.00');
  });

  it('decimal-safe: 0.1 + 0.2 style prices do not drift', () => {
    const p = one([fill('BUY', 3, '0.1'), fill('BUY', 3, '0.2')]);
    expect(p.avg.toString()).toBe('0.15'); // binary floats would give 0.15000000000000002
    applyFill(p, fill('SELL', 6, '0.3'));
    expect(p.qty).toBe(0);
    expect(p.realizedTotal.toString()).toBe('0.9');
  });

  it('flat positions keep realized P&L; fills on another day are bucketed by IST date', () => {
    const y = new Date('2026-11-22T05:00:00Z');
    const p = one([fill('BUY', 10, 100, { at: y }), fill('SELL', 10, 105, { at: y }), fill('BUY', 1, 200), fill('SELL', 1, 210)]);
    const v = valueAccount('A', 'U', [p], () => undefined, NOW);
    expect(v.realizedToday.toFixed(2)).toBe('10.00');
    expect(v.realizedTotal.toFixed(2)).toBe('60.00');
    expect(v.status).toBe('FLAT');
  });

  it('stale and unpriced quotes are flagged — never presented as live', () => {
    const a = one([fill('BUY', 1, 100)]);
    const b = one([fill('BUY', 1, 50, { token: '11536', symbol: 'TCS' })]);
    expect(valueAccount('A', 'U', [a], () => q(101, 'STALE'), NOW).status).toBe('STALE');
    expect(valueAccount('A', 'U', [a], () => q(101, 'CACHED'), NOW).status).toBe('CLOSE');
    const partial = valueAccount('A', 'U', [a, b], (p) => (p.symbol === 'TCS' ? undefined : q(101)), NOW);
    expect(partial.status).toBe('PARTIAL');
    expect(partial.unpriced).toBe(1);
    expect(partial.unrealized.toFixed(2)).toBe('1.00'); // the unpriced position contributes nothing (no invented price)
  });

  it('overlapping groups never double count in totals', () => {
    const accA = valueAccount('A', 'U', [one([fill('BUY', 10, 100)])], () => q(110), NOW);
    const accB = valueAccount('B', 'U', [one([fill('BUY', 10, 100, { accountId: 'B' })])], () => q(90), NOW);
    const by = new Map([
      ['A', accA],
      ['B', accB],
    ]);
    const g = groupTuples(
      [
        { id: 'G1', memberIds: ['A', 'B'] },
        { id: 'G2', memberIds: ['A', 'A'] },
      ],
      by,
    );
    expect(g[0]![2]).toBe('0.00');
    expect(g[1]![2]).toBe('100.00');
    expect(g[1]![5]).toBe(1); // duplicate membership counted once
    const all = sumAccounts([accA, accB, accA]); // A appears via two groups
    expect(all.accounts).toBe(2);
    expect(all.unrealized.toFixed(2)).toBe('0.00');
  });

  it('applyFill ignores nothing silently: zero/invalid fills are rejected', () => {
    const p = newPosition(fill('BUY', 1, 100));
    expect(() => applyFill(p, fill('BUY', 0, 100))).toThrow();
  });

  it('range helpers + status combination', () => {
    expect(pnlRangeDates('today', { now: NOW })).toEqual({ from: '2026-11-23', to: '2026-11-23' });
    expect(pnlRangeDates('7d', { now: NOW })).toEqual({ from: '2026-11-17', to: '2026-11-23' });
    expect(pnlRangeDates('30d', { now: NOW }).from).toBe('2026-10-25');
    expect(() => pnlRangeDates('custom', { now: NOW })).toThrow();
    expect(combineStatus(['LIVE', 'STALE', 'FLAT'])).toBe('STALE');
    expect(combineStatus(['FLAT', 'FLAT'])).toBe('FLAT');
  });
});
