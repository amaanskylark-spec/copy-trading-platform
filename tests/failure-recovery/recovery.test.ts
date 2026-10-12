/**
 * Failure & recovery (spec §13: 9, 12, 18, 19 + concurrent workers).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@ct/database';
import {
  activateConfiguration, claimTasks, executeTask, pauseLiveConfigurationsOnRestart, resolveRecipients, processPendingEvents, raiseStaleTaskAlerts, reconcileUnknownTasks, recoverExpiredLeases, runExecutorOnce,
} from '@ct/engine';
import {
  ageTask, byAccount, db, ingestOnly, makeAccount, makeChildren, makeConfig, makeEngine, makeUser, masterOrder, pump, resetDb, tasksFor, type Engine,
} from '../helpers/harness';

let e: Engine;
beforeEach(async () => {
  await resetDb();
  e = makeEngine();
});

const brokerOrdersFor = (clientCode: string) => db.paperBrokerOrder.count({ where: { clientCode } });

async function oneChildWorld() {
  const u = await makeUser();
  const master = await makeAccount(u.id, 'MASTER');
  const [child] = await makeChildren(u.id, 1);
  const c = await makeConfig(e, u.id, master.id, { automationAccounts: [child.id] });
  await e.watcher.pollOnce(true);
  return { u, master, child, c };
}

describe('§13.9 broker timeout with unknown submission status', () => {
  it('order accepted but response lost → UNKNOWN → reconciler finds it by order tag; never resubmitted', async () => {
    const { u, master, child, c } = await oneChildWorld();
    e.paper.setFaults(child.clientCode, { timeoutAfterAcceptNext: 1 });
    await masterOrder(e, u.id, master.id);
    await ingestOnly(e);
    await runExecutorOnce(e);
    let [t] = await tasksFor(c.id);
    expect(t.status).toBe('UNKNOWN');
    expect(await db.alert.count({ where: { userId: u.id, code: 'ORDER_STATUS_UNKNOWN' } })).toBe(1);

    await runExecutorOnce(e); // the executor must not touch UNKNOWN tasks
    expect(await brokerOrdersFor(child.clientCode)).toBe(1);

    await reconcileUnknownTasks(e);
    await pump(e, 1);
    [t] = await tasksFor(c.id);
    expect(['ACKNOWLEDGED', 'FILLED']).toContain(t.status);
    expect(t.brokerOrderId).toBeTruthy();
    expect(t.attemptCount).toBe(1);
    expect(await brokerOrdersFor(child.clientCode)).toBe(1);
    expect(t.transitions.map((x) => x.toStatus)).toContain('UNKNOWN');
  });

  it('timeout before acceptance → stays UNKNOWN during the grace window, then re-queued once and placed exactly once', async () => {
    const { u, master, child, c } = await oneChildWorld();
    e.paper.setFaults(child.clientCode, { timeoutBeforeAcceptNext: 1 });
    await masterOrder(e, u.id, master.id);
    await ingestOnly(e);
    await runExecutorOnce(e);
    let [t] = await tasksFor(c.id);
    expect(t.status).toBe('UNKNOWN');

    await reconcileUnknownTasks(e); // within grace: no decision
    [t] = await tasksFor(c.id);
    expect(t.status).toBe('UNKNOWN');
    expect(await brokerOrdersFor(child.clientCode)).toBe(0);

    await ageTask(t.id, 10); // grace (5s in tests) elapsed, order book read OK and order absent
    await reconcileUnknownTasks(e);
    [t] = await tasksFor(c.id);
    expect(t.status).toBe('QUEUED');
    await pump(e);
    [t] = await tasksFor(c.id);
    expect(t.status).toBe('FILLED');
    expect(await brokerOrdersFor(child.clientCode)).toBe(1);
  });

  it('if the broker order book cannot be read, UNKNOWN is kept (no retry) and escalates to CRITICAL after 15 minutes', async () => {
    const { u, master, child, c } = await oneChildWorld();
    e.paper.setFaults(child.clientCode, { timeoutBeforeAcceptNext: 1 });
    await masterOrder(e, u.id, master.id);
    await ingestOnly(e);
    await runExecutorOnce(e);
    let [t] = await tasksFor(c.id);
    e.paper.setFaults(child.clientCode, { orderBookUnavailable: true });
    await ageTask(t.id, 16 * 60);
    await reconcileUnknownTasks(e);
    [t] = await tasksFor(c.id);
    expect(t.status).toBe('UNKNOWN');
    expect(await brokerOrdersFor(child.clientCode)).toBe(0);
    expect(await db.alert.count({ where: { userId: u.id, code: 'UNKNOWN_UNRESOLVED', severity: 'CRITICAL' } })).toBe(1);
  });

  it('attempts are bounded: after MAX_TASK_ATTEMPTS ambiguous failures the task FAILS with an alert', async () => {
    e = makeEngine({ MAX_TASK_ATTEMPTS: 1 });
    const { u, master, child, c } = await oneChildWorld();
    e.paper.setFaults(child.clientCode, { timeoutBeforeAcceptNext: 1 });
    await masterOrder(e, u.id, master.id);
    await ingestOnly(e);
    await runExecutorOnce(e);
    let [t] = await tasksFor(c.id);
    await ageTask(t.id, 10);
    await reconcileUnknownTasks(e);
    [t] = await tasksFor(c.id);
    expect(t.status).toBe('FAILED');
    expect(await db.alert.count({ where: { userId: u.id, code: 'COPY_FAILED' } })).toBe(1);
  });
});

describe('§13.12 worker crash and restart', () => {
  it('a worker that dies mid-submission leaves SUBMITTING; after lease expiry another worker reconciles without duplicating', async () => {
    const { u, master, child, c } = await oneChildWorld();
    await masterOrder(e, u.id, master.id);
    await ingestOnly(e);

    // Worker A: the broker accepts the order, then the process "dies" before recording the result.
    const realPlace = e.paper.placeOrder.bind(e.paper);
    e.paper.placeOrder = async (ctx, req) => {
      await realPlace(ctx, req);
      return new Promise(() => undefined); // never returns (process gone)
    };
    const [id] = await claimTasks(e, 10);
    void executeTask(e, id);
    await new Promise((r) => setTimeout(r, 300));
    let [t] = await tasksFor(c.id);
    expect(t.status).toBe('SUBMITTING');
    expect(await brokerOrdersFor(child.clientCode)).toBe(1);

    // Worker B starts. Lease still valid → nothing happens.
    const b = makeEngine({}, 'worker-B');
    expect(await recoverExpiredLeases(b)).toBe(0);
    await db.$executeRaw`UPDATE copy_tasks SET lease_until = now() - interval '1 second' WHERE id = ${id}::uuid`;
    expect(await recoverExpiredLeases(b)).toBe(1);
    [t] = await tasksFor(c.id);
    expect(t.status).toBe('UNKNOWN');
    await reconcileUnknownTasks(b);
    await pump(b, 1);
    [t] = await tasksFor(c.id);
    expect(['ACKNOWLEDGED', 'FILLED']).toContain(t.status);
    expect(await brokerOrdersFor(child.clientCode)).toBe(1);
  });

  it('events persisted before a crash are processed by the next worker (durable queue)', async () => {
    const { u, master, c } = await oneChildWorld();
    await masterOrder(e, u.id, master.id);
    await e.watcher.pollOnce(true); // ingested → copy_event RECEIVED; then "crash"
    expect((await db.copyEvent.findMany({ where: { configurationId: c.id } }))[0].status).toBe('RECEIVED');
    const restarted = makeEngine({}, 'worker-restarted');
    await processPendingEvents(restarted);
    await runExecutorOnce(restarted);
    await pump(restarted, 1);
    const [t] = await tasksFor(c.id);
    expect(t.status).toBe('FILLED');
  });

  it('restart pauses LIVE configurations (no auto-resume) with a critical alert, but leaves PAPER ones', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const [child] = await makeChildren(u.id, 1);
    const paper = await makeConfig(e, u.id, master.id, { automationAccounts: [child.id] });
    const live = await makeConfig(e, u.id, master.id, { automationAccounts: [child.id] });
    await db.copyConfiguration.update({ where: { id: live.id }, data: { executionMode: 'LIVE' } });
    const n = await pauseLiveConfigurationsOnRestart(db);
    expect(n).toBe(1);
    const liveNow = await db.copyConfiguration.findUniqueOrThrow({ where: { id: live.id } });
    expect(liveNow.enabled).toBe(false);
    expect(liveNow.pausedReason).toContain('WORKER_RESTART');
    expect((await db.copyConfiguration.findUniqueOrThrow({ where: { id: paper.id } })).enabled).toBe(true);
    expect(await db.alert.count({ where: { userId: u.id, severity: 'CRITICAL' } })).toBeGreaterThan(0);
  });

  it('auto-resume survives a restart only if it was confirmed while LIVE; entering LIVE clears an unconfirmed flag', async () => {
    const liveE = makeEngine({ LIVE_TRADING_ALLOWED: true });
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const [child] = await makeChildren(u.id, 1);
    await db.brokerAccount.updateMany({ where: { id: { in: [master.id, child.id] } }, data: { broker: 'ANGEL_ONE' } });
    const c = await makeConfig(liveE, u.id, master.id, { automationAccounts: [child.id] });
    // Flag set while PAPER (no confirmation needed there), then the config is paused.
    const paused = await db.copyConfiguration.update({ where: { id: c.id }, data: { enabled: false, autoResumeOnRestart: true, version: { increment: 1 } } });
    const preview = await resolveRecipients(db, u.id, c.id, { executionMode: 'LIVE' });
    expect(preview.eligibleCount).toBe(1);
    await activateConfiguration(db, liveE.cfg, u.id, c.id, {
      expectedVersion: paused.version, recipientHash: preview.recipientHash, executionMode: 'LIVE', passwordVerified: true, confirmationPhrase: 'ENABLE LIVE TRADING',
    });
    let now = await db.copyConfiguration.findUniqueOrThrow({ where: { id: c.id } });
    expect(now).toMatchObject({ enabled: true, executionMode: 'LIVE', autoResumeOnRestart: false });
    expect(await pauseLiveConfigurationsOnRestart(db)).toBe(1); // unconfirmed → paused on restart

    // Explicitly confirmed while LIVE (the API requires confirmAutoResume=true for this) → keeps running.
    await db.copyConfiguration.update({ where: { id: c.id }, data: { enabled: true, pausedReason: null, autoResumeOnRestart: true } });
    expect(await pauseLiveConfigurationsOnRestart(db)).toBe(0);
    now = await db.copyConfiguration.findUniqueOrThrow({ where: { id: c.id } });
    expect(now.enabled).toBe(true);
  });

  it('master orders that already existed when the worker started are baselined, never replayed as new copies', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const [child] = await makeChildren(u.id, 1);
    const c = await makeConfig(e, u.id, master.id, { automationAccounts: [child.id] });
    await masterOrder(e, u.id, master.id); // placed while no worker was watching
    const fresh = makeEngine({}, 'fresh-start');
    await pump(fresh, 2);
    expect(await tasksFor(c.id)).toHaveLength(0);
    expect(await brokerOrdersFor(child.clientCode)).toBe(0);
  });
});

describe('§13.18 database unavailable or recovered', () => {
  it('loops fail loudly while the DB is unreachable and lose nothing; work resumes when it recovers', async () => {
    const { u, master, child, c } = await oneChildWorld();
    await masterOrder(e, u.id, master.id);
    await e.watcher.pollOnce(true);

    const dead = new PrismaClient({ datasources: { db: { url: 'postgresql://copytrader:x@127.0.0.1:1/none?connect_timeout=1' } } });
    const down = { ...e, db: dead };
    await expect(processPendingEvents(down)).rejects.toThrow();
    await expect(runExecutorOnce(down)).rejects.toThrow();
    await dead.$disconnect();

    expect((await db.copyEvent.findMany({ where: { configurationId: c.id } }))[0].status).toBe('RECEIVED');
    await pump(e);
    const [t] = await tasksFor(c.id);
    expect(t.status).toBe('FILLED');
    expect(await brokerOrdersFor(child.clientCode)).toBe(1);
  });

  it('DB outage right after the broker accepted an order: the task is reconciled from the broker, not resubmitted', async () => {
    const { u, master, child, c } = await oneChildWorld();
    await masterOrder(e, u.id, master.id);
    await ingestOnly(e);

    let broken = false;
    const flaky = new Proxy(db, {
      get(target, prop) {
        if (broken && (prop === '$transaction' || prop === 'copyTask')) return () => Promise.reject(new Error('DB connection lost'));
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as PrismaClient;
    const wA = makeEngine({}, 'worker-flaky');
    const flakyDeps = { ...wA, db: flaky };
    const realPlace = wA.paper.placeOrder.bind(wA.paper);
    wA.paper.placeOrder = async (ctx, req) => {
      const r = await realPlace(ctx, req);
      broken = true; // DB dies right after the broker accepted
      return r;
    };
    await runExecutorOnce(flakyDeps); // error is logged, task stays SUBMITTING under lease
    broken = false;
    let [t] = await tasksFor(c.id);
    expect(t.status).toBe('SUBMITTING');

    await db.$executeRaw`UPDATE copy_tasks SET lease_until = now() - interval '1 second' WHERE id = ${t.id}::uuid`;
    await recoverExpiredLeases(e);
    await reconcileUnknownTasks(e);
    await pump(e, 1);
    [t] = await tasksFor(c.id);
    expect(['ACKNOWLEDGED', 'FILLED']).toContain(t.status);
    expect(await brokerOrdersFor(child.clientCode)).toBe(1);
  });
});

describe('§13.19 stale tasks, expired leases and concurrent workers', () => {
  it('raises a STALE_TASKS alert when queued work is not progressing', async () => {
    const { u, master, c } = await oneChildWorld();
    await masterOrder(e, u.id, master.id);
    await ingestOnly(e);
    const [t] = await tasksFor(c.id);
    await db.$executeRaw`UPDATE copy_tasks SET next_attempt_at = now() - interval '2 minutes' WHERE id = ${t.id}::uuid`;
    await raiseStaleTaskAlerts(e);
    expect(await db.alert.count({ where: { userId: u.id, code: 'STALE_TASKS' } })).toBe(1);
  });

  it('a copy that waited longer than MAX_COPY_DELAY_SECONDS is blocked instead of being placed late', async () => {
    const { u, master, child, c } = await oneChildWorld();
    await masterOrder(e, u.id, master.id);
    await ingestOnly(e);
    const [t0] = await tasksFor(c.id);
    await db.$executeRaw`UPDATE copy_tasks SET created_at = now() - interval '10 minutes' WHERE id = ${t0.id}::uuid`;
    await runExecutorOnce(e);
    const [t] = await tasksFor(c.id);
    expect(t.status).toBe('BLOCKED');
    expect(t.lastErrorCode).toBe('STALE');
    expect(await brokerOrdersFor(child.clientCode)).toBe(0);
  });

  it('a claimed-but-abandoned QUEUED task is re-claimable after its lease expires', async () => {
    const { u, master, c } = await oneChildWorld();
    await masterOrder(e, u.id, master.id);
    await ingestOnly(e);
    const a = makeEngine({}, 'worker-A');
    const b = makeEngine({}, 'worker-B');
    expect(await claimTasks(a)).toHaveLength(1);
    expect(await claimTasks(b)).toHaveLength(0); // leased by A
    const [t] = await tasksFor(c.id);
    await db.$executeRaw`UPDATE copy_tasks SET lease_until = now() - interval '1 second' WHERE id = ${t.id}::uuid`;
    expect(await claimTasks(b)).toEqual([t.id]);
  });

  it('two workers executing concurrently never submit the same task twice', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const kids = await makeChildren(u.id, 6);
    const c = await makeConfig(e, u.id, master.id, { automationAccounts: kids.map((k) => k.id) });
    await e.watcher.pollOnce(true);
    await masterOrder(e, u.id, master.id);
    await ingestOnly(e);
    const a = makeEngine({}, 'worker-A');
    const b = makeEngine({}, 'worker-B');
    await Promise.all([runExecutorOnce(a, 3), runExecutorOnce(b, 3), runExecutorOnce(a, 3), runExecutorOnce(b, 3)]);
    await pump(e, 2);
    const tasks = await tasksFor(c.id);
    expect(tasks).toHaveLength(6);
    expect(tasks.every((t) => t.status === 'FILLED')).toBe(true);
    for (const k of kids) {
      expect(await brokerOrdersFor(k.clientCode)).toBe(1);
      expect(byAccount(tasks, k.id)[0].attemptCount).toBe(1);
    }
  });
});
