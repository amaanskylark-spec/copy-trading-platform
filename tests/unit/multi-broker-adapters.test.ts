/**
 * Contract tests for the Zerodha, Upstox, Fyers and Dhan adapters against a LOCAL mock server,
 * plus the instrument directory and cross-broker symbol mapping. These verify request shape,
 * headers and error classification as documented — they do NOT prove behaviour against the real
 * brokers (the adapters are untested live).
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AngelOneAdapter,
  BrokerError,
  DhanAdapter,
  FyersAdapter,
  InstrumentDirectory,
  UpstoxAdapter,
  ZerodhaAdapter,
  fyersAppIdHash,
  mapFyersStatus,
  normalizeAngelOrder,
  normalizeDhanOrder,
  normalizeFyersOrder,
  normalizeKiteOrder,
  normalizeUpstoxOrder,
  parseFyersSymbolCsv,
  parseKiteInstruments,
  parseUpstoxInstruments,
  type BrokerContext,
  type InstrumentRecord,
} from '@ct/broker-adapter';
import { credentialProblems, placeholderDisplayName, brokerCallbackPath, sanitize } from '@ct/shared';
import { MockBroker } from '../helpers/mock-broker';

const mock = new MockBroker();
beforeAll(() => mock.start());
afterAll(() => mock.stop());
beforeEach(() => mock.reset());

const rest = () => ({ timeoutMs: 400, maxOrdersPerSecond: 8 });
const live = { expiresAt: new Date(Date.now() + 3600_000) };

// Canonical master order as produced by Angel One (SBIN NSE token 3045; NIFTY option NFO token 43919, lot 75).
const SBIN = { symbol: 'SBIN-EQ', symbolToken: '3045', exchange: 'NSE', side: 'BUY' as const, orderType: 'LIMIT', productType: 'INTRADAY', price: 800, triggerPrice: null, quantity: 5, orderTag: 'CTABCDEF1234567890' };
const NIFTY_OPT = { ...SBIN, symbol: 'NIFTY26OCT25000CE', symbolToken: '43919', exchange: 'NFO', productType: 'CARRYFORWARD', quantity: 150 };

/** Fake instrument masters (no downloads). */
function directory(): InstrumentDirectory {
  const rec = (exchange: 'NSE' | 'NFO', token: string, brokerSymbol: string, symbol: string, lotSize: number): InstrumentRecord => ({ exchange, token, brokerSymbol, symbol, lotSize });
  const tables: Record<string, Record<string, InstrumentRecord[]>> = {
    ZERODHA: { NSE: [rec('NSE', '3045', 'SBIN', 'SBIN', 1)], NFO: [rec('NFO', '43919', 'NIFTY26OCT25000CE', 'NIFTY26OCT25000CE', 75)] },
    UPSTOX: { NSE: [rec('NSE', '3045', 'NSE_EQ|INE062A01020', 'SBIN', 1)], NFO: [rec('NFO', '43919', 'NSE_FO|43919', 'NIFTY 25000 CE 28 OCT 26', 75)] },
    FYERS: { NSE: [rec('NSE', '3045', 'NSE:SBIN-EQ', 'SBIN-EQ', 1)], NFO: [rec('NFO', '43919', 'NSE:NIFTY26O2825000CE', 'NIFTY26O2825000CE', 75)] },
    ANGEL_ONE: { NSE: [rec('NSE', '3045', 'SBIN-EQ', 'SBIN-EQ', 1)], NFO: [rec('NFO', '43919', 'NIFTY28OCT2625000CE', 'NIFTY28OCT2625000CE', 75)] },
  };
  const loader = (b: string) => async (ex: string) => tables[b]?.[ex] ?? [];
  return new InstrumentDirectory({ ZERODHA: loader('ZERODHA'), UPSTOX: loader('UPSTOX'), FYERS: loader('FYERS'), ANGEL_ONE: loader('ANGEL_ONE') }, { lotSizeSource: 'ZERODHA' });
}

/** The submission may have reached the broker: must be reconciled, never blindly retried. */
const isAmbiguous = (e: unknown) => e instanceof BrokerError && !e.definitelyNotAccepted;

