import { describe, expect, it } from 'vitest';
import { BrokerRateLimitManager, BrokerError, Priority, RateLimitError, DEFAULT_RATE_POLICIES, resolveRatePolicies, type ProviderPolicy, type ProviderId } from '@ct/broker-adapter';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function mgr(groups: ProviderPolicy['groups'], opts: { circuitThreshold?: number; circuitCooldownMs?: number } = {}) {
  const policies = structuredClone(DEFAULT_RATE_POLICIES) as Record<ProviderId, ProviderPolicy>;
  policies.ANGEL_ONE = { ...policies.ANGEL_ONE, groups };
  return new BrokerRateLimitManager({ policies, ...opts });
}

describe('BrokerRateLimitManager', () => {
  it('ships the officially documented Angel One limits (orders ≤9/s, quotes 10/s, candles 2/s & 40/min)', () => {
    const a = DEFAULT_RATE_POLICIES.ANGEL_ONE.groups;
    expect(a.orders).toMatchObject({ perSecond: 9, perMinute: 500, perHour: 1000, circuit: false });
    expect(a.quote).toMatchObject({ perSecond: 10, perMinute: 500, perHour: 5000, batchMax: 50 });
    expect(a.candles).toMatchObject({ perSecond: 2, perMinute: 40, perHour: 2000 });
    expect(DEFAULT_RATE_POLICIES.ANGEL_ONE.websocket).toMatchObject({ maxConnections: 3, maxSubscriptionsPerConnection: 1000 });
  });

  it('limits are configurable (BROKER_RATE_LIMITS JSON) and invalid config is rejected loudly', () => {
    const p = resolveRatePolicies(JSON.stringify({ ANGEL_ONE: { quote: { perSecond: 3 } } }));
    expect(p.ANGEL_ONE.groups.quote!.perSecond).toBe(3);
    expect(p.ANGEL_ONE.groups.orders!.perSecond).toBe(9); // untouched groups keep the documented value
    expect(() => resolveRatePolicies('{"ANGEL_ONE":{"quote":{"perSecond":-1}}}')).toThrow();
    expect(() => resolveRatePolicies('{"NOPE":{}}')).toThrow();
  });

  it('tighten() (env caps such as ANGEL_MAX_ORDERS_PER_SECOND) can only lower a limit', () => {
    const m = new BrokerRateLimitManager();
    m.tighten('ANGEL_ONE', 'orders', { perSecond: 5 });
    expect(m.policy('ANGEL_ONE', 'orders')!.perSecond).toBe(5);
    m.tighten('ANGEL_ONE', 'orders', { perSecond: 20 });
    expect(m.policy('ANGEL_ONE', 'orders')!.perSecond).toBe(5);
  });

  it('market-data floods can never consume the order budget (separate lanes)', async () => {
    const m = mgr({ orders: { perSecond: 2, concurrency: 2, maxQueue: 10 }, quote: { perSecond: 1, concurrency: 1, maxQueue: 5, lowPriorityShare: 0.5, circuit: true } });
    // Flood quotes: most are queued/rejected — none touch the orders lane.
    const floods = Array.from({ length: 20 }, () => m.acquire('ANGEL_ONE', 'quote', 'C1', { priority: Priority.LOW, maxWaitMs: 50 }).then((p) => p.done({ ok: true })).catch((e) => e));
    const t0 = Date.now();
    const p1 = await m.acquire('ANGEL_ONE', 'orders', 'C1', { priority: Priority.CRITICAL });
    const p2 = await m.acquire('ANGEL_ONE', 'orders', 'C1', { priority: Priority.CRITICAL });
    expect(Date.now() - t0).toBeLessThan(50); // orders got slots immediately
    p1.done({ ok: true });
    p2.done({ ok: true });
    const res = await Promise.all(floods);
    expect(res.some((r) => r instanceof RateLimitError)).toBe(true);
    const s = m.summary();
    expect(s['ANGEL_ONE:orders']!.requests).toBe(2);
    expect(s['ANGEL_ONE:orders']!.rejected).toBe(0);
  });

  it('higher priority (reconciliation) is served before UI-driven LOW requests', async () => {
    const m = mgr({ orderDetails: { perSecond: 1, concurrency: 1, maxQueue: 10, circuit: true } });
    const first = await m.acquire('ANGEL_ONE', 'orderDetails', 'C1');
    const order: string[] = [];
    const low = m.acquire('ANGEL_ONE', 'orderDetails', 'C1', { priority: Priority.LOW, maxWaitMs: 5000 }).then((p) => (order.push('low'), p.done({ ok: true })));
    const high = m.acquire('ANGEL_ONE', 'orderDetails', 'C1', { priority: Priority.HIGH, maxWaitMs: 5000 }).then((p) => (order.push('high'), p.done({ ok: true })));
    first.done({ ok: true });
    await Promise.all([low, high]);
    expect(order).toEqual(['high', 'low']);
  });

  it('bounded queue: a full queue evicts lower-priority waiters, never higher ones', async () => {
    const m = mgr({ quote: { perSecond: 1, concurrency: 1, maxQueue: 2, circuit: true } });
    const hold = await m.acquire('ANGEL_ONE', 'quote', 'C1');
    const a = m.acquire('ANGEL_ONE', 'quote', 'C1', { priority: Priority.LOW, maxWaitMs: 3000 }).catch((e) => e);
    const b = m.acquire('ANGEL_ONE', 'quote', 'C1', { priority: Priority.LOW, maxWaitMs: 3000 }).catch((e) => e);
    const c = m.acquire('ANGEL_ONE', 'quote', 'C1', { priority: Priority.HIGH, maxWaitMs: 3000 });
    const evicted = await Promise.race([a, b]);
    expect(evicted).toBeInstanceOf(RateLimitError);
    expect((evicted as RateLimitError).reason).toBe('QUEUE_FULL');
    hold.done({ ok: true });
    (await c).done({ ok: true });
    const other = await Promise.race([a, b]).then(() => Promise.all([a, b]));
    for (const x of other) if (!(x instanceof RateLimitError)) (x as { done: (o: { ok: boolean }) => void }).done({ ok: true });
  });

  it('a 429 / "exceeding rate limit" pauses the lane for Retry-After and safe reads are retried with backoff', async () => {
    const m = mgr({ quote: { perSecond: 50, concurrency: 2, maxQueue: 10, circuit: true } });
    let calls = 0;
    const t0 = Date.now();
    const r = await m.run(
      'ANGEL_ONE',
      'quote',
      'C1',
      async () => {
        calls++;
        if (calls === 1) throw new BrokerError('RATE_LIMITED', 'Access denied because of exceeding rate limit', { retryAfterMs: 300 });
        return 'ok';
      },
      { retry: 'safe', baseBackoffMs: 10 },
    );
    expect(r).toBe('ok');
    expect(calls).toBe(2);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(290);
    const s = m.summary()['ANGEL_ONE:quote']!;
    expect(s.rateLimited).toBe(1);
    expect(s.retries).toBe(1);
  });

  it('order mutations are NEVER retried automatically, even on a retryable error', async () => {
    const m = mgr({ orders: { perSecond: 50, concurrency: 2, maxQueue: 10, circuit: false } });
    let calls = 0;
    await expect(
      m.run('ANGEL_ONE', 'orders', 'C1', async () => {
        calls++;
        throw new BrokerError('TIMEOUT', 'timeout after send');
      }, { retry: 'never' }),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it('circuit breaker opens after repeated failures on market data, but never on orders', async () => {
    const m = mgr({ quote: { perSecond: 100, concurrency: 5, maxQueue: 10, circuit: true }, orders: { perSecond: 100, concurrency: 5, maxQueue: 10, circuit: false } }, { circuitThreshold: 3, circuitCooldownMs: 200 });
    for (let i = 0; i < 3; i++) (await m.acquire('ANGEL_ONE', 'quote', 'C1')).done({ ok: false, failure: true });
    await expect(m.acquire('ANGEL_ONE', 'quote', 'C1')).rejects.toMatchObject({ reason: 'CIRCUIT_OPEN' });
    for (let i = 0; i < 5; i++) (await m.acquire('ANGEL_ONE', 'orders', 'C1')).done({ ok: false, failure: true });
    await expect(m.acquire('ANGEL_ONE', 'orders', 'C1').then((p) => (p.done({ ok: true }), 'ok'))).resolves.toBe('ok');
    await sleep(220);
    const trial = await m.acquire('ANGEL_ONE', 'quote', 'C1'); // half-open trial
    trial.done({ ok: true });
    expect(m.summary()['ANGEL_ONE:quote']!.circuit).toBe('CLOSED');
  });

  it('enforces the per-second window and reports usage + queue metrics', async () => {
    const m = mgr({ quote: { perSecond: 3, concurrency: 10, maxQueue: 20, circuit: true } });
    const t0 = Date.now();
    const done: number[] = [];
    await Promise.all(Array.from({ length: 5 }, () => m.acquire('ANGEL_ONE', 'quote', 'C1', { maxWaitMs: 3000 }).then((p) => (done.push(Date.now() - t0), p.done({ ok: true })))));
    done.sort((a, b) => a - b);
    expect(done[2]!).toBeLessThan(200);
    expect(done[3]!).toBeGreaterThanOrEqual(900); // 4th request waits for the 1 s window
    const snap = m.snapshot().find((s) => s.group === 'quote')!;
    expect(snap.metrics.requests).toBe(5);
    expect(snap.key).not.toBe('C1'); // client codes are masked in metrics
  });
});
