/**
 * End-to-end (PAPER): the REAL worker process runs against the test database while the test
 * drives the REST API like the browser would. Covers §13.13 (browser closed while the worker
 * continues), plus realtime NOTIFY and graceful shutdown.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db, makeEngine, resetDb } from '../helpers/harness';
import { apiAccount, makeApi, PASSWORD, register } from '../helpers/api';

const root = path.resolve(__dirname, '../..');
let worker: ChildProcess;
let workerLog = '';

const waitFor = async <T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 20_000, label = 'condition'): Promise<T> => {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}\n--- worker log ---\n${workerLog.slice(-3000)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
};

beforeAll(async () => {
  await resetDb();
  worker = spawn(path.join(root, 'node_modules/.bin/tsx'), ['src/worker.ts'], {
    cwd: path.join(root, 'apps/worker'),
    env: { ...process.env, WORKER_POLL_MS: '100', PAPER_MASTER_POLL_MS: '150', PAPER_AUTO_FILL_MS: '300', WORKER_HEARTBEAT_SECONDS: '1', WORKER_ID: 'e2e-worker', LOG_LEVEL: 'info' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  worker.stdout!.on('data', (d) => (workerLog += d));
  worker.stderr!.on('data', (d) => (workerLog += d));
  await waitFor(() => db.workerHeartbeat.findUnique({ where: { workerId: 'e2e-worker' } }), 30_000, 'worker heartbeat');
});

afterAll(async () => {
  if (worker && worker.exitCode === null) worker.kill('SIGKILL');
});

describe('paper trading end-to-end with the real worker process', () => {
  it('configure in the "browser", close it, and the worker keeps copying; reopen and see results', async () => {
    const e = makeEngine();
    const { agent } = makeApi(e);
    const listener = new pg.Client({ connectionString: process.env.DATABASE_URL!.replace(/\?schema=[^&]+/, '') });
    await listener.connect();
    const notifications: string[] = [];
    listener.on('notification', (n) => notifications.push(n.payload ?? ''));
    await listener.query('LISTEN ct_realtime');

    // ── Browser session ──
    const c = await register(agent, 'e2e');
    const master = await apiAccount(c, 'MASTER');
    const k1 = await apiAccount(c, 'CHILD');
    const k2 = await apiAccount(c, 'CHILD');
    const k3 = await apiAccount(c, 'CHILD');
    const fam = (await c.post('/groups', { name: 'My Family', memberAccountIds: [k1.id, k2.id] })).body.data;
    const plan = (await c.post('/groups', { name: 'Plan 1 Customer', memberAccountIds: [k2.id, k3.id], defaultMultiplier: 2 })).body.data;
    let cfg = (await c.post('/copy-configurations', { name: 'Main', masterAccountId: master.id, tradingMode: 'AUTOMATE', recipientScope: 'SELECTED' })).body.data;
    cfg = (await c.put(`/copy-configurations/${cfg.id}/selected-groups`, { scope: 'AUTOMATION', groupIds: [fam.id, plan.id], expectedVersion: cfg.version })).body.data;
    const preview = (await c.post(`/copy-configurations/${cfg.id}/preview-recipients`, {})).body.data;
    expect(preview.eligibleCount).toBe(3);
    const act = await c.post(`/copy-configurations/${cfg.id}/activate`, { expectedVersion: cfg.version, recipientHash: preview.recipientHash, confirm: true, executionMode: 'PAPER' });
    expect(act.status).toBe(200);
    await new Promise((r) => setTimeout(r, 1200)); // let the worker baseline the master order book

    const placed = await c.post('/simulator/master-orders', { masterAccountId: master.id, symbol: 'INFY-EQ', side: 'BUY', orderType: 'LIMIT', price: 1500, quantity: 4 });
    expect(placed.status).toBe(201);
    // ── Browser closed: no more API calls, no sockets. The worker must carry on alone. ──

    const tasks = await waitFor(async () => {
      const t = await db.copyTask.findMany({ where: { event: { configurationId: cfg.id } } });
      return t.length === 3 && t.every((x) => x.status === 'FILLED') ? t : null;
    }, 25_000, 'three FILLED child tasks');
    const qty = Object.fromEntries(tasks.map((t) => [t.childAccountId, t.requestedQuantity]));
    expect(qty[k1.id]).toBe(4);
    expect(qty[k2.id]).toBe(4); // overlapping: one order, settings from the higher-priority (older) group
    expect(qty[k3.id]).toBe(8); // Plan 1 multiplier 2×

    // ── Browser reopened ──
    const login = await agent.post('/api/v1/auth/login').send({ email: c.email, password: PASSWORD });
    const token = login.body.data.accessToken;
    const list = await agent.get(`/api/v1/copy-tasks?configurationId=${cfg.id}`).set('Authorization', `Bearer ${token}`);
    expect(list.body.data.map((t: { status: string }) => t.status)).toEqual(['FILLED', 'FILLED', 'FILLED']);
    const ready = await agent.get('/api/v1/readiness');
    expect(ready.body.worker.healthy).toBe(true);

    expect(notifications.some((n) => n.includes('copy_task'))).toBe(true);
    expect(notifications.every((n) => !/password|apiKey|jwt/i.test(n))).toBe(true);
    await listener.end();
  });

  it('shuts down gracefully on SIGTERM and removes its heartbeat', async () => {
    worker.kill('SIGTERM');
    const code = await new Promise<number | null>((r) => worker.once('exit', (c) => r(c)));
    expect(code).toBe(0);
    expect(await db.workerHeartbeat.findUnique({ where: { workerId: 'e2e-worker' } })).toBeNull();
  });
});