async function expectBrokerError(p: Promise<unknown>, kind: string, code?: string) {
  const e = await p.then(
    () => null,
    (err) => err,
  );
  expect(e, 'expected a BrokerError').toBeInstanceOf(BrokerError);
  expect((e as BrokerError).kind).toBe(kind);
  if (code) expect((e as BrokerError).code).toBe(code);
  return e as BrokerError;
}

// ─────────────────────────── Zerodha ───────────────────────────
describe('Zerodha Kite adapter (mock)', () => {
  const kite = () => new ZerodhaAdapter({ ...rest(), apiBase: mock.base, loginBase: mock.base }, directory());
  const creds = { clientCode: 'AB1234', apiKey: 'kitekey', apiSecret: 'kitesecret' };
  const ctx: BrokerContext = { clientCode: 'AB1234', credentials: creds, tokens: { jwtToken: 'AT1', ...live } };

  it('builds the Kite Connect login URL with the state in redirect_params', () => {
    const url = new URL(kite().getLoginUrl(creds, 'STATE_abc'));
    expect(url.pathname).toBe('/connect/login');
    expect(url.searchParams.get('v')).toBe('3');
    expect(url.searchParams.get('api_key')).toBe('kitekey');
    expect(new URLSearchParams(url.searchParams.get('redirect_params')!).get('state')).toBe('STATE_abc');
  });

  it('exchanges request_token with the documented checksum and returns the profile name hint', async () => {
    mock.on('POST /session/token', { json: { status: 'success', data: { user_id: 'AB1234', user_name: 'Asha Kite', access_token: 'AT9' } } });
    const t = await kite().exchangeAuthCode(creds, { request_token: 'RT1', status: 'success', state: 'x' });
    expect(t.jwtToken).toBe('AT9');
    expect(t.profileHint).toMatchObject({ clientCode: 'AB1234', name: 'Asha Kite' });
    expect(t.expiresAt.getTime()).toBeGreaterThan(Date.now());
    const r = mock.last('POST /session/token');
    expect(r.headers['content-type']).toContain('application/x-www-form-urlencoded');
    expect(r.headers['x-kite-version']).toBe('3');
    expect(r.body).toMatchObject({ api_key: 'kitekey', request_token: 'RT1', checksum: createHash('sha256').update('kitekeyRT1kitesecret').digest('hex') });
  });

  it('password login is refused: Kite needs a browser login', async () => {
    await expectBrokerError(kite().login(creds), 'AUTH', 'OAUTH_REQUIRED');
  });

  it('places a copied Angel order using the Kite tradingsymbol for the same exchange token', async () => {
    mock.on('POST /orders/regular', { json: { status: 'success', data: { order_id: '2510120001' } } });
    const r = await kite().placeOrder(ctx, SBIN);
    expect(r.brokerOrderId).toBe('2510120001');
    const req = mock.last('POST /orders/regular');
    expect(req.headers.authorization).toBe('token kitekey:AT1');
    expect(req.body).toMatchObject({ tradingsymbol: 'SBIN', exchange: 'NSE', transaction_type: 'BUY', order_type: 'LIMIT', product: 'MIS', quantity: '5', price: '800', tag: 'CTABCDEF1234567890' });
  });

  it('maps derivative products and enforces lot multiples', async () => {
    mock.on('POST /orders/regular', { json: { status: 'success', data: { order_id: '1' } } });
    await kite().placeOrder(ctx, NIFTY_OPT);
    expect(mock.last('POST /orders/regular').body).toMatchObject({ tradingsymbol: 'NIFTY26OCT25000CE', exchange: 'NFO', product: 'NRML', quantity: '150' });
    await expectBrokerError(kite().placeOrder(ctx, { ...NIFTY_OPT, quantity: 100 }), 'REJECTED', 'QTY_NOT_LOT_MULTIPLE');
  });

  it('classifies errors: token → AUTH, input → REJECTED, 5xx on placement → ambiguous', async () => {
    mock.on('POST /orders/regular', { status: 403, json: { status: 'error', message: 'Incorrect api_key or access_token.', error_type: 'TokenException' } });
    await expectBrokerError(kite().placeOrder(ctx, SBIN), 'AUTH');
    mock.on('POST /orders/regular', { status: 400, json: { status: 'error', message: 'Invalid price', error_type: 'InputException' } });
    await expectBrokerError(kite().placeOrder(ctx, SBIN), 'REJECTED');
    mock.on('POST /orders/regular', { status: 502, json: { status: 'error', message: 'gateway', error_type: 'NetworkException' } });
    const e = await kite().placeOrder(ctx, SBIN).catch((x) => x);
    expect(isAmbiguous(e)).toBe(true);
  });

  it('a slow response after sending a placement is UNKNOWN (never blindly retried)', async () => {
    mock.on('POST /orders/regular', { delayMs: 800, json: { status: 'success', data: { order_id: '1' } } });
    const e = await kite().placeOrder(ctx, SBIN).catch((x) => x);
    expect(isAmbiguous(e)).toBe(true);
  });

  it('normalizes the order book into the canonical (Angel) vocabulary', async () => {
    mock.on('GET /orders', {
      json: {
        status: 'success',
        data: [
          { order_id: '9', status: 'COMPLETE', tradingsymbol: 'SBIN', exchange: 'NSE', instrument_token: 3045 * 256 + 1, exchange_token: '3045', transaction_type: 'SELL', order_type: 'SL', product: 'CNC', variety: 'regular', price: 790, trigger_price: 791, quantity: 5, filled_quantity: 5, average_price: 790.5, tag: 'CTX', exchange_update_timestamp: '2026-10-12 10:15:01', order_timestamp: '2026-10-12 10:15:00' },
        ],
      },
    });
    const [o] = await kite().getOrderBook(ctx);
    expect(o).toMatchObject({ brokerOrderId: '9', status: 'FILLED', symbol: 'SBIN', symbolToken: '3045', exchange: 'NSE', side: 'SELL', orderType: 'STOPLOSS_LIMIT', productType: 'DELIVERY', averagePrice: 790.5, orderTag: 'CTX', sourceBroker: 'ZERODHA', brokerSymbol: 'SBIN' });
    expect(o.updatedAt).toBe('2026-10-12T04:45:01.000Z');
    expect(normalizeKiteOrder({ order_id: '1', status: 'OPEN', quantity: 10, filled_quantity: 4, exchange: 'NSE', tradingsymbol: 'X' }, 'C').status).toBe('PARTIALLY_FILLED');
  });

  it('reads the profile name', async () => {
    mock.on('GET /user/profile', { json: { status: 'success', data: { user_id: 'AB1234', user_name: 'Asha Kite' } } });
    expect(await kite().getProfile(ctx)).toMatchObject({ clientCode: 'AB1234', name: 'Asha Kite' });
  });
});

