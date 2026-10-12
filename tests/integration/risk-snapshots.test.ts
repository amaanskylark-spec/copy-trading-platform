/**
 * Daily-loss enforcement end to end: broker position P&L → daily_risk_snapshots → recipient
 * resolution blocks exposure-increasing copies; exposure-reducing copies still go through;
 * unreliable P&L never blocks but raises an alert so the user knows the guard is inactive.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { istDateOnly, snapshotDailyRisk, summarisePositions } from '@ct/engine';
import type { NormalizedPosition } from '@ct/broker-adapter';
import { db, makeAccount, makeConfig, makeEngine, makeGroup, makeUser, masterOrder, pump, resetDb, tasksFor, type Engine } from '../helpers/harness';

let e: Engine;
beforeEach(async () => {
  await resetDb();
  e = makeEngine();
});

describe('summarisePositions', () => {
  it('is reliable only when every position reports both realised and unrealised P&L', () => {
    expect(summarisePositions([{ symbol: 'A', exchange: 'NSE', netQuantity: 10, averagePrice: 100, realizedPnl: -50, unrealizedPnl: -25 }])).toEqual({ realized: -50, unrealized: -25, exposure: 1000, reliable: true });
    expect(summarisePositions([{ symbol: 'A', exchange: 'NSE', netQuantity: -5, averagePrice: 100, ltp: 110, realizedPnl: 0, unrealizedPnl: null }]).reliable).toBe(false);
    expect(summarisePositions([]).reliable).toBe(true);
  });
});

describe('daily loss limit', () => {
  async function setup(pnl: { realized: number | null; unrealized: number | null }) {
    const u = await makeUser();
    const master = await makeAccount(u.id, 'MASTER');
    const loser = await makeAccount(u.id, 'CHILD', { displayName: 'Loser', maxDailyLoss: 1000 });
    const fine = await makeAccount(u.id, 'CHILD', { displayName: 'Fine', maxDailyLoss: 1000 });
    const g = await makeGroup(u.id, 'All', [loser.id, fine.id]);
    const c = await makeConfig(e, u.id, master.id, { automationGroups: [g.id] });
    const orig = e.paper.getPositions.bind(e.paper);
    vi.spyOn(e.paper, 'getPositions').mockImplementation(async (ctx) => {
      if (ctx.clientCode === loser.clientCode) {
        return [{ symbol: 'SBIN-EQ', exchange: 'NSE', productType: 'INTRADAY', netQuantity: 10, averagePrice: 800, realizedPnl: pnl.realized, unrealizedPnl: pnl.unrealized } as NormalizedPosition];
      }
      return orig(ctx);
    });
    return { u, master, loser, fine, c };
  }

  it('blocks exposure-increasing copies for an account past its loss limit, others unaffected', async () => {
    const { u, master, loser, fine, c } = await setup({ realized: -700, unrealized: -400 });
    expect(await snapshotDailyRisk(e)).toBe(2);
    const snap = await db.dailyRiskSnapshot.findUniqueOrThrow({ where: { accountId_tradingDate: { accountId: loser.id, tradingDate: istDateOnly() } } });
    expect(snap.pnlReliable).toBe(true);
    expect(Number(snap.realizedPnl) + Number(snap.unrealizedPnl)).toBe(-1100);

    await e.watcher.pollOnce(true);
    await masterOrder(e, u.id, master.id, { side: 'BUY', quantity: 10, price: 800 });
    await pump(e, 3);
    const tasks = await tasksFor(c.id);
    const byId = new Map(tasks.map((t) => [t.childAccountId, t]));
    expect(byId.get(loser.id)!.status).toBe('BLOCKED');
    expect(JSON.stringify(byId.get(loser.id)!.resolution)).toContain('DAILY_LOSS_LIMIT');
    expect(byId.get(fine.id)!.status).toBe('FILLED');
  });

  it('does not block when the account is within its limit', async () => {
    const { u, master, loser, c } = await setup({ realized: -200, unrealized: -100 });
    await snapshotDailyRisk(e);
    await e.watcher.pollOnce(true);
    await masterOrder(e, u.id, master.id);
    await pump(e, 3);
    const t = (await tasksFor(c.id)).find((x) => x.childAccountId === loser.id)!;
    expect(t.status).toBe('FILLED');
  });

  it('unreliable P&L never blocks, but raises a DAILY_LOSS_UNVERIFIABLE alert once', async () => {
    const { u, master, loser, c } = await setup({ realized: -5000, unrealized: null });
    await snapshotDailyRisk(e);
    await snapshotDailyRisk(e);
    const alerts = await db.alert.findMany({ where: { userId: u.id, code: 'DAILY_LOSS_UNVERIFIABLE' } });
    expect(alerts).toHaveLength(1);
    expect(alerts[0].entityId).toBe(loser.id);
    await e.watcher.pollOnce(true);
    await masterOrder(e, u.id, master.id);
    await pump(e, 3);
    expect((await tasksFor(c.id)).find((x) => x.childAccountId === loser.id)!.status).toBe('FILLED');
  });

  it('a failed position read marks the existing snapshot unreliable instead of trusting stale numbers', async () => {
    const { loser } = await setup({ realized: -2000, unrealized: 0 });
    await snapshotDailyRisk(e);
    vi.spyOn(e.paper, 'getPositions').mockRejectedValue(new Error('broker down'));
    await snapshotDailyRisk(e);
    const snap = await db.dailyRiskSnapshot.findUniqueOrThrow({ where: { accountId_tradingDate: { accountId: loser.id, tradingDate: istDateOnly() } } });
    expect(snap.pnlReliable).toBe(false);
  });
});
