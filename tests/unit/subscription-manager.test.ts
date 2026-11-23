import { describe, expect, it } from 'vitest';
import { MarketDataSubscriptionManager, parsePriority, type ConsumerItem, type ConsumerKind } from '../../apps/worker/src/market-data/subscription-manager';

const ref = (token: string, exchange = 'NSE') => ({ exchange, token, symbol: `S${token}` }) as ConsumerItem['ref'];
const item = (consumerId: string, kind: ConsumerKind, token: string, mode: ConsumerItem['mode'] = 'QUOTE'): ConsumerItem => ({ consumerId, kind, ref: ref(token), mode });
const mk = (capacity = 10, graceMs = 1000, priority?: ConsumerKind[]) => new MarketDataSubscriptionManager({ provider: 'angel_one', capacity, graceMs, priority });

describe('MarketDataSubscriptionManager', () => {
  it('one broker subscription is shared by every consumer of the same instrument (ref-counted)', () => {
    const m = mk();
    m.acquire(item('sock:a', 'VISIBLE', '2885'), 0);
    m.acquire(item('sock:b', 'VISIBLE', '2885'), 0);
    m.acquire(item('position:acc1', 'POSITION', '2885', 'LTP'), 0);
    m.acquire(item('alert:1', 'ALERT', '2885', 'LTP'), 0);
    const d = m.desired(0);
    expect(d.size).toBe(1);
    expect(m.get('NSE:2885')!.consumers.size).toBe(4);
    expect(m.stats.subscribes).toBe(1);
  });

  it('mode is the highest any consumer needs (SNAP > QUOTE > LTP) and drops back when it leaves', () => {
    const m = mk();
    m.acquire(item('position:a', 'POSITION', '1', 'LTP'), 0);
    m.acquire(item('sock:x', 'DETAIL', '1', 'SNAP'), 0);
    expect(m.desired(0).get('NSE:1')!.mode).toBe('SNAP');
    m.release('sock:x', ref('1'), 1);
    expect(m.desired(1).get('NSE:1')!.mode).toBe('LTP');
  });

  it('releases only after the grace period once the last consumer leaves; re-acquire inside grace does not churn', () => {
    const m = mk(10, 1000);
    m.acquire(item('sock:a', 'VISIBLE', '1'), 0);
    m.desired(0);
    m.release('sock:a', ref('1'), 100);
    expect(m.desired(500).has('NSE:1')).toBe(true); // still subscribed in grace
    m.acquire(item('sock:a', 'VISIBLE', '1'), 600); // scrolled back
    expect(m.desired(2000).has('NSE:1')).toBe(true);
    expect(m.stats.unsubscribes).toBe(0);
    m.release('sock:a', ref('1'), 2000);
    expect(m.desired(2500).has('NSE:1')).toBe(true);
    expect(m.desired(3001).has('NSE:1')).toBe(false);
    expect(m.stats.unsubscribes).toBe(1);
  });

  it('never drops an instrument needed by an open position or an active alert, whatever the browser does', () => {
    const m = mk(10, 100);
    m.acquire(item('sock:a', 'VISIBLE', '1'), 0);
    m.acquire(item('position:acc', 'POSITION', '1', 'LTP'), 0);
    m.acquire(item('alert:9', 'ALERT', '2', 'LTP'), 0);
    m.releaseConsumer('sock:a', 10); // browser closed
    expect([...m.desired(10_000).keys()].sort()).toEqual(['NSE:1', 'NSE:2']);
  });

  it('over capacity: positions > alerts > index > visible; the rest are DEFERRED (never streamed, never "live")', () => {
    const m = mk(3, 1000);
    m.acquire(item('sock:a', 'VISIBLE', 'v1'), 0);
    m.acquire(item('sock:a', 'VISIBLE', 'v2'), 0);
    m.acquire(item('system:index-cards', 'INDEX', 'i1'), 0);
    m.acquire(item('alert:1', 'ALERT', 'a1'), 0);
    m.acquire(item('position:x', 'POSITION', 'p1'), 0);
    const d = m.desired(0);
    expect([...d.keys()].sort()).toEqual(['NSE:a1', 'NSE:i1', 'NSE:p1']);
    expect(m.isDeferred('NSE:v1')).toBe(true);
    expect(m.status().deferred).toBe(2);
  });

  it('priority is configurable (MARKET_SUBSCRIPTION_PRIORITY)', () => {
    expect(parsePriority('alert,position').slice(0, 3)).toEqual(['ALERT', 'POSITION', 'INDEX']);
    const m = mk(1, 1000, parsePriority('ALERT,POSITION'));
    m.acquire(item('position:x', 'POSITION', 'p1'), 0);
    m.acquire(item('alert:1', 'ALERT', 'a1'), 0);
    expect([...m.desired(0).keys()]).toEqual(['NSE:a1']);
  });

  it('syncSource is diff-based: re-syncing an unchanged set causes no churn', () => {
    const m = mk();
    const items = [item('alert:1', 'ALERT', '1'), item('alert:2', 'ALERT', '2')];
    m.syncSource('alerts', items, 0);
    m.desired(0);
    const before = { ...m.stats };
    for (let t = 1; t < 10; t++) {
      m.syncSource('alerts', items, t);
      m.desired(t);
    }
    expect(m.stats.subscribes).toBe(before.subscribes);
    expect(m.stats.acquires).toBe(before.acquires);
    m.syncSource('alerts', [items[0]!], 20);
    expect(m.get('NSE:2')!.consumers.size).toBe(0);
  });
});