// ─────────────────────────── Upstox ───────────────────────────
describe('Upstox adapter (mock)', () => {
  const up = () => new UpstoxAdapter({ ...rest(), apiBase: mock.base, orderBase: `${mock.base}/hft` }, directory());
  const creds = { clientCode: 'UP123', apiKey: 'upkey', apiSecret: 'upsecret' };
  const ctx: BrokerContext = { clientCode: 'UP123', credentials: creds, tokens: { jwtToken: 'UAT', ...live } };

  it('builds the authorization dialog URL and exchanges the code (form-encoded)', async () => {
    const url = new URL(up().getLoginUrl(creds, 'ST', 'https://app.example/cb'));
    expect(url.pathname).toBe('/v2/login/authorization/dialog');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ response_type: 'code', client_id: 'upkey', redirect_uri: 'https://app.example/cb', state: 'ST' });
    mock.on('POST /v2/login/authorization/token', { json: { access_token: 'UAT2', user_id: 'UP123', user_name: 'Ravi Up' } });
    const t = await up().exchangeAuthCode(creds, { code: 'C0DE', state: 'ST' }, 'https://app.example/cb');
    expect(t).toMatchObject({ jwtToken: 'UAT2', profileHint: { clientCode: 'UP123', name: 'Ravi Up' } });
    expect(mock.last().body).toMatchObject({ code: 'C0DE', client_id: 'upkey', client_secret: 'upsecret', redirect_uri: 'https://app.example/cb', grant_type: 'authorization_code' });
  });

  it('places orders on the HFT base with the instrument key (equity via master, F&O directly)', async () => {
    mock.on('POST /hft/v3/order/place', { json: { status: 'success', data: { order_ids: ['UPO1'] } } });
    expect((await up().placeOrder(ctx, SBIN)).brokerOrderId).toBe('UPO1');
    const r = mock.last();
    expect(r.headers.authorization).toBe('Bearer UAT');
    expect(r.body).toMatchObject({ instrument_token: 'NSE_EQ|INE062A01020', quantity: 5, product: 'I', order_type: 'LIMIT', transaction_type: 'BUY', price: 800, tag: 'CTABCDEF1234567890', is_amo: false, slice: false });
    await up().placeOrder(ctx, NIFTY_OPT);
    expect(mock.last().body).toMatchObject({ instrument_token: 'NSE_FO|43919', product: 'D', quantity: 150 });
  });

  it('maps errors and the lowercase order statuses', async () => {
    mock.on('POST /hft/v3/order/place', { status: 401, json: { status: 'error', errors: [{ errorCode: 'UDAPI100050', message: 'Invalid token used to access API' }] } });
    await expectBrokerError(up().placeOrder(ctx, SBIN), 'AUTH');
    mock.on('POST /hft/v3/order/place', { status: 400, json: { status: 'error', errors: [{ errorCode: 'UDAPI1026', message: 'Instrument key is invalid' }] } });
    await expectBrokerError(up().placeOrder(ctx, SBIN), 'REJECTED');
    const o = normalizeUpstoxOrder({ order_id: 'U1', status: 'complete', instrument_token: 'NSE_FO|43919', trading_symbol: 'NIFTY', exchange: 'NFO', transaction_type: 'BUY', order_type: 'SL-M', product: 'D', quantity: 75, filled_quantity: 75, average_price: 101.5, tag: 'CTT', order_timestamp: '2026-10-12 09:30:00' }, 'UP123');
    expect(o).toMatchObject({ status: 'FILLED', symbolToken: '43919', exchange: 'NFO', orderType: 'STOPLOSS_MARKET', productType: 'CARRYFORWARD', sourceBroker: 'UPSTOX', brokerSymbol: 'NSE_FO|43919' });
    expect(normalizeUpstoxOrder({ order_id: 'U2', status: 'rejected', status_message: 'RMS: margin', exchange: 'NSE', instrument_token: 'NSE_EQ|INE062A01020', quantity: 1 }, 'C')).toMatchObject({ status: 'REJECTED', rejectionReason: 'RMS: margin' });
  });
});

