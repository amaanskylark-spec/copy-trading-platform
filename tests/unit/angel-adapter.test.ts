/**
 * Contract tests for the Angel One adapter against a LOCAL mock SmartAPI server.
 * These verify request shape, headers and error classification as documented — they do NOT
 * prove behaviour against the real broker (the adapter is untested live).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AngelOneAdapter, mapAngelStatus, normalizeAngelOrder, parseAngelTime, type BrokerContext } from '@ct/broker-adapter';

type Handler = (req: http.IncomingMessage, body: Record<string, unknown>) => { status?: number; json?: unknown; delayMs?: number; raw?: string };
let handler: Handler = () => ({ json: { status: true, data: {} } });
const seen: Array<{ url: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
let server: http.Server;
let base = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ url: req.url!, headers: req.headers, body });
      const r = handler(req, body);
      setTimeout(() => {
        res.statusCode = r.status ?? 200;
        res.setHeader('content-type', 'application/json');
        res.end(r.raw ?? JSON.stringify(r.json ?? {}));
      }, r.delayMs ?? 0);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => (seen.length = 0));

const adapter = () => new AngelOneAdapter({ apiBase: base, orderWsUrl: 'ws://127.0.0.1:1', clientLocalIp: '10.0.0.5', clientPublicIp: '203.0.113.7', macAddress: 'AA:BB:CC:DD:EE:FF', timeoutMs: 300, maxOrdersPerSecond: 8 });
const ctx: BrokerContext = { clientCode: 'C123', credentials: { clientCode: 'C123', apiKey: 'KEY1', pin: '1111' }, tokens: { jwtToken: 'JWT1', expiresAt: new Date(Date.now() + 3600_000) } };
const order = { symbol: 'SBIN-EQ', symbolToken: '3045', exchange: 'NSE', side: 'BUY' as const, orderType: 'LIMIT', productType: 'INTRADAY', price: 800, triggerPrice: null, quantity: 5, orderTag: 'CTABCDEF1234567890' };

describe('Angel One adapter (mock SmartAPI)', () => {
  it('logs in with clientcode / PIN / TOTP and sends the documented headers', async () => {
    handler = () => ({ json: { status: true, data: { jwtToken: 'J', refreshToken: 'R', feedToken: 'F' } } });
    const t = await adapter().login({ clientCode: 'C123', apiKey: 'KEY1', pin: '1111' }, { totp: '123456' });
    expect(t.jwtToken).toBe('J');
    const r = seen[0];
    expect(r.url).toBe('/rest/auth/angelbroking/user/v1/loginByPassword');
    expect(r.body).toEqual({ clientcode: 'C123', password: '1111', totp: '123456' });
    expect(r.headers['x-privatekey']).toBe('KEY1');
    expect(r.headers['x-usertype']).toBe('USER');
    expect(r.headers['x-sourceid']).toBe('WEB');
    expect(r.headers['x-clientpublicip']).toBe('203.0.113.7');
  });

  it('places a LIMIT order with ordertag and bearer token', async () => {
    handler = () => ({ json: { status: true, message: 'SUCCESS', errorcode: '', data: { script: 'SBIN-EQ', orderid: '111', uniqueorderid: 'u-1' } } });
    const r = await adapter().placeOrder(ctx, order);
    expect(r).toEqual({ brokerOrderId: '111', uniqueOrderId: 'u-1' });
    expect(seen[0].url).toBe('/rest/secure/angelbroking/order/v1/placeOrder');
    expect(seen[0].headers.authorization).toBe('Bearer JWT1');
    expect(seen[0].body).toMatchObject({ variety: 'NORMAL', tradingsymbol: 'SBIN-EQ', symboltoken: '3045', transactiontype: 'BUY', ordertype: 'LIMIT', duration: 'DAY', price: '800', quantity: '5', ordertag: 'CTABCDEF1234567890' });
  });

  it('classifies failures conservatively for order placement', async () => {
    const a = adapter();
    const kindOf = async (h: Handler) => {
      handler = h;
      try {
        await a.placeOrder(ctx, order);
        return 'OK';
      } catch (e) {
        return (e as { kind: string }).kind;
      }
    };
    expect(await kindOf(() => ({ delayMs: 600, json: {} }))).toBe('TIMEOUT'); // may have been accepted
    expect(await kindOf(() => ({ status: 502, json: {} }))).toBe('UNKNOWN');
    expect(await kindOf(() => ({ raw: '<html>oops</html>' }))).toBe('UNKNOWN');
    expect(await kindOf(() => ({ json: { status: true, data: null } }))).toBe('UNKNOWN'); // success without order id
    expect(await kindOf(() => ({ json: { status: false, message: 'no code' } }))).toBe('UNKNOWN');
    expect(await kindOf(() => ({ json: { status: false, message: 'Invalid Token', errorcode: 'AG8001' } }))).toBe('AUTH');
    expect(await kindOf(() => ({ json: { status: false, message: 'Insufficient funds', errorcode: 'AB4036' } }))).toBe('REJECTED');
    expect(await kindOf(() => ({ status: 429, json: {} }))).toBe('RATE_LIMITED');
    expect(await kindOf(() => ({ status: 403, raw: 'IP not whitelisted' }))).toBe('IP_NOT_ALLOWED');
  });

  it('refuses order tags of 20+ characters locally (AB4008) and expired sessions without calling the broker', async () => {
    await expect(adapter().placeOrder(ctx, { ...order, orderTag: 'X'.repeat(20) })).rejects.toMatchObject({ kind: 'REJECTED', code: 'AB4008' });
    await expect(adapter().placeOrder({ ...ctx, tokens: { jwtToken: 'x', expiresAt: new Date(Date.now() - 1) } }, order)).rejects.toMatchObject({ kind: 'AUTH' });
    expect(seen).toHaveLength(0);
  });

  it('connection refused is a provable non-send', async () => {
    const dead = new AngelOneAdapter({ apiBase: 'http://127.0.0.1:1', orderWsUrl: '', clientLocalIp: '', clientPublicIp: '', macAddress: '', timeoutMs: 300, maxOrdersPerSecond: 8 });
    await expect(dead.placeOrder(ctx, order)).rejects.toMatchObject({ kind: 'NETWORK_BEFORE_SEND' });
  });

  it('normalizes order-book / order-update payloads', () => {
    const o = normalizeAngelOrder(
      { orderid: '2310', tradingsymbol: 'SBIN-EQ', symboltoken: '3045', exchange: 'NSE', transactiontype: 'SELL', ordertype: 'LIMIT', producttype: 'INTRADAY', price: '801.5', quantity: '10', filledshares: '4', unfilledshares: '6', orderstatus: 'open', ordertag: 'CTX', updatetime: '25-Oct-2023 13:53:21', text: '' },
      'C1',
    );
    expect(o).toMatchObject({ brokerOrderId: '2310', side: 'SELL', price: 801.5, quantity: 10, filledQuantity: 4, status: 'PARTIALLY_FILLED', orderTag: 'CTX' });
    expect(o.updatedAt).toBe('2023-10-25T08:23:21.000Z'); // IST → UTC
    expect(mapAngelStatus('complete', 10, 10)).toBe('FILLED');
    expect(mapAngelStatus('trigger pending', 0, 10)).toBe('TRIGGER_PENDING');
    expect(mapAngelStatus('rejected', 0, 10)).toBe('REJECTED');
    expect(mapAngelStatus('something new', 0, 10)).toBe('UNKNOWN');
    expect(parseAngelTime('bad')).toBeNull();
  });
});
