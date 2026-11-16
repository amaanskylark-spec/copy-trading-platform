import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { createApp } from '../../apps/api/src/app';
import { loadApiConfig } from '../../apps/api/src/config';
import type { ApiDeps } from '../../apps/api/src/deps';
import { createLogger } from '@ct/engine';
import { db, type Engine } from './harness';

export const PASSWORD = 'Str0ng-Test-Pass';

/** Dev-preview settings from .env must not leak into tests; tests opt in explicitly. */
const DEV_ONLY_DEFAULTS = { WEB_DIST_DIR: undefined, FRAME_ANCESTORS: undefined, COOKIE_SECURE: false };

export function makeApi(e: Engine, cfgOverrides: Record<string, unknown> = {}, extra: Pick<ApiDeps, 'market'> = {}) {
  const app = createApp({ db, cfg: loadApiConfig({ ALLOW_REGISTRATION: true, ...DEV_ONLY_DEFAULTS, ...cfgOverrides }), ecfg: e.cfg, brokers: e.brokers, log: createLogger('api-test'), ...extra });
  const agent = request(app);
  return { app, agent };
}

export interface Client {
  userId: string;
  email: string;
  token: string;
  get: (url: string) => request.Test;
  post: (url: string, body?: object) => request.Test;
  put: (url: string, body?: object) => request.Test;
  patch: (url: string, body?: object) => request.Test;
  del: (url: string) => request.Test;
}

export async function register(agent: ReturnType<typeof request>, label = 'api'): Promise<Client> {
  const email = `${label}-${randomUUID().slice(0, 8)}@test.local`;
  const res = await agent.post('/api/v1/auth/register').send({ email, password: PASSWORD });
  if (res.status !== 201) throw new Error(`register failed ${res.status} ${JSON.stringify(res.body)}`);
  const token: string = res.body.data.accessToken;
  const auth = (t: request.Test) => t.set('Authorization', `Bearer ${token}`);
  return {
    userId: res.body.data.user.id,
    email,
    token,
    get: (u) => auth(agent.get(`/api/v1${u}`)),
    post: (u, b = {}) => auth(agent.post(`/api/v1${u}`)).send(b),
    put: (u, b = {}) => auth(agent.put(`/api/v1${u}`)).send(b),
    patch: (u, b = {}) => auth(agent.patch(`/api/v1${u}`)).send(b),
    del: (u) => auth(agent.delete(`/api/v1${u}`)),
  };
}

let seq = 0;
export async function apiAccount(c: Client, role: 'MASTER' | 'CHILD', extra: Record<string, unknown> = {}) {
  seq++;
  const res = await c.post('/accounts', { broker: 'PAPER', accountRole: role, clientCode: `AP${Date.now().toString(36).toUpperCase()}${seq}`, displayName: `${role} ${seq}`, automationEligible: role === 'CHILD', ...extra });
  if (res.status !== 201) throw new Error(`account create failed ${res.status} ${JSON.stringify(res.body)}`);
  // PAPER accounts are connected through the normal verify endpoint.
  const v = await c.post(`/accounts/${res.body.data.id}/verify`);
  if (v.status !== 200) throw new Error(`verify failed ${v.status} ${JSON.stringify(v.body)}`);
  return res.body.data as { id: string; clientCodeMasked: string };
}

/** Preview → activate (PAPER) through the API, exactly like the confirmation dialog does. */
export async function apiActivate(c: Client, configId: string) {
  const cfg = await c.get(`/copy-configurations/${configId}`);
  const prev = await c.post(`/copy-configurations/${configId}/preview-recipients`, {});
  return c.post(`/copy-configurations/${configId}/activate`, { expectedVersion: cfg.body.data.version, recipientHash: prev.body.data.recipientHash, confirm: true, executionMode: 'PAPER' });
}