// ─────────────────────────── Fyers ───────────────────────────
describe('Fyers adapter (mock)', () => {
  const fy = () => new FyersAdapter({ ...rest(), apiBase: mock.base }, directory());
  const creds = { clientCode: 'XA12345', apiKey: 'ABCD1234-100', apiSecret: 'fysecret', pin: '1234' };
  const ctx: BrokerContext = { clientCode: 'XA12345', credentials: creds, tokens: { jwtToken: 'FAT', refreshToken: 'FRT', ...live } };

  it('hashes "appId:secret" and validates the auth code', async () => {
    expect(fyersAppIdHash('ABCD1234-100', 'fysecret')).toBe(createHash('sha256').update('ABCD1234-100:fysecret').digest('hex'));
    const url = new URL(fy().getLoginUrl(creds, 'ST', 'https://app.example/cb'));
    expect(url.pathname).toBe('/generate-authcode');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ client_id: 'ABCD1234-100', redirect_uri: 'https://app.example/cb', response_type: 'code', state: 'ST' });
    mock.on('POST /validate-authcode', { json: { s: 'ok', code: 200, access_token: 'FAT2', refresh_token: 'FRT2' } });
    const t = await fy().exchangeAuthCode(creds, { s: 'ok', auth_code: 'AC', state: 'ST' }, 'https://app.example/cb');
    expect(t).toMatchObject({ jwtToken: 'FAT2', refreshToken: 'FRT2' });
    expect(mock.last().body).toMatchObject({ grant_type: 'authorization_code', appIdHash: fyersAppIdHash('ABCD1234-100', 'fysecret'), code: 'AC' });
  });

  it('renews with the refresh token + PIN, and demands a browser login without them', async () => {
    mock.on('POST /validate-refresh-token', { json: { s: 'ok', code: 200, access_token: 'FAT3' } });
    const t = await fy().refreshSession(ctx);
    expect(t.jwtToken).toBe('FAT3');
    expect(t.refreshToken).toBe('FRT'); // kept for the next renewal
    expect(mock.last().body).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'FRT', pin: '1234' });
    await expectBrokerError(fy().refreshSession({ ...ctx, credentials: { ...creds, pin: undefined } }), 'AUTH', 'OAUTH_REQUIRED');
  });

  it('places with the Fyers ticker and numeric order type/side', async () => {
    mock.on('POST /orders/sync', { json: { s: 'ok', code: 1101, message: 'Order submitted', id: 'FY1' } });
    expect((await fy().placeOrder(ctx, SBIN)).brokerOrderId).toBe('FY1');
    const r = mock.last();
    expect(r.headers.authorization).toBe('ABCD1234-100:FAT');
    expect(r.body).toMatchObject({ symbol: 'NSE:SBIN-EQ', qty: 5, type: 1, side: 1, productType: 'INTRADAY', limitPrice: 800, stopPrice: 0, validity: 'DAY', offlineOrder: false, orderTag: 'CTABCDEF1234567890' });
  });

  it('normalizes the order book (numeric statuses, "N:" tag prefix, fyToken)', async () => {
    expect([mapFyersStatus(2, 0, 1), mapFyersStatus(1, 0, 1), mapFyersStatus(5, 0, 1), mapFyersStatus(6, 0, 10), mapFyersStatus(6, 4, 10), mapFyersStatus(4, 0, 1)]).toEqual(['FILLED', 'CANCELLED', 'REJECTED', 'OPEN', 'PARTIALLY_FILLED', 'PENDING']);
    const o = normalizeFyersOrder({ id: 'FY9', status: 2, qty: 5, filledQty: 5, tradedPrice: 801, limitPrice: 800, stopPrice: 0, type: 1, side: -1, productType: 'CNC', symbol: 'NSE:SBIN-EQ', fyToken: '101000000003045', exchange: 10, segment: 10, orderTag: '1:CTABC', orderDateTime: '12-Oct-2026 10:15:00' }, 'XA12345');
    expect(o).toMatchObject({ brokerOrderId: 'FY9', status: 'FILLED', side: 'SELL', exchange: 'NSE', productType: 'DELIVERY', orderType: 'LIMIT', orderTag: 'CTABC', averagePrice: 801, sourceBroker: 'FYERS', brokerSymbol: 'NSE:SBIN-EQ' });
    expect(o.updatedAt).toBe('2026-10-12T04:45:00.000Z');
  });
});

