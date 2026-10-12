import { describe, expect, it } from 'vitest';
import {
  calculateChildQuantity, canTransition, isTerminal, maskClientCode, nextTaskStatusForObservation, pickPrimaryGroup, resolveQuantityRule, sanitize,
  type NormalizedOrder,
} from '@ct/shared';
import { BrokerError, generateTotp, TokenBucket } from '@ct/broker-adapter';
import { buildChildRequest, decryptJson, encryptJson, orderTagFor, roundToTick } from '@ct/engine';

describe('quantity rules', () => {
  it('precedence: member > account > group > 1×', () => {
    expect(resolveQuantityRule({ quantityMode: 'MULTIPLIER', multiplier: 0.5 }, { quantityMode: 'FIXED', fixedQuantity: 3 }, { quantityMode: 'MULTIPLIER', multiplier: 2 }).source).toBe('MEMBER');
    expect(resolveQuantityRule(null, { quantityMode: 'FIXED', fixedQuantity: 3 }, { quantityMode: 'MULTIPLIER', multiplier: 2 })).toMatchObject({ source: 'ACCOUNT', mode: 'FIXED', fixedLots: 3 });
    expect(resolveQuantityRule(null, null, { quantityMode: 'MULTIPLIER', multiplier: 2 })).toMatchObject({ source: 'GROUP', multiplier: 2 });
    expect(resolveQuantityRule(null, null, null)).toMatchObject({ source: 'SYSTEM', multiplier: 1 });
  });

  it('infers the mode of a lone override value and ignores ambiguous ones', () => {
    expect(resolveQuantityRule({ multiplier: 0.5 }, null, null)).toMatchObject({ source: 'MEMBER', mode: 'MULTIPLIER', multiplier: 0.5 });
    expect(resolveQuantityRule({ fixedQuantity: 2 }, null, null)).toMatchObject({ source: 'MEMBER', mode: 'FIXED', fixedLots: 2 });
    expect(resolveQuantityRule({ multiplier: 2, fixedQuantity: 2 }, null, null).source).toBe('SYSTEM');
  });

  it('rounds down to whole lots, blocks (never shrinks) above the strictest cap', () => {
    const mult = (m: number) => ({ mode: 'MULTIPLIER' as const, multiplier: m, fixedLots: null, source: 'GROUP' as const });
    expect(calculateChildQuantity({ masterQuantity: 75, lotSize: 75, rule: mult(1.5), caps: [] })).toEqual({ ok: true, quantity: 75 });
    expect(calculateChildQuantity({ masterQuantity: 10, lotSize: 1, rule: mult(0.3), caps: [] })).toEqual({ ok: true, quantity: 3 }); // no 2.9999 float bug
    expect(calculateChildQuantity({ masterQuantity: 75, lotSize: 75, rule: mult(0.5), caps: [] })).toMatchObject({ ok: false, reason: 'QTY_ZERO_AFTER_ROUNDING' });
    expect(calculateChildQuantity({ masterQuantity: 10, lotSize: 1, rule: mult(2), caps: [50, 15, null] })).toMatchObject({ ok: false, reason: 'QTY_ABOVE_MAX', quantity: 20 });
    expect(calculateChildQuantity({ masterQuantity: 10, lotSize: 25, rule: { mode: 'FIXED', multiplier: null, fixedLots: 2, source: 'MEMBER' }, caps: [] })).toEqual({ ok: true, quantity: 50 });
  });

  it('overlapping groups: lowest priority number, then oldest, supplies settings', () => {
    const g = (id: string, priority: number, createdAt: string) => ({ id, priority, createdAt, name: id });
    expect(pickPrimaryGroup([g('b', 50, '2026-01-01'), g('a', 10, '2026-06-01')])!.id).toBe('a');
    expect(pickPrimaryGroup([g('new', 10, '2026-06-01'), g('old', 10, '2026-01-01')])!.id).toBe('old');
  });
});

describe('task state machine', () => {
  it('allows only defined transitions', () => {
    expect(canTransition('QUEUED', 'SUBMITTING')).toBe(true);
    expect(canTransition('SUBMITTING', 'UNKNOWN')).toBe(true);
    expect(canTransition('UNKNOWN', 'ACKNOWLEDGED')).toBe(true);
    expect(canTransition('FILLED', 'QUEUED')).toBe(false);
    expect(canTransition('RECEIVED', 'SUBMITTING')).toBe(false);
    expect(canTransition('REJECTED', 'QUEUED')).toBe(false);
    expect(isTerminal('FILLED')).toBe(true);
    expect(isTerminal('UNKNOWN')).toBe(false);
  });

  it('maps broker observations without going backwards', () => {
    expect(nextTaskStatusForObservation('ACKNOWLEDGED', 'PARTIALLY_FILLED')).toBe('PARTIALLY_FILLED');
    expect(nextTaskStatusForObservation('PARTIALLY_FILLED', 'FILLED')).toBe('FILLED');
    expect(nextTaskStatusForObservation('FILLED', 'OPEN')).toBeNull();
    expect(nextTaskStatusForObservation('UNKNOWN', 'OPEN')).toBe('ACKNOWLEDGED');
  });
});

