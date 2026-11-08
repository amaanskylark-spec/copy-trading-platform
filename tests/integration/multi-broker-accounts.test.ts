/**
 * Multi-broker accounts through the real API against mock brokers:
 *  - display name: optional → follows the broker profile; a user-typed name is never overwritten
 *  - Dhan password+TOTP connect, client-code mismatch protection
 *  - Zerodha browser login: single-use hashed state, public callback, replay refused, cross-user safety
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { decryptJson } from '@ct/engine';
import { db, makeEngine, resetDb, type Engine } from '../helpers/harness';
import { makeApi, register, type Client } from '../helpers/api';
import { MockBroker } from '../helpers/mock-broker';

const mock = new MockBroker();
let e: Engine;
let api: ReturnType<typeof makeApi>;

beforeAll(async () => {
  await mock.start();
});
afterAll(() => mock.stop());

beforeEach(async () => {
  await resetDb();
  mock.reset();
  e = makeEngine({
    ZERODHA_API_BASE: mock.base,
    ZERODHA_LOGIN_BASE: mock.base,
    DHAN_API_BASE: `${mock.base}/v2`,
    DHAN_AUTH_BASE: mock.base,
    INSTRUMENT_MASTERS_ENABLED: false,
    BROKER_HTTP_TIMEOUT_MS: 2000,
  });
  api = makeApi(e, { PUBLIC_BASE_URL: 'https://copy.example.com' });
});

const DHAN_ID = '1100001234';
function dhanReplies(name: string, clientId = DHAN_ID) {
  mock.on('POST /app/generateAccessToken', (r) =>
    r.query.totp === '123456'
      ? { json: { dhanClientId: clientId, dhanClientName: name, accessToken: `tok-${name}`, expiryTime: '2099-01-01T09:00:00.000' } }
      : { status: 400, json: { status: 'error', message: 'Invalid TOTP' } },
  );
  mock.on('GET /v2/profile', { json: { dhanClientId: clientId } });
}

async function addDhan(c: Client, extra: Record<string, unknown> = {}) {
  const res = await c.post('/accounts', { broker: 'DHAN', accountRole: 'CHILD', clientCode: DHAN_ID, credentials: { pin: '4321' }, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data as { id: string; displayName: string; displayNameSource: string; brokerProfileName: string | null; authType: string };
}

describe('display name from the broker', () => {
  it('an account added without a name takes the broker profile name on connect, and keeps following it', async () => {
    const c = await register(api.agent, 'name');
    const a = await addDhan(c);
    expect(a.displayNameSource).toBe('BROKER');
    expect(a.displayName).toContain('Dhan'); // placeholder until the first connect
    expect(a.brokerProfileName).toBeNull();
    expect(a.authType).toBe('PASSWORD_TOTP');

    dhanReplies('Meera Shah');
    const v = await c.post(`/accounts/${a.id}/verify`, { totp: '123456' });
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    expect(v.body.data).toMatchObject({ connectionStatus: 'CONNECTED', displayName: 'Meera Shah', brokerProfileName: 'Meera Shah', displayNameSource: 'BROKER' });

    // Broker-side name change is followed while the source is BROKER.
    dhanReplies('Meera S Shah');
    const r = await c.post(`/accounts/${a.id}/reconnect`, { totp: '123456' });
    expect(r.body.data.displayName).toBe('Meera S Shah');
  });

  it('a user-set name is never overwritten; "use broker name" switches back', async () => {
    const c = await register(api.agent, 'name2');
    const a = await addDhan(c, { displayName: 'Mom — F&O' });
    expect(a).toMatchObject({ displayName: 'Mom — F&O', displayNameSource: 'USER' });
    dhanReplies('Meera Shah');
    const v = await c.post(`/accounts/${a.id}/verify`, { totp: '123456' });
    expect(v.body.data).toMatchObject({ displayName: 'Mom — F&O', displayNameSource: 'USER', brokerProfileName: 'Meera Shah' });

    const back = await c.patch(`/accounts/${a.id}`, { useBrokerName: true });
    expect(back.status).toBe(200);
    expect(back.body.data).toMatchObject({ displayName: 'Meera Shah', displayNameSource: 'BROKER' });

    const renamed = await c.patch(`/accounts/${a.id}`, { displayName: 'Mom' });
    expect(renamed.body.data).toMatchObject({ displayName: 'Mom', displayNameSource: 'USER' });
    dhanReplies('Somebody Else Name');
    const r = await c.post(`/accounts/${a.id}/reconnect`, { totp: '123456' });
    expect(r.body.data).toMatchObject({ displayName: 'Mom', brokerProfileName: 'Somebody Else Name' });

    const audits = await db.auditLog.findMany({ where: { entityId: a.id, action: 'account.updated' } });
    expect(audits.length).toBe(2);
  });

  it('validates credentials per broker and never returns them', async () => {
    const c = await register(api.agent, 'creds');
    const bad = await c.post('/accounts', { broker: 'DHAN', accountRole: 'CHILD', clientCode: DHAN_ID, credentials: {} });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
    const badKite = await c.post('/accounts', { broker: 'ZERODHA', accountRole: 'CHILD', clientCode: 'AB1234', credentials: { apiKey: 'k' } });
    expect(badKite.status).toBe(400);
    const a = await addDhan(c);
    // Partial replacement keeps the other stored fields (PIN stays, TOTP secret is added).
    const partial = await c.patch(`/accounts/${a.id}`, { credentials: { totpSecret: 'JBSWY3DPEHPK3PXP' } });
    expect(partial.status, JSON.stringify(partial.body)).toBe(200);
    const merged = decryptJson<Record<string, string>>((await db.brokerAccount.findUniqueOrThrow({ where: { id: a.id } })).encryptedCredentials!, e.cfg.CREDENTIALS_ENCRYPTION_KEY);
    expect(merged).toMatchObject({ pin: '4321', totpSecret: 'JBSWY3DPEHPK3PXP' });
    const list = await c.get('/accounts');
    expect(JSON.stringify(list.body)).not.toContain('4321');
    const row = await db.brokerAccount.findUniqueOrThrow({ where: { id: a.id } });
    expect(row.encryptedCredentials).not.toContain('4321');
  });

  it('missing TOTP → 422 TOTP_REQUIRED (status untouched); wrong account → refused and EXPIRED', async () => {
    const c = await register(api.agent, 'dh');
    const a = await addDhan(c);
    const noTotp = await c.post(`/accounts/${a.id}/verify`, {});
    expect(noTotp.status).toBe(422);
    expect(noTotp.body.error.code).toBe('TOTP_REQUIRED');
    expect((await db.brokerAccount.findUniqueOrThrow({ where: { id: a.id } })).connectionStatus).toBe('NOT_VERIFIED');

    dhanReplies('Other Person', '1100009999');
    const mismatch = await c.post(`/accounts/${a.id}/verify`, { totp: '123456' });
    expect(mismatch.status).toBe(502);
    expect(mismatch.body.error.message).toMatch(/different Dhan account/);
    const row = await db.brokerAccount.findUniqueOrThrow({ where: { id: a.id } });
    expect(row.connectionStatus).toBe('EXPIRED');
    expect(row.brokerProfileName).toBeNull();
    expect(await db.brokerSession.count({ where: { accountId: a.id } })).toBe(0);
  });
});

describe('browser login (Zerodha) with a single-use state', () => {
  const KEY = 'kitekey';
  const SECRET = 'kitesecret';

  function kiteReplies(userId = 'AB1234', name = 'Asha Rao') {
    mock.on('POST /session/token', (r) => {
      const expected = createHash('sha256').update(`${KEY}${r.body.request_token}${SECRET}`).digest('hex');
      return r.body.checksum === expected
        ? { json: { status: 'success', data: { user_id: userId, user_name: name, access_token: 'kite-access' } } }
        : { status: 403, json: { status: 'error', message: 'Invalid checksum', error_type: 'TokenException' } };
    });
    mock.on('GET /user/profile', { json: { status: 'success', data: { user_id: userId, user_name: name } } });
  }

  async function addKite(c: Client) {
    const res = await c.post('/accounts', { broker: 'ZERODHA', accountRole: 'MASTER', clientCode: 'ab1234', credentials: { apiKey: KEY, apiSecret: SECRET } });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data as { id: string; authType: string };
  }

  async function start(c: Client, id: string) {
    const s = await c.post(`/accounts/${id}/oauth/start`);
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    const url = new URL(s.body.data.url);
    const state = new URLSearchParams(url.searchParams.get('redirect_params')!).get('state')!;
    return { state, url, redirectUri: s.body.data.redirectUri as string };
  }

  it('connect without a browser login → 409 OAUTH_REQUIRED; redirect URL comes from PUBLIC_BASE_URL', async () => {
    const c = await register(api.agent, 'kite0');
    const a = await addKite(c);
    expect(a.authType).toBe('OAUTH');
    const v = await c.post(`/accounts/${a.id}/verify`, {});
    expect(v.status).toBe(409);
    expect(v.body.error.code).toBe('OAUTH_REQUIRED');
    const info = await c.get('/accounts/broker-auth-info');
    expect(info.body.data.redirectUris).toMatchObject({ ZERODHA: 'https://copy.example.com/api/v1/broker-auth/callback/zerodha', UPSTOX: expect.any(String), FYERS: expect.any(String) });
    expect(info.body.data.redirectUris.DHAN).toBeUndefined();
  });

  it('full flow: start → broker redirects to the public callback → connected with the broker name; replay refused', async () => {
    const c = await register(api.agent, 'kite1');
    const a = await addKite(c);
    const { state, url, redirectUri } = await start(c, a.id);
    expect(url.origin).toBe(mock.base);
    expect(url.searchParams.get('api_key')).toBe(KEY);
    expect(redirectUri).toBe('https://copy.example.com/api/v1/broker-auth/callback/zerodha');
    // Only the hash of the state is stored.
    const stored = await db.brokerAuthState.findMany({ where: { accountId: a.id } });
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain(state);

    kiteReplies();
    const cb = await api.agent.get(`/api/v1/broker-auth/callback/zerodha?action=login&type=login&status=success&request_token=RT42&state=${encodeURIComponent(state)}`);
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe(`/accounts?broker_auth=ok&account=${a.id}`);
    expect(cb.headers['cache-control']).toBe('no-store');

    const acc = (await c.get('/accounts')).body.data.find((x: { id: string }) => x.id === a.id);
    expect(acc).toMatchObject({ connectionStatus: 'CONNECTED', displayName: 'Asha Rao', displayNameSource: 'BROKER', brokerProfileName: 'Asha Rao' });
    const sess = await db.brokerSession.findUniqueOrThrow({ where: { accountId: a.id } });
    const tokens = decryptJson<Record<string, unknown>>(sess.encryptedTokens, e.cfg.CREDENTIALS_ENCRYPTION_KEY);
    expect(tokens.jwtToken).toBe('kite-access');
    expect(tokens.profileHint).toBeUndefined();

    // Replaying the same callback does nothing.
    const replay = await api.agent.get(`/api/v1/broker-auth/callback/zerodha?status=success&request_token=RT43&state=${encodeURIComponent(state)}`);
    expect(replay.status).toBe(302);
    expect(replay.headers.location).toMatch(/broker_auth=error/);
    expect(mock.seen.filter((s) => s.path === '/session/token')).toHaveLength(1);
  });

  it('forged or missing state, wrong broker path, and other users are all refused', async () => {
    const c = await register(api.agent, 'kite2');
    const other = await register(api.agent, 'kite3');
    const a = await addKite(c);
    const { state } = await start(c, a.id);
    kiteReplies();
    const forged = await api.agent.get('/api/v1/broker-auth/callback/zerodha?status=success&request_token=X&state=forged');
    expect(forged.headers.location).toMatch(/broker_auth=error/);
    const noState = await api.agent.get('/api/v1/broker-auth/callback/zerodha?status=success&request_token=X');
    expect(noState.headers.location).toMatch(/broker_auth=error/);
    const wrongBroker = await api.agent.get(`/api/v1/broker-auth/callback/upstox?code=X&state=${encodeURIComponent(state)}`);
    expect(wrongBroker.headers.location).toMatch(/broker_auth=error/);
    const dhanPath = await api.agent.get(`/api/v1/broker-auth/callback/dhan?state=${encodeURIComponent(state)}`);
    expect(dhanPath.headers.location).toMatch(/broker_auth=error/);
    expect(mock.seen.filter((s) => s.path === '/session/token')).toHaveLength(0);
    // Another user cannot start a login for this account.
    expect((await other.post(`/accounts/${a.id}/oauth/start`)).status).toBe(404);
    // The original state is still valid (the wrong-broker attempt did not consume it).
    const ok = await api.agent.get(`/api/v1/broker-auth/callback/zerodha?status=success&request_token=RT&state=${encodeURIComponent(state)}`);
    expect(ok.headers.location).toBe(`/accounts?broker_auth=ok&account=${a.id}`);
  });

  it('logging in to a different Zerodha account than the one added is refused', async () => {
    const c = await register(api.agent, 'kite4');
    const a = await addKite(c);
    const { state } = await start(c, a.id);
    kiteReplies('ZZ9999', 'Someone Else');
    const cb = await api.agent.get(`/api/v1/broker-auth/callback/zerodha?status=success&request_token=RT&state=${encodeURIComponent(state)}`);
    expect(cb.headers.location).toMatch(/broker_auth=error/);
    expect(new URLSearchParams(cb.headers.location.split('?')[1]).get('message')).toMatch(/different Zerodha account/);
    const row = await db.brokerAccount.findUniqueOrThrow({ where: { id: a.id } });
    expect(row.connectionStatus).toBe('EXPIRED');
    expect(await db.brokerSession.count({ where: { accountId: a.id } })).toBe(0);
  });

  it('oauth/start is refused for password brokers', async () => {
    const c = await register(api.agent, 'kite5');
    const d = await addDhan(c);
    const s = await c.post(`/accounts/${d.id}/oauth/start`);
    expect(s.status).toBe(422);
    expect(s.body.error.code).toBe('NOT_OAUTH_BROKER');
  });
});