// ─────────────────────────── Dhan ───────────────────────────
describe('Dhan adapter (mock)', () => {
  const dh = () => new DhanAdapter({ ...rest(), apiBase: `${mock.base}/v2`, authBase: mock.base }, directory());
  const ctx: BrokerContext = { clientCode: '1100001234', credentials: { clientCode: '1100001234', pin: '4321' }, tokens: { jwtToken: 'DAT', ...live } };

  it('generates a token with client id + PIN + TOTP and returns the holder name', async () => {
    mock.on('POST /app/generateAccessToken', { json: { dhanClientId: '1100001234', dhanClientName: 'Meera Dhan', accessToken: 'DAT1', expiryTime: '2026-10-13T09:00:00.000' } });
    const t = await dh().login({ clientCode: '1100001234', pin: '4321' }, { totp: '123456' });
    expect(t).toMatchObject({ jwtToken: 'DAT1', profileHint: { clientCode: '1100001234', name: 'Meera Dhan' } });
    expect(t.expiresAt.toISOString()).toBe('2026-10-13T03:29:00.000Z'); // IST → UTC, minus a 1-minute margin
    expect(mock.last().query).toEqual({ dhanClientId: '1100001234', pin: '4321', totp: '123456' });
  });

  it('asks for a TOTP when none can be generated, and accepts a pasted access token instead', async () => {
    await expectBrokerError(dh().login({ clientCode: 'C', pin: '1' }), 'AUTH', 'TOTP_REQUIRED');
    const t = await dh().login({ clientCode: 'C', accessToken: 'PASTED' });
    expect(t.jwtToken).toBe('PASTED');
  });

  it('places with securityId = exchange token (no master needed) and Dhan headers', async () => {
    mock.on('POST /v2/orders', { json: { orderId: 'DH1', orderStatus: 'TRANSIT' } });
    expect((await dh().placeOrder(ctx, NIFTY_OPT)).brokerOrderId).toBe('DH1');
    const r = mock.last();
    expect(r.headers['access-token']).toBe('DAT');
    expect(r.headers['client-id']).toBe('1100001234');
    expect(r.body).toMatchObject({ dhanClientId: '1100001234', correlationId: 'CTABCDEF1234567890', transactionType: 'BUY', exchangeSegment: 'NSE_FNO', productType: 'MARGIN', orderType: 'LIMIT', validity: 'DAY', securityId: '43919', quantity: 150, price: 800, afterMarketOrder: false });
  });

  it('classifies DH-9xx errors (mutating server errors are UNKNOWN, reads are retryable)', async () => {
    mock.on('POST /v2/orders', { status: 429, json: { errorType: 'Rate_Limit', errorCode: 'DH-904', errorMessage: 'Too many requests' } });
    await expectBrokerError(dh().placeOrder(ctx, SBIN), 'RATE_LIMITED');
    mock.on('POST /v2/orders', { status: 400, json: { errorType: 'Input_Exception', errorCode: 'DH-905', errorMessage: 'Missing required fields' } });
    await expectBrokerError(dh().placeOrder(ctx, SBIN), 'REJECTED', 'DH-905');
    mock.on('POST /v2/orders', { status: 401, json: { errorType: 'Invalid_Authentication', errorCode: 'DH-901', errorMessage: 'Client ID or access token invalid' } });
    await expectBrokerError(dh().placeOrder(ctx, SBIN), 'AUTH');
    mock.on('POST /v2/orders', { status: 500, json: { errorType: 'Internal_Server_Error', errorCode: 'DH-908', errorMessage: 'server' } });
    await expectBrokerError(dh().placeOrder(ctx, SBIN), 'UNKNOWN');
    mock.on('GET /v2/orders', { status: 500, json: { errorType: 'Internal_Server_Error', errorCode: 'DH-908', errorMessage: 'server' } });
    await expectBrokerError(dh().getOrderBook(ctx), 'SERVER_ERROR');
  });

  it('normalizes orders and gets lot sizes from the shared directory', async () => {
    mock.on('GET /v2/orders', { json: [{ dhanClientId: '1100001234', orderId: 'DH9', correlationId: 'CTQ', orderStatus: 'PART_TRADED', transactionType: 'SELL', exchangeSegment: 'NSE_FNO', productType: 'INTRADAY', orderType: 'STOP_LOSS', validity: 'DAY', tradingSymbol: 'NIFTY-Oct2026-25000-CE', securityId: '43919', quantity: 150, filledQty: 75, price: 90, triggerPrice: 91, averageTradedPrice: 90.2, updateTime: '2026-10-12 11:00:00' }] });
    const [o] = await dh().getOrderBook(ctx);
    expect(o).toMatchObject({ brokerOrderId: 'DH9', status: 'PARTIALLY_FILLED', exchange: 'NFO', symbolToken: '43919', orderType: 'STOPLOSS_LIMIT', productType: 'INTRADAY', orderTag: 'CTQ', lotSize: 75, sourceBroker: 'DHAN' });
    expect(normalizeDhanOrder({ orderId: '1', orderStatus: 'TRADED', exchangeSegment: 'NSE_EQ', quantity: 1, filledQty: 1, securityId: '3045' }, 'C').status).toBe('FILLED');
  });

  it('getProfile verifies the client id (Dhan has no name there: it comes from the token call)', async () => {
    mock.on('GET /v2/profile', { json: { dhanClientId: '1100001234', tokenValidity: '13/10/2026 09:00' } });
    expect(await dh().getProfile(ctx)).toEqual({ clientCode: '1100001234', name: undefined });
  });
});

