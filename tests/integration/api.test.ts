/**
 * REST API integration tests (spec §13: 5, 14, 15 + auth, secrets, live-trading gating, groups).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { processPendingEvents, setTradingMode, resolveRecipients } from '@ct/engine';
import { db, ingestOnly, makeEngine, masterOrder, pump, resetDb, tasksFor, type Engine } from '../helpers/harness';
import { apiAccount, apiActivate, makeApi, PASSWORD, register, type Client } from '../helpers/api';

let e: Engine;
let api: ReturnType<typeof makeApi>;
beforeEach(async () => {
  await resetDb();
  e = makeEngine();
  api = makeApi(e);
});

async function world(c: Client, nKids = 3) {
  const master = await apiAccount(c, 'MASTER');
  const kids = [];
  for (let i = 0; i < nKids; i++) kids.push(await apiAccount(c, 'CHILD'));
  return { master, kids };
}

async function createConfig(c: Client, masterId: string, body: Record<string, unknown> = {}) {
  const res = await c.post('/copy-configurations', { name: `Cfg ${Math.random().toString(36).slice(2, 7)}`, masterAccountId: masterId, ...body });
  expect(res.status).toBe(201);
  return res.body.data as { id: string; version: number; enabled: boolean; executionMode: string };
}

describe('authentication', () => {
  it('rejects unauthenticated and forged requests on every protected route', async () => {
    for (const path of ['/accounts', '/groups', '/copy-configurations', '/copy-tasks', '/orders', '/audit-logs', '/trading/controls', '/dashboard/summary']) {
      expect((await api.agent.get(`/api/v1${path}`)).status).toBe(401);
      expect((await api.agent.get(`/api/v1${path}`).set('Authorization', 'Bearer forged.token.value')).status).toBe(401);
    }
    const res = await api.agent.post('/api/v1/auth/login').send({ email: 'nobody@test.local', password: 'whatever123' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('rotates refresh tokens and revokes the whole family on reuse', async () => {
    const c = await register(api.agent, 'rt');
    const login = await api.agent.post('/api/v1/auth/login').send({ email: c.email, password: PASSWORD });
    const cookie1 = login.headers['set-cookie'][0].split(';')[0];
    const r1 = await api.agent.post('/api/v1/auth/refresh').set('Cookie', cookie1);
    expect(r1.status).toBe(200);
    const cookie2 = r1.headers['set-cookie'][0].split(';')[0];
    expect(cookie2).not.toBe(cookie1);
    const reuse = await api.agent.post('/api/v1/auth/refresh').set('Cookie', cookie1);
    expect(reuse.status).toBe(401);
    expect(reuse.body.error.code).toBe('REFRESH_REUSED');
    expect((await api.agent.post('/api/v1/auth/refresh').set('Cookie', cookie2)).status).toBe(401); // family revoked
  });
});

describe('secrets never leave the server', () => {
  it('broker credentials are encrypted at rest and never returned; client codes are masked', async () => {
    const c = await register(api.agent, 'sec');
    const res = await c.post('/accounts', {
      broker: 'ANGEL_ONE', accountRole: 'CHILD', clientCode: 'S123456', displayName: 'Angel child',
      credentials: { apiKey: 'MY-API-KEY-123', pin: '9876', totpSecret: 'JBSWY3DPEHPK3PXP' },
    });
    expect(res.status).toBe(201);
    const body = JSON.stringify(res.body) + JSON.stringify((await c.get('/accounts')).body);
    for (const secret of ['MY-API-KEY-123', '9876', 'JBSWY3DPEHPK3PXP', 'S123456']) expect(body).not.toContain(secret);
    expect(res.body.data.hasCredentials).toBe(true);
    const row = await db.brokerAccount.findUniqueOrThrow({ where: { id: res.body.data.id } });
    expect(row.encryptedCredentials).toBeTruthy();
    expect(row.encryptedCredentials).not.toContain('MY-API-KEY-123');
    const audit = JSON.stringify(await db.auditLog.findMany({ where: { userId: c.userId } }));
    expect(audit).not.toContain('MY-API-KEY-123');
    expect(audit).not.toContain('JBSWY3DPEHPK3PXP');
  });
});

describe('groups', () => {
  it('flexible user-defined groups; master cannot be a child; names unique per user; everything audited', async () => {
    const c = await register(api.agent, 'grp');
    const { master, kids } = await world(c, 2);
    for (const name of ['My Family', 'Plan 1 Customer', 'Plan 2 Customer', 'Weekend swing — test']) {
      expect((await c.post('/groups', { name, memberAccountIds: [kids[0].id] })).status).toBe(201);
    }
    const dup = await c.post('/groups', { name: 'My Family' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('GROUP_NAME_TAKEN');
    const bad = await c.post('/groups', { name: 'Bad', memberAccountIds: [master.id] });
    expect(bad.status).toBe(422);
    const g = (await c.get('/groups')).body.data.find((x: { name: string }) => x.name === 'My Family');
    const addMaster = await c.post(`/groups/${g.id}/members`, { accountIds: [master.id] });
    expect(addMaster.status).toBe(422);
    expect((await c.post(`/groups/${g.id}/members`, { accountIds: [kids[1].id] })).status).toBe(201);
    const audits = await db.auditLog.findMany({ where: { userId: c.userId, entityType: 'copy_group' } });
    expect(audits.length).toBeGreaterThanOrEqual(5);
  });

  it('a group used by an enabled configuration cannot be deleted until paused', async () => {
    const c = await register(api.agent, 'grpdel');
    const { master, kids } = await world(c, 1);
    const g = (await c.post('/groups', { name: 'Fam', memberAccountIds: [kids[0].id] })).body.data;
    const cfg = await createConfig(c, master.id, { tradingMode: 'AUTOMATE', recipientScope: 'SELECTED' });
    await c.put(`/copy-configurations/${cfg.id}/selected-groups`, { scope: 'AUTOMATION', groupIds: [g.id], expectedVersion: cfg.version });
    expect((await apiActivate(c, cfg.id)).status).toBe(200);
    const del = await c.del(`/groups/${g.id}`);
    expect(del.status).toBe(409);
    expect(del.body.error.code).toBe('PAUSE_REQUIRED');
    await c.post(`/copy-configurations/${cfg.id}/pause`, {});
    expect((await c.del(`/groups/${g.id}`)).status).toBe(200);
  });
});

describe('§13.15 unauthorized cross-user access', () => {
  it("user B can neither read nor modify nor use user A's accounts, groups, configurations or tasks", async () => {
    const a = await register(api.agent, 'alice');
    const b = await register(api.agent, 'bob');
    const { master, kids } = await world(a, 1);
    const g = (await a.post('/groups', { name: 'A family', memberAccountIds: [kids[0].id] })).body.data;
    const cfg = await createConfig(a, master.id, { tradingMode: 'MANUAL' });
    const bMaster = await apiAccount(b, 'MASTER');
    const bGroup = (await b.post('/groups', { name: 'B group' })).body.data;
    const bCfg = await createConfig(b, bMaster.id);

    expect((await b.get(`/accounts/${kids[0].id}`)).status).toBe(404);
    expect((await b.patch(`/accounts/${kids[0].id}`, { copyEnabled: false })).status).toBe(404);
    expect((await b.del(`/accounts/${kids[0].id}`)).status).toBe(404);
    expect((await b.post(`/accounts/${kids[0].id}/verify`)).status).toBe(404);
    expect((await b.get(`/groups/${g.id}`)).status).toBe(404);
    expect((await b.patch(`/groups/${g.id}`, { name: 'pwned' })).status).toBe(404);
    expect((await b.post(`/groups/${g.id}/members`, { accountIds: [bMaster.id] })).status).toBe(404);
    expect((await b.post(`/groups/${bGroup.id}/members`, { accountIds: [kids[0].id] })).status).toBe(404); // A's account in B's group
    expect((await b.get(`/copy-configurations/${cfg.id}`)).status).toBe(404);
    expect((await b.post(`/copy-configurations/${cfg.id}/preview-recipients`, {})).status).toBe(404);
    expect((await b.post(`/copy-configurations/${cfg.id}/pause`, {})).status).toBe(404);
    expect((await b.post('/copy-configurations', { name: 'steal', masterAccountId: master.id })).status).toBe(404);
    expect((await b.put(`/copy-configurations/${bCfg.id}/selected-accounts`, { scope: 'MANUAL', accountIds: [kids[0].id], expectedVersion: bCfg.version })).status).toBe(404);
    expect((await b.put(`/copy-configurations/${bCfg.id}/selected-groups`, { scope: 'MANUAL', groupIds: [g.id], expectedVersion: bCfg.version })).status).toBe(404);
    expect((await b.post('/simulator/master-orders', { masterAccountId: master.id, price: 100 })).status).toBe(404);
    expect((await b.get('/accounts')).body.data.map((x: { id: string }) => x.id)).toEqual([bMaster.id]);
    expect((await b.get('/audit-logs')).body.data.every((l: { userId?: string }) => !l.userId || l.userId === b.userId)).toBe(true);
    const bAudit = JSON.stringify((await b.get('/audit-logs?pageSize=200')).body);
    expect(bAudit).not.toContain(kids[0].id);
  });
});

describe('§13.5 switching modes while events are arriving', () => {
  it('mode switch requires the current version and the previewed recipient hash', async () => {
    const c = await register(api.agent, 'mode');
    const { master, kids } = await world(c, 3);
    const cfg = await createConfig(c, master.id, { tradingMode: 'AUTOMATE', recipientScope: 'ALL_ENABLED' });
    let v = (await c.put(`/copy-configurations/${cfg.id}/selected-accounts`, { scope: 'MANUAL', accountIds: [kids[0].id], expectedVersion: cfg.version })).body.data.version;
    const prev = (await c.post(`/copy-configurations/${cfg.id}/preview-recipients`, { tradingMode: 'MANUAL' })).body.data;
    expect(prev.recipients.filter((r: { eligible: boolean }) => r.eligible).map((r: { accountId: string }) => r.accountId)).toEqual([kids[0].id]);

    const stale = await c.post(`/copy-configurations/${cfg.id}/set-mode`, { tradingMode: 'MANUAL', expectedVersion: v - 1, recipientHash: prev.recipientHash, confirm: true });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');

    // Recipients change between preview and confirm (another tab disables the account).
    await c.patch(`/accounts/${kids[0].id}`, { copyEnabled: false });
    const changed = await c.post(`/copy-configurations/${cfg.id}/set-mode`, { tradingMode: 'MANUAL', expectedVersion: v, recipientHash: prev.recipientHash, confirm: true });
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('RECIPIENTS_CHANGED');
    expect(changed.body.error.details.preview.recipientHash).toBeTruthy();
    await c.patch(`/accounts/${kids[0].id}`, { copyEnabled: true });

    const ok = await c.post(`/copy-configurations/${cfg.id}/set-mode`, { tradingMode: 'MANUAL', expectedVersion: v, recipientHash: prev.recipientHash, confirm: true });
    expect(ok.status).toBe(200);
    v = ok.body.data.configuration.version;
    expect(ok.body.data.configuration.tradingMode).toBe('MANUAL');
    expect(ok.body.data.configuration.recipientScope).toBe('SELECTED');
    expect(await db.auditLog.count({ where: { userId: c.userId, action: 'configuration.mode_changed' } })).toBe(1);
  });

  it('every event is copied entirely under one mode — never a mix — while switches race with processing', async () => {
    const c = await register(api.agent, 'race');
    const { master, kids } = await world(c, 3);
    const cfg = await createConfig(c, master.id, { tradingMode: 'AUTOMATE', recipientScope: 'ALL_ENABLED' });
    await c.put(`/copy-configurations/${cfg.id}/selected-accounts`, { scope: 'MANUAL', accountIds: [kids[0].id], expectedVersion: cfg.version });
    expect((await apiActivate(c, cfg.id)).status).toBe(200);
    await e.watcher.pollOnce(true);

    for (let i = 0; i < 6; i++) await masterOrder(e, c.userId, master.id, { quantity: i + 1 });
    await e.watcher.pollOnce(true); // 6 events RECEIVED

    const switcher = (async () => {
      for (const mode of ['MANUAL', 'AUTOMATE', 'MANUAL', 'AUTOMATE'] as const) {
        const cur = await db.copyConfiguration.findUniqueOrThrow({ where: { id: cfg.id } });
        const prev = await resolveRecipients(db, c.userId, cfg.id, { tradingMode: mode, recipientScope: mode === 'MANUAL' ? 'SELECTED' : 'ALL_ENABLED' });
        await setTradingMode(db, c.userId, cfg.id, { tradingMode: mode, recipientScope: mode === 'MANUAL' ? 'SELECTED' : 'ALL_ENABLED', expectedVersion: cur.version, recipientHash: prev.recipientHash });
      }
    })();
    const processor = (async () => {
      for (let i = 0; i < 6; i++) await processPendingEvents(e, 1);
    })();
    await Promise.all([switcher, processor]);
    await processPendingEvents(e, 10);

    const events = await db.copyEvent.findMany({ where: { configurationId: cfg.id }, include: { tasks: true } });
    expect(events).toHaveLength(6);
    for (const ev of events) {
      const ids = ev.tasks.filter((t) => t.status !== 'BLOCKED').map((t) => t.childAccountId).sort();
      if (ev.tradingModeAtAccept === 'MANUAL') expect(ids).toEqual([kids[0].id]);
      else expect(ids).toEqual(kids.map((k) => k.id).sort());
      expect(ev.configVersion).toBeTruthy();
    }
  });
});

describe('§13.14 kill switch and pause', () => {
  it('kill switch blocks copying, pauses configs, never cancels/liquidates, needs password to release and never auto-resumes', async () => {
    const c = await register(api.agent, 'kill');
    const { master, kids } = await world(c, 2);
    for (const k of kids) {
      const row = await db.brokerAccount.findUniqueOrThrow({ where: { id: k.id } });
      e.paper.setFaults(row.clientCode, { autoFillAfterMs: null }); // child orders stay open
    }
    const cfg = await createConfig(c, master.id, { tradingMode: 'AUTOMATE', recipientScope: 'ALL_ENABLED' });
    expect((await apiActivate(c, cfg.id)).status).toBe(200);
    await e.watcher.pollOnce(true);
    await masterOrder(e, c.userId, master.id);
    await pump(e);
    expect((await tasksFor(cfg.id)).every((t) => t.status === 'ACKNOWLEDGED')).toBe(true);

    // A second master order is accepted (tasks queued) and then the kill switch is hit.
    await masterOrder(e, c.userId, master.id, { quantity: 3 });
    await ingestOnly(e);
    const on = await c.post('/trading/kill-switch', { active: true, reason: 'test' });
    expect(on.status).toBe(200);
    expect(on.body.data.pausedConfigurations).toBe(1);
    await pump(e);
    const tasks = await tasksFor(cfg.id);
    const second = tasks.filter((t) => t.requestedQuantity === 3);
    expect(second.every((t) => t.status === 'BLOCKED' && t.lastErrorCode === 'KILL_SWITCH')).toBe(true);

    // Further master orders create no tasks at all.
    await masterOrder(e, c.userId, master.id, { quantity: 4 });
    await pump(e);
    expect((await tasksFor(cfg.id)).filter((t) => t.requestedQuantity === 4)).toHaveLength(0);

    // Existing child orders are untouched (no cancel, no square-off).
    for (const k of kids) {
      const row = await db.brokerAccount.findUniqueOrThrow({ where: { id: k.id } });
      const book = await e.paper.getOrderBook({ clientCode: row.clientCode, credentials: { clientCode: row.clientCode } });
      expect(book.filter((o) => o.status === 'OPEN')).toHaveLength(1);
    }

    expect((await apiActivate(c, cfg.id)).body.error.code).toBe('KILL_SWITCH_ACTIVE');
    const noPw = await c.post('/trading/kill-switch', { active: false });
    expect(noPw.status).toBe(401);
    expect(noPw.body.error.code).toBe('REAUTH_REQUIRED');
    expect((await c.post('/trading/kill-switch', { active: false, password: 'wrong-password-1' })).status).toBe(401);
    expect((await c.post('/trading/kill-switch', { active: false, password: PASSWORD })).status).toBe(200);
    expect((await c.get(`/copy-configurations/${cfg.id}`)).body.data.enabled).toBe(false); // no auto-resume
    expect(await db.auditLog.count({ where: { userId: c.userId, action: { startsWith: 'kill_switch.' } } })).toBe(2);
  });

  it('pausing stops new copies without touching open child orders; live selection edits require pausing', async () => {
    const c = await register(api.agent, 'pause');
    const { master, kids } = await world(c, 1);
    const row = await db.brokerAccount.findUniqueOrThrow({ where: { id: kids[0].id } });
    e.paper.setFaults(row.clientCode, { autoFillAfterMs: null });
    const cfg = await createConfig(c, master.id, { tradingMode: 'MANUAL' });
    await c.put(`/copy-configurations/${cfg.id}/selected-accounts`, { scope: 'MANUAL', accountIds: [kids[0].id], expectedVersion: cfg.version });
    const act = await apiActivate(c, cfg.id);
    expect(act.status).toBe(200);
    const edit = await c.put(`/copy-configurations/${cfg.id}/selected-accounts`, { scope: 'MANUAL', accountIds: [], expectedVersion: act.body.data.configuration.version });
    expect(edit.status).toBe(409);
    expect(edit.body.error.code).toBe('PAUSE_REQUIRED');

    await e.watcher.pollOnce(true);
    await masterOrder(e, c.userId, master.id);
    await pump(e);
    expect((await c.post(`/copy-configurations/${cfg.id}/pause`, { reason: 'lunch' })).status).toBe(200);
    await masterOrder(e, c.userId, master.id, { quantity: 2 });
    await pump(e);
    const tasks = await tasksFor(cfg.id);
    expect(tasks).toHaveLength(1);
    const book = await e.paper.getOrderBook({ clientCode: row.clientCode, credentials: { clientCode: row.clientCode } });
    expect(book[0].status).toBe('OPEN');
    const ignored = await db.copyEvent.findMany({ where: { configurationId: cfg.id, status: 'IGNORED' } });
    expect(ignored.map((x) => x.decision)).toEqual(['CONFIG_PAUSED']);
  });
});

describe('live trading safeguards', () => {
  it('new configurations are PAPER and disabled; LIVE is refused while LIVE_TRADING_ALLOWED=false', async () => {
    const c = await register(api.agent, 'live');
    const { master, kids } = await world(c, 1);
    const cfg = await createConfig(c, master.id, { tradingMode: 'MANUAL' });
    expect(cfg.enabled).toBe(false);
    expect(cfg.executionMode).toBe('PAPER');
    const v = (await c.put(`/copy-configurations/${cfg.id}/selected-accounts`, { scope: 'MANUAL', accountIds: [kids[0].id], expectedVersion: cfg.version })).body.data.version;
    const prev = (await c.post(`/copy-configurations/${cfg.id}/preview-recipients`, {})).body.data;
    const res = await c.post(`/copy-configurations/${cfg.id}/activate`, { expectedVersion: v, recipientHash: prev.recipientHash, confirm: true, executionMode: 'LIVE', password: PASSWORD, confirmationPhrase: 'ENABLE LIVE TRADING' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('LIVE_DISABLED_BY_SERVER');
    expect((await db.copyConfiguration.findUniqueOrThrow({ where: { id: cfg.id } })).enabled).toBe(false);
  });

  it('even when the server allows LIVE: re-auth, the typed phrase and a real (non-paper) master are required', async () => {
    const liveE = makeEngine({ LIVE_TRADING_ALLOWED: true });
    const liveApi = makeApi(liveE);
    const c = await register(liveApi.agent, 'live2');
    const { master, kids } = await world(c, 1);
    const cfg = await createConfig(c, master.id, { tradingMode: 'MANUAL' });
    const v = (await c.put(`/copy-configurations/${cfg.id}/selected-accounts`, { scope: 'MANUAL', accountIds: [kids[0].id], expectedVersion: cfg.version })).body.data.version;
    const prev = (await c.post(`/copy-configurations/${cfg.id}/preview-recipients`, {})).body.data;
    const base = { expectedVersion: v, recipientHash: prev.recipientHash, confirm: true, executionMode: 'LIVE' };
    const noPw = await c.post(`/copy-configurations/${cfg.id}/activate`, { ...base, confirmationPhrase: 'ENABLE LIVE TRADING' });
    expect(noPw.body.error.code).toBe('REAUTH_REQUIRED');
    const wrongPw = await c.post(`/copy-configurations/${cfg.id}/activate`, { ...base, password: 'nope-nope-1', confirmationPhrase: 'ENABLE LIVE TRADING' });
    expect(wrongPw.body.error.code).toBe('REAUTH_REQUIRED');
    const noPhrase = await c.post(`/copy-configurations/${cfg.id}/activate`, { ...base, password: PASSWORD, confirmationPhrase: 'yes' });
    expect(noPhrase.body.error.code).toBe('CONFIRMATION_PHRASE');
    const paperMaster = await c.post(`/copy-configurations/${cfg.id}/activate`, { ...base, password: PASSWORD, confirmationPhrase: 'ENABLE LIVE TRADING' });
    expect(paperMaster.body.error.code).toBe('PAPER_MASTER');
    expect((await db.copyConfiguration.findUniqueOrThrow({ where: { id: cfg.id } })).enabled).toBe(false);
  });

  it('auto-resume after restart on a LIVE configuration requires explicit confirmation', async () => {
    const c = await register(api.agent, 'autoresume');
    const { master } = await world(c, 1);
    const cfg = await createConfig(c, master.id, { tradingMode: 'MANUAL' });
    const live = await db.copyConfiguration.update({ where: { id: cfg.id }, data: { executionMode: 'LIVE', version: { increment: 1 } } });
    const refused = await c.patch(`/copy-configurations/${cfg.id}`, { expectedVersion: live.version, autoResumeOnRestart: true });
    expect(refused.status).toBe(400);
    expect(refused.body.error.code).toBe('CONFIRM_REQUIRED');
    const ok = await c.patch(`/copy-configurations/${cfg.id}`, { expectedVersion: live.version, autoResumeOnRestart: true, confirmAutoResume: true });
    expect(ok.status).toBe(200);
    expect(ok.body.data.autoResumeOnRestart).toBe(true);
    expect(await db.auditLog.count({ where: { entityId: cfg.id, action: 'configuration.updated' } })).toBe(1);
  });

  it('activation with zero eligible recipients is refused', async () => {
    const c = await register(api.agent, 'zero');
    const { master } = await world(c, 0);
    const cfg = await createConfig(c, master.id, { tradingMode: 'MANUAL' });
    const res = await apiActivate(c, cfg.id);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('NO_ELIGIBLE_RECIPIENTS');
  });
});

describe('account delete guards', () => {
  it('refuses to delete a master and names the blocking configuration; succeeds once that configuration is deleted', async () => {
    const c = await register(api.agent, 'acct-del');
    const { master } = await world(c, 1);
    const cfg = await createConfig(c, master.id, { name: 'Main desk' });

    const refused = await c.del(`/accounts/${master.id}`);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('ACCOUNT_IN_USE');
    expect(refused.body.error.message).toContain('“Main desk”');
    expect(refused.body.error.message).not.toMatch(/re-point/i); // changing a configuration's master is not supported
    expect(refused.body.error.details.configurations).toEqual([{ id: cfg.id, name: 'Main desk', enabled: false }]);

    expect((await c.del(`/copy-configurations/${cfg.id}`)).status).toBe(200);
    expect((await c.del(`/accounts/${master.id}`)).status).toBe(200);
    expect((await c.get('/accounts')).body.data.some((a: { id: string }) => a.id === master.id)).toBe(false);
  });
});
