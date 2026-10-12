/**
 * Copy-engine integration tests (spec §13: 1, 2, 3, 4, 6, 7, 8, 10, 11, 16, 17, 20).
 * Real Postgres (test DB), real engine loops, PAPER broker with fault injection.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ingestMasterObservation, processPendingEvents, runExecutorOnce, resolveRecipients } from '@ct/engine';
import {
  activate, byAccount, db, ingestOnly, makeAccount, makeChildren, makeConfig, makeEngine, makeGroup, makeUser, masterOrder, pump, resetDb, tasksFor, type Engine,
} from '../helpers/harness';

let e: Engine;
beforeEach(async () => {
  await resetDb();
  e = makeEngine();
});

const brokerOrdersFor = (clientCode: string) => db.paperBrokerOrder.count({ where: { clientCode } });

describe('§13.1 duplicate master event delivery', () => {
  it('the same master order seen via stream, poll and repeated polls produces one event and one task per child', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const kids = await makeChildren(u.id, 2);
    const g = await makeGroup(u.id, 'Family', kids.map((k) => k.id));
    const c = await makeConfig(e, u.id, master.id, { automationGroups: [g.id] });
    await e.watcher.pollOnce(true); // baseline
    const { brokerOrderId } = await masterOrder(e, u.id, master.id);

    // Deliver the identical observation many times through different sources.
    const [order] = (await e.paper.getOrderBook({ clientCode: master.clientCode, credentials: { clientCode: master.clientCode } })).filter((o) => o.brokerOrderId === brokerOrderId);
    const results = await Promise.all([
      ingestMasterObservation(db, master, order, 'stream'),
      ingestMasterObservation(db, master, order, 'stream'),
      ingestMasterObservation(db, master, order, 'poll'),
    ]);
    expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
    await pump(e, 3);
    await ingestMasterObservation(db, master, order, 'stream'); // late duplicate after processing
    await pump(e, 2);

    const events = await db.copyEvent.findMany({ where: { configurationId: c.id } });
    expect(events.filter((ev) => ev.eventType === 'NEW')).toHaveLength(1);
    const tasks = await tasksFor(c.id, { action: 'PLACE' });
    expect(tasks).toHaveLength(2);
    for (const k of kids) expect(await brokerOrdersFor(k.clientCode)).toBe(1);
  });

  it('the database rejects a second task for the same (event, child)', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const [k] = await makeChildren(u.id, 1);
    const c = await makeConfig(e, u.id, master.id, { automationAccounts: [k.id] });
    await e.watcher.pollOnce(true);
    await masterOrder(e, u.id, master.id);
    await ingestOnly(e);
    const [t] = await tasksFor(c.id);
    await expect(
      db.copyTask.create({ data: { eventId: t.eventId, childAccountId: k.id, action: 'PLACE', orderTag: 'DUPTAG000000000001', requestedQuantity: 1, resolution: {}, request: {} } }),
    ).rejects.toThrow();
  });
});

describe('§13.2 overlapping groups', () => {
  it('a child in two selected groups gets exactly one order; settings come from the higher-priority group', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const [a, shared, b] = await makeChildren(u.id, 3);
    const family = await makeGroup(u.id, 'My Family', [a.id, shared.id], { priority: 10, defaultMultiplier: 2 });
    const plan = await makeGroup(u.id, 'Plan 1 Customer', [shared.id, b.id], { priority: 50, defaultMultiplier: 1 });
    const c = await makeConfig(e, u.id, master.id, { automationGroups: [family.id, plan.id] });

    const preview = await resolveRecipients(db, u.id, c.id, { order: { symbol: 'SBIN-EQ', exchange: 'NSE', side: 'BUY', quantity: 10, lotSize: 1, price: 800 } });
    const sharedEntry = preview.recipients.find((r) => r.accountId === shared.id)!;
    expect(preview.recipients).toHaveLength(3);
    expect(sharedEntry.overlapping).toBe(true);
    expect(sharedEntry.primaryGroupId).toBe(family.id);

    await e.watcher.pollOnce(true);
    await masterOrder(e, u.id, master.id, { quantity: 10 });
    await pump(e);
    const tasks = await tasksFor(c.id);
    expect(byAccount(tasks, shared.id)).toHaveLength(1);
    expect(byAccount(tasks, shared.id)[0].requestedQuantity).toBe(20); // family multiplier 2×
    expect(byAccount(tasks, b.id)[0].requestedQuantity).toBe(10);
    expect(await brokerOrdersFor(shared.clientCode)).toBe(1);
  });

  it('per-account (member) override takes precedence over the group default', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const [a, b, acct] = await makeChildren(u.id, 3);
    await db.brokerAccount.update({ where: { id: acct.id }, data: { quantityModeOverride: 'FIXED', fixedQuantityOverride: 3 } });
    const g = await makeGroup(u.id, 'G', [{ id: a.id, multiplierOverride: 0.5 }, b.id, acct.id], { defaultMultiplier: 2 });
    const c = await makeConfig(e, u.id, master.id, { automationGroups: [g.id] });
    await e.watcher.pollOnce(true);
    await masterOrder(e, u.id, master.id, { quantity: 10 });
    await ingestOnly(e);
    const tasks = await tasksFor(c.id);
    expect(byAccount(tasks, a.id)[0].requestedQuantity).toBe(5); // member override 0.5×
    expect(byAccount(tasks, b.id)[0].requestedQuantity).toBe(20); // group default 2×
    expect(byAccount(tasks, acct.id)[0].requestedQuantity).toBe(3); // account FIXED override
  });
});

describe('§13.3 manual mode', () => {
  it('manual selection of one account excludes every other account, including automation groups', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const kids = await makeChildren(u.id, 4);
    const g = await makeGroup(u.id, 'All', kids.map((k) => k.id));
    const c = await makeConfig(e, u.id, master.id, { tradingMode: 'MANUAL', automationGroups: [g.id], manualAccounts: [kids[2].id] });
    expect(c.recipientScope).toBe('SELECTED');
    await e.watcher.pollOnce(true);
    await masterOrder(e, u.id, master.id);
    await pump(e);
    const tasks = await tasksFor(c.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].childAccountId).toBe(kids[2].id);
    expect(tasks[0].status).toBe('FILLED');
    for (const k of [kids[0], kids[1], kids[3]]) expect(await brokerOrdersFor(k.clientCode)).toBe(0);
  });
});

describe('§13.4 automation scope', () => {
  it('ALL_ENABLED targets only automation-eligible, enabled, connected children — never the master', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const eligible = await makeChildren(u.id, 2);
    const notEligible = await makeAccount(u.id, 'CHILD', { automationEligible: false });
    const other = await makeUser('other');
    await makeAccount(other.id, 'CHILD'); // another user's eligible child must never appear
    const c = await makeConfig(e, u.id, master.id, { recipientScope: 'ALL_ENABLED' });
    await e.watcher.pollOnce(true);
    await masterOrder(e, u.id, master.id);
    await pump(e);
    const tasks = await tasksFor(c.id);
    const queuedIds = tasks.filter((t) => t.status !== 'BLOCKED').map((t) => t.childAccountId).sort();
    expect(queuedIds).toEqual(eligible.map((k) => k.id).sort());
    expect(tasks.find((t) => t.childAccountId === master.id)).toBeUndefined();
    expect(byAccount(tasks, notEligible.id).every((t) => t.status === 'BLOCKED')).toBe(true);
    expect(tasks.every((t) => t.childAccount.userId === u.id)).toBe(true);
  });

  it('SELECTED scope only reaches members of the configured groups', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const [inGroup, outside] = await makeChildren(u.id, 2);
    const g = await makeGroup(u.id, 'Plan 2 Customer', [inGroup.id]);
    const c = await makeConfig(e, u.id, master.id, { automationGroups: [g.id] });
    await e.watcher.pollOnce(true);
    await masterOrder(e, u.id, master.id);
    await pump(e);
    const tasks = await tasksFor(c.id);
    expect(tasks.map((t) => t.childAccountId)).toEqual([inGroup.id]);
    expect(await brokerOrdersFor(outside.clientCode)).toBe(0);
  });
});

describe('§13.6 / §13.7 disabled or disconnected recipients', () => {
  it('disabled group, disabled member, copy-disabled and disconnected accounts receive no orders', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const ok = await makeAccount(u.id, 'CHILD');
    const memberOff = await makeAccount(u.id, 'CHILD');
    const copyOff = await makeAccount(u.id, 'CHILD', { copyEnabled: false });
    const disconnected = await makeAccount(u.id, 'CHILD', { connectionStatus: 'DISCONNECTED' });
    const inDisabledGroup = await makeAccount(u.id, 'CHILD');
    const g = await makeGroup(u.id, 'Main', [ok.id, { id: memberOff.id, enabled: false }, copyOff.id, disconnected.id]);
    const off = await makeGroup(u.id, 'Off', [inDisabledGroup.id], { enabled: false });
    const c = await makeConfig(e, u.id, master.id, { automationGroups: [g.id, off.id] });

    const preview = await resolveRecipients(db, u.id, c.id);
    const reasons = (id: string) => preview.recipients.find((r) => r.accountId === id)?.exclusionReasons ?? ['NOT_LISTED'];
    expect(reasons(ok.id)).toEqual([]);
    expect(reasons(memberOff.id)).toContain('MEMBER_DISABLED');
    expect(reasons(copyOff.id)).toContain('ACCOUNT_COPY_DISABLED');
    expect(reasons(disconnected.id)).toContain('ACCOUNT_DISCONNECTED');
    expect(reasons(inDisabledGroup.id).some((r) => r === 'GROUP_DISABLED' || r === 'NOT_LISTED')).toBe(true);

    await e.watcher.pollOnce(true);
    await masterOrder(e, u.id, master.id);
    await pump(e);
    const tasks = await tasksFor(c.id);
    expect(tasks.filter((t) => t.status === 'FILLED').map((t) => t.childAccountId)).toEqual([ok.id]);
    for (const a of [memberOff, copyOff, disconnected, inDisabledGroup]) expect(await brokerOrdersFor(a.clientCode)).toBe(0);
  });

  it('an account that disconnects after the event was accepted is blocked at submission time', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const [a, b] = await makeChildren(u.id, 2);
    const c = await makeConfig(e, u.id, master.id, { automationAccounts: [a.id, b.id] });
    await e.watcher.pollOnce(true);
    await masterOrder(e, u.id, master.id);
    await ingestOnly(e); // tasks QUEUED
    await db.brokerAccount.update({ where: { id: b.id }, data: { connectionStatus: 'DISCONNECTED' } });
    await pump(e);
    const tasks = await tasksFor(c.id);
    expect(byAccount(tasks, a.id)[0].status).toBe('FILLED');
    expect(byAccount(tasks, b.id)[0].status).toBe('BLOCKED');
    expect(byAccount(tasks, b.id)[0].lastErrorCode).toBe('ACCOUNT_DISCONNECTED');
    expect(await brokerOrdersFor(b.clientCode)).toBe(0);
  });
});

describe('§13.8 risk limit breach', () => {
  it('blocks copies above max quantity, outside the exchange allowlist, or above max order value — server-side', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const capped = await makeAccount(u.id, 'CHILD', { maxOrderQuantity: 5 });
    const fine = await makeAccount(u.id, 'CHILD');
    const c = await makeConfig(e, u.id, master.id, { automationAccounts: [capped.id, fine.id] });
    await e.watcher.pollOnce(true);
    await masterOrder(e, u.id, master.id, { quantity: 10 });
    await pump(e);
    let tasks = await tasksFor(c.id);
    expect(byAccount(tasks, capped.id)[0].status).toBe('BLOCKED');
    expect(byAccount(tasks, capped.id)[0].lastErrorCode).toBe('QTY_ABOVE_MAX'); // never silently reduced
    expect(byAccount(tasks, fine.id)[0].status).toBe('FILLED');

    await db.riskSetting.create({ data: { userId: u.id, configurationId: c.id, allowedExchanges: ['NFO'] } });
    await masterOrder(e, u.id, master.id, { quantity: 1 });
    await pump(e);
    tasks = await tasksFor(c.id);
    const second = tasks.filter((t) => t.requestedQuantity === 1 || t.status === 'BLOCKED').filter((t) => t.event.id !== byAccount(tasks, capped.id)[0].eventId);
    expect(second.length).toBe(2);
    expect(second.every((t) => t.status === 'BLOCKED' && t.lastErrorCode?.startsWith('EXCHANGE_NOT_ALLOWED'))).toBe(true);

    await db.riskSetting.update({ where: { configurationId: c.id }, data: { allowedExchanges: [], maxOrderValue: 1000 } });
    await masterOrder(e, u.id, master.id, { quantity: 2, price: 800 }); // value 1600 > 1000
    await pump(e);
    const events = await db.copyEvent.findMany({ where: { configurationId: c.id }, orderBy: { receivedAt: 'desc' }, take: 1 });
    const third = await tasksFor(c.id, { eventId: events[0].id });
    expect(third.every((t) => t.status === 'BLOCKED' && t.lastErrorCode?.startsWith('ORDER_VALUE_ABOVE_MAX'))).toBe(true);
  });
});

describe('§13.10 rejected child order', () => {
  it('one child rejected by the broker does not affect the others', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const [a, bad, c3] = await makeChildren(u.id, 3);
    e.paper.setFaults(bad.clientCode, { rejectNext: { count: 1, reason: 'Insufficient margin' } });
    const c = await makeConfig(e, u.id, master.id, { automationAccounts: [a.id, bad.id, c3.id] });
    await e.watcher.pollOnce(true);
    await masterOrder(e, u.id, master.id);
    await pump(e);
    const tasks = await tasksFor(c.id);
    expect(byAccount(tasks, bad.id)[0].status).toBe('REJECTED');
    expect(byAccount(tasks, bad.id)[0].lastErrorMessage).toContain('Insufficient margin');
    expect(byAccount(tasks, a.id)[0].status).toBe('FILLED');
    expect(byAccount(tasks, c3.id)[0].status).toBe('FILLED');
    expect(await db.alert.count({ where: { userId: u.id, code: 'CHILD_ORDER_REJECTED' } })).toBe(1);
    expect(byAccount(tasks, bad.id)[0].attemptCount).toBe(1); // rejections are not retried
  });
});

describe('§13.11 partial fills, modifications and cancellations', () => {
  it('tracks partial fills, propagates a modify and then a cancel using the accepted quantity rule', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const [a, b] = await makeChildren(u.id, 2);
    for (const k of [a, b]) e.paper.setFaults(k.clientCode, { autoFillAfterMs: null }); // keep child orders open
    const g = await makeGroup(u.id, 'G', [a.id, b.id], { defaultMultiplier: 2 });
    const c = await makeConfig(e, u.id, master.id, { automationGroups: [g.id] });
    await e.watcher.pollOnce(true);
    const { brokerOrderId } = await masterOrder(e, u.id, master.id, { quantity: 10, price: 800 });
    await pump(e);
    let place = await tasksFor(c.id, { action: 'PLACE' });
    expect(place.map((t) => t.status)).toEqual(['ACKNOWLEDGED', 'ACKNOWLEDGED']);

    // Partial fill of child A at the broker.
    await e.paper.fill(a.clientCode, byAccount(place, a.id)[0].brokerOrderId!, 6, 800);
    await pump(e, 1);
    place = await tasksFor(c.id, { action: 'PLACE' });
    expect(byAccount(place, a.id)[0].status).toBe('PARTIALLY_FILLED');
    expect(byAccount(place, a.id)[0].filledQuantity).toBe(6);

    // Change the group multiplier AFTER acceptance: the modify must still use the accepted 2× rule.
    await db.copyGroup.update({ where: { id: g.id }, data: { defaultMultiplier: 5 } });
    await masterOrder(e, u.id, master.id, { action: 'MODIFY', brokerOrderId, quantity: 15, price: 805 });
    await pump(e);
    const modify = await tasksFor(c.id, { action: 'MODIFY' });
    expect(modify).toHaveLength(2);
    expect(modify.every((t) => t.status === 'ACKNOWLEDGED' && t.requestedQuantity === 30)).toBe(true);
    const bookB = await e.paper.getOrderBook({ clientCode: b.clientCode, credentials: { clientCode: b.clientCode } });
    expect(bookB[0].quantity).toBe(30);
    expect(bookB[0].price).toBe(805);

    await masterOrder(e, u.id, master.id, { action: 'CANCEL', brokerOrderId });
    await pump(e);
    const cancel = await tasksFor(c.id, { action: 'CANCEL' });
    expect(cancel).toHaveLength(2);
    expect(cancel.every((t) => t.status === 'ACKNOWLEDGED')).toBe(true);
    place = await tasksFor(c.id, { action: 'PLACE' });
    expect(place.every((t) => t.status === 'CANCELLED')).toBe(true);
    expect(byAccount(place, a.id)[0].filledQuantity).toBe(6); // filled part is kept, never liquidated
  });

  it('a master cancel before the child was submitted cancels the queued task locally (nothing sent)', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const [a] = await makeChildren(u.id, 1);
    const c = await makeConfig(e, u.id, master.id, { automationAccounts: [a.id] });
    await e.watcher.pollOnce(true);
    const { brokerOrderId } = await masterOrder(e, u.id, master.id);
    await ingestOnly(e); // task QUEUED, not executed
    await masterOrder(e, u.id, master.id, { action: 'CANCEL', brokerOrderId });
    await ingestOnly(e);
    await pump(e);
    const [t] = await tasksFor(c.id, { action: 'PLACE' });
    expect(t.status).toBe('CANCELLED');
    expect(await brokerOrdersFor(a.clientCode)).toBe(0);
  });
});

describe('§13.16 invalid or expired broker credentials', () => {
  it('expired child session fails the task, marks the account EXPIRED, alerts, and excludes it next time', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const [a, expired] = await makeChildren(u.id, 2);
    e.paper.setFaults(expired.clientCode, { authExpired: true });
    const c = await makeConfig(e, u.id, master.id, { automationAccounts: [a.id, expired.id] });
    await e.watcher.pollOnce(true);
    await masterOrder(e, u.id, master.id);
    await pump(e);
    let tasks = await tasksFor(c.id);
    expect(byAccount(tasks, expired.id)[0].status).toBe('FAILED');
    expect(byAccount(tasks, a.id)[0].status).toBe('FILLED');
    expect((await db.brokerAccount.findUniqueOrThrow({ where: { id: expired.id } })).connectionStatus).toBe('EXPIRED');
    expect(await db.alert.count({ where: { userId: u.id, code: 'BROKER_SESSION_EXPIRED', severity: 'CRITICAL' } })).toBeGreaterThan(0);

    await masterOrder(e, u.id, master.id);
    await pump(e);
    tasks = await tasksFor(c.id);
    const latest = byAccount(tasks, expired.id).at(-1)!;
    expect(latest.status).toBe('BLOCKED');
    expect(latest.lastErrorCode).toContain('ACCOUNT_DISCONNECTED');
  });

  it('an expired master session raises a critical alert and creates no copies', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const [a] = await makeChildren(u.id, 1);
    const c = await makeConfig(e, u.id, master.id, { automationAccounts: [a.id] });
    await e.watcher.pollOnce(true);
    e.paper.setFaults(master.clientCode, { authExpired: true });
    await pump(e, 2);
    expect((await db.brokerAccount.findUniqueOrThrow({ where: { id: master.id } })).connectionStatus).not.toBe('CONNECTED');
    expect(await db.alert.count({ where: { userId: u.id, severity: 'CRITICAL' } })).toBeGreaterThan(0);
    expect(await tasksFor(c.id)).toHaveLength(0);
  });
});

describe('§13.17 broker rate limiting', () => {
  it('a rate-limited submission is re-queued with backoff and placed exactly once', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const [a] = await makeChildren(u.id, 1);
    e.paper.setFaults(a.clientCode, { rateLimitNext: 1 });
    const c = await makeConfig(e, u.id, master.id, { automationAccounts: [a.id] });
    await e.watcher.pollOnce(true);
    await masterOrder(e, u.id, master.id);
    await ingestOnly(e);
    await runExecutorOnce(e);
    let [t] = await tasksFor(c.id);
    expect(t.status).toBe('QUEUED');
    expect(t.lastErrorCode).toBe('RATE_LIMITED');
    expect(t.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    await new Promise((r) => setTimeout(r, 1100));
    await pump(e);
    [t] = await tasksFor(c.id);
    expect(t.status).toBe('FILLED');
    expect(t.attemptCount).toBe(2);
    expect(await brokerOrdersFor(a.clientCode)).toBe(1);
  });
});

describe('§13.20 configuration or membership changed after an event was accepted', () => {
  it('accepted events keep their recipient snapshot; later events use the new configuration', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const [a, b] = await makeChildren(u.id, 2);
    const g = await makeGroup(u.id, 'G', [a.id, b.id]);
    const c = await makeConfig(e, u.id, master.id, { automationGroups: [g.id] });
    await e.watcher.pollOnce(true);
    await masterOrder(e, u.id, master.id, { quantity: 10 });
    await ingestOnly(e); // accepted + snapshotted, not yet executed

    // Membership & settings change after acceptance.
    await db.copyGroupMember.deleteMany({ where: { groupId: g.id, childAccountId: b.id } });
    await db.copyGroup.update({ where: { id: g.id }, data: { defaultMultiplier: 3 } });
    await pump(e);
    let tasks = await tasksFor(c.id);
    expect(tasks).toHaveLength(2);
    expect(tasks.every((t) => t.status === 'FILLED' && t.requestedQuantity === 10)).toBe(true);
    const [ev] = await db.copyEvent.findMany({ where: { configurationId: c.id } });
    expect(ev.configVersion).toBe(c.version);
    expect((ev.recipientSnapshot as { recipients: unknown[] }).recipients).toHaveLength(2);

    await masterOrder(e, u.id, master.id, { quantity: 10 });
    await pump(e);
    tasks = await tasksFor(c.id);
    const second = tasks.filter((t) => t.eventId !== ev.id);
    expect(second.map((t) => [t.childAccountId, t.requestedQuantity])).toEqual([[a.id, 30]]);
  });

  it('an event still waiting when the configuration is paused is ignored (no tasks created)', async () => {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const [a] = await makeChildren(u.id, 1);
    const c = await makeConfig(e, u.id, master.id, { automationAccounts: [a.id] });
    await e.watcher.pollOnce(true);
    await masterOrder(e, u.id, master.id);
    await e.watcher.pollOnce(true); // event RECEIVED, not processed
    await db.copyConfiguration.update({ where: { id: c.id }, data: { enabled: false, version: { increment: 1 } } });
    await processPendingEvents(e);
    const [ev] = await db.copyEvent.findMany({ where: { configurationId: c.id } });
    expect(ev.status).toBe('IGNORED');
    expect(ev.decision).toBe('CONFIG_PAUSED');
    expect(await tasksFor(c.id)).toHaveLength(0);
    // Re-activation does NOT replay the ignored event.
    await activate(e, u.id, c.id);
    await pump(e);
    expect(await tasksFor(c.id)).toHaveLength(0);
  });
});