// ─────────────────────── Cross-broker mapping ───────────────────────
describe('cross-broker instrument mapping', () => {
  it('copies a Zerodha master order to an Angel child via the exchange token', async () => {
    const angel = new AngelOneAdapter({ apiBase: mock.base, orderWsUrl: 'ws://127.0.0.1:1', clientLocalIp: '10.0.0.5', clientPublicIp: '203.0.113.7', macAddress: 'AA:BB:CC:DD:EE:FF', timeoutMs: 400, maxOrdersPerSecond: 8 }, directory());
    mock.on('POST /rest/secure/angelbroking/order/v1/placeOrder', { json: { status: true, message: 'SUCCESS', errorcode: '', data: { orderid: 'A1', uniqueorderid: 'u' } } });
    const ctx: BrokerContext = { clientCode: 'C1', credentials: { clientCode: 'C1', apiKey: 'K', pin: '1' }, tokens: { jwtToken: 'J', ...live } };
    await angel.placeOrder(ctx, { ...NIFTY_OPT, symbol: 'NIFTY26OCT25000CE', sourceBroker: 'ZERODHA', brokerSymbol: 'NIFTY26OCT25000CE' });
    expect(mock.last().body).toMatchObject({ tradingsymbol: 'NIFTY28OCT2625000CE', symboltoken: '43919', exchange: 'NFO' });
    expect(normalizeAngelOrder({ orderid: '1', tradingsymbol: 'SBIN-EQ', symboltoken: '3045', exchange: 'NSE', status: 'open', quantity: '1' } as never, 'C1')).toMatchObject({ sourceBroker: 'ANGEL_ONE', brokerSymbol: 'SBIN-EQ' });
  });

  it('refuses safely when the instrument cannot be mapped (REJECTED, never a guess)', async () => {
    const kite = new ZerodhaAdapter({ ...rest(), apiBase: mock.base, loginBase: mock.base }, directory());
    const ctx: BrokerContext = { clientCode: 'AB1', credentials: { clientCode: 'AB1', apiKey: 'k', apiSecret: 's' }, tokens: { jwtToken: 'T', ...live } };
    await expectBrokerError(kite.placeOrder(ctx, { ...SBIN, symbolToken: '999999' }), 'REJECTED', 'INSTRUMENT_NOT_FOUND');
    await expectBrokerError(kite.placeOrder(ctx, { ...SBIN, symbolToken: null }), 'REJECTED', 'INSTRUMENT_UNMAPPED');
    await expectBrokerError(kite.placeOrder(ctx, { ...SBIN, exchange: 'MCX' }), 'REJECTED', 'UNSUPPORTED_EXCHANGE');
    const noDir = new ZerodhaAdapter({ ...rest(), apiBase: mock.base, loginBase: mock.base });
    await expectBrokerError(noDir.placeOrder(ctx, SBIN), 'REJECTED', 'INSTRUMENT_MASTER_MISSING');
    expect(mock.seen).toHaveLength(0); // nothing was sent to the broker
  });

  it('same-broker copies use the master symbol directly (no master download)', async () => {
    const kite = new ZerodhaAdapter({ ...rest(), apiBase: mock.base, loginBase: mock.base }); // no directory
    mock.on('POST /orders/regular', { json: { status: 'success', data: { order_id: '5' } } });
    const ctx: BrokerContext = { clientCode: 'AB1', credentials: { clientCode: 'AB1', apiKey: 'k', apiSecret: 's' }, tokens: { jwtToken: 'T', ...live } };
    await kite.placeOrder(ctx, { ...SBIN, symbol: 'SBIN', sourceBroker: 'ZERODHA', brokerSymbol: 'SBIN' });
    expect(mock.last().body).toMatchObject({ tradingsymbol: 'SBIN' });
  });

  it('directory: caches, keeps the last good copy on refresh failure, and reports lot sizes', async () => {
    let calls = 0;
    let fail = false;
    const dir = new InstrumentDirectory(
      {
        ZERODHA: async (ex) => {
          calls++;
          if (fail) throw new Error('download failed');
          return ex === 'NFO' ? [{ exchange: 'NFO', token: '43919', brokerSymbol: 'N', symbol: 'N', lotSize: 75 }] : [];
        },
      },
      { ttlMs: 1, lotSizeSource: 'ZERODHA' },
    );
    expect(await dir.lotSize('ZERODHA', 'NFO', '43919')).toBe(75);
    expect(await dir.lotSize('DHAN', 'NFO', '43919')).toBe(75); // falls back to the lot-size source
    expect(await dir.lotSize('DHAN', 'NSE', '3045')).toBe(1); // cash
    await new Promise((r) => setTimeout(r, 5));
    fail = true;
    expect((await dir.byToken('ZERODHA', 'NFO', '43919'))?.lotSize).toBe(75); // stale but usable
    expect(calls).toBeGreaterThanOrEqual(2);
    const empty = new InstrumentDirectory({ ZERODHA: async () => { throw new Error('offline'); } });
    await expectBrokerError(empty.byToken('ZERODHA', 'NSE', '1'), 'NETWORK_BEFORE_SEND');
  });

  it('parses the public instrument files', () => {
    const kiteCsv = 'instrument_token,exchange_token,tradingsymbol,name,last_price,expiry,strike,tick_size,lot_size,instrument_type,segment,exchange\n779521,3045,SBIN,STATE BANK OF INDIA,0,,0,0.05,1,EQ,NSE,NSE\n11243266,43919,NIFTY26OCT25000CE,NIFTY,0,2026-10-28,25000,0.05,75,CE,NFO-OPT,NFO\n';
    expect(parseKiteInstruments(kiteCsv, 'NFO')).toEqual([{ exchange: 'NFO', token: '43919', brokerSymbol: 'NIFTY26OCT25000CE', symbol: 'NIFTY26OCT25000CE', lotSize: 75 }]);
    expect(parseUpstoxInstruments([{ segment: 'NSE_EQ', instrument_key: 'NSE_EQ|INE062A01020', exchange_token: '3045', trading_symbol: 'SBIN', lot_size: 1 }, { segment: 'NSE_FO', instrument_key: 'NSE_FO|43919', exchange_token: '43919', lot_size: 75 }], 'NSE')).toEqual([{ exchange: 'NSE', token: '3045', brokerSymbol: 'NSE_EQ|INE062A01020', symbol: 'SBIN', lotSize: 1 }]);
    const fyCsv = '10100000003045,STATE BANK OF INDIA,0,1,0.05,INE062A01020,0915-1530|1815-1915:,2026-10-12,,NSE:SBIN-EQ,10,10,3045,SBIN,3045,-1.0,XX,101000000003045,None,0,0\n';
    expect(parseFyersSymbolCsv(fyCsv, 'NSE')).toEqual([{ exchange: 'NSE', token: '3045', brokerSymbol: 'NSE:SBIN-EQ', symbol: 'SBIN-EQ', lotSize: 1 }]);
  });
});