describe('broker error classification', () => {
  it('only provable refusals are "not accepted"; timeouts/5xx are ambiguous', () => {
    for (const k of ['REJECTED', 'AUTH', 'RATE_LIMITED', 'NETWORK_BEFORE_SEND', 'IP_NOT_ALLOWED'] as const) expect(new BrokerError(k, 'x').definitelyNotAccepted).toBe(true);
    for (const k of ['TIMEOUT', 'SERVER_ERROR', 'UNKNOWN'] as const) expect(new BrokerError(k, 'x').definitelyNotAccepted).toBe(false);
    expect(new BrokerError('RATE_LIMITED', 'x').retryable).toBe(true);
    expect(new BrokerError('REJECTED', 'x').retryable).toBe(false);
    expect(new BrokerError('TIMEOUT', 'x').retryable).toBe(false);
  });
});

describe('order building', () => {
  const master: NormalizedOrder = {
    brokerOrderId: '1', clientCode: 'M', symbol: 'SBIN-EQ', symbolToken: '3045', exchange: 'NSE', side: 'BUY', orderType: 'MARKET', productType: 'INTRADAY', variety: 'NORMAL',
    duration: 'IOC', price: null, triggerPrice: null, quantity: 10, filledQuantity: 10, averagePrice: 801.3, lotSize: 1, status: 'FILLED', rawStatus: 'complete', orderTag: null, rejectionReason: null, updatedAt: null,
  };
  it('converts MARKET to a protected LIMIT on the tick grid and IOC to DAY', () => {
    const r = buildChildRequest(master, { marketOrderPolicy: 'CONVERT_TO_LIMIT', limitPriceBufferPct: 0.5 as never }, 10, 'TAG');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.request.orderType).toBe('LIMIT');
    expect(r.request.price).toBe(roundToTick(801.3 * 1.005));
    expect(Math.round(r.request.price! * 100) % 5).toBe(0);
    expect(r.request.duration).toBe('DAY');
    const sell = buildChildRequest({ ...master, side: 'SELL' }, { marketOrderPolicy: 'CONVERT_TO_LIMIT', limitPriceBufferPct: 0.5 as never }, 10, 'TAG');
    expect(sell.ok && sell.request.price! < 801.3).toBe(true);
  });
  it('BLOCK policy refuses market orders', () => {
    expect(buildChildRequest(master, { marketOrderPolicy: 'BLOCK', limitPriceBufferPct: 0.5 as never }, 10, 'TAG')).toEqual({ ok: false, reason: 'MARKET_ORDER_BLOCKED' });
  });
  it('order tags are deterministic and shorter than 20 characters (SmartAPI AB4008)', () => {
    const t = orderTagFor('e1', 'a1', 'PLACE');
    expect(t).toBe(orderTagFor('e1', 'a1', 'PLACE'));
    expect(t).not.toBe(orderTagFor('e1', 'a2', 'PLACE'));
    expect(t.length).toBeLessThan(20);
  });
});

describe('security helpers', () => {
  it('masks client codes and redacts secret-looking keys deeply', () => {
    expect(maskClientCode('A1234567')).toBe('A1•••67');
    const s = sanitize({ apiKey: 'k', nested: { password: 'p', totpSecret: 't', ok: 1 }, list: [{ jwtToken: 'j' }] });
    expect(JSON.stringify(s)).not.toMatch(/"k"|"p"|"t"|"j"/);
    expect((s as { nested: { ok: number } }).nested.ok).toBe(1);
  });
  it('AES-GCM credentials round-trip and detect tampering', () => {
    const key = Buffer.alloc(32, 1).toString('base64');
    const env = encryptJson({ pin: '1234' }, key);
    expect(env).not.toContain('1234');
    expect(decryptJson<{ pin: string }>(env, key).pin).toBe('1234');
    const tampered = env.slice(0, -4) + (env.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    expect(() => decryptJson(tampered, key)).toThrow();
  });
  it('TOTP matches the RFC 6238 test vector', () => {
    // RFC 6238 SHA1 secret "12345678901234567890" (base32 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ), T=59s → 94287082 (8 digits)
    expect(generateTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000, 30, 8)).toBe('94287082');
  });
  it('token bucket enforces the per-second order budget', async () => {
    const b = new TokenBucket(8);
    let granted = 0;
    for (let i = 0; i < 20; i++) if (await b.take(0)) granted++;
    expect(granted).toBe(8);
  });
});