// ─────────────────────── Shared broker metadata ───────────────────────
describe('broker metadata and credential validation', () => {
  it('requires the right credentials per broker', () => {
    expect(credentialProblems('ANGEL_ONE', { apiKey: 'k', pin: '1' })).toEqual([]);
    expect(credentialProblems('ANGEL_ONE', { apiKey: 'k' }).length).toBeGreaterThan(0);
    expect(credentialProblems('ZERODHA', { apiKey: 'k', apiSecret: 's' })).toEqual([]);
    expect(credentialProblems('ZERODHA', { apiKey: 'k' }).length).toBeGreaterThan(0);
    expect(credentialProblems('UPSTOX', { apiKey: 'k', apiSecret: 's' })).toEqual([]);
    expect(credentialProblems('FYERS', { apiKey: 'ABCD1234-100', apiSecret: 's' })).toEqual([]);
    expect(credentialProblems('DHAN', { pin: '1234' })).toEqual([]);
    expect(credentialProblems('DHAN', { accessToken: 'eyJ...' })).toEqual([]);
    expect(credentialProblems('DHAN', {}).length).toBeGreaterThan(0);
    expect(credentialProblems('PAPER', undefined)).toEqual([]);
  });

  it('placeholder names, callback paths and secret redaction', () => {
    expect(placeholderDisplayName('ZERODHA', 'AB••34')).toContain('Zerodha');
    expect(brokerCallbackPath('FYERS')).toBe('/api/v1/broker-auth/callback/fyers');
    expect(sanitize({ apiSecret: 'x', accessToken: 'y', request_token: 'z', auth_code: 'a', code: 'b', checksum: 'c', appIdHash: 'd', name: 'ok' })).toEqual({ apiSecret: '[REDACTED]', accessToken: '[REDACTED]', request_token: '[REDACTED]', auth_code: '[REDACTED]', code: '[REDACTED]', checksum: '[REDACTED]', appIdHash: '[REDACTED]', name: 'ok' });
  });
});
