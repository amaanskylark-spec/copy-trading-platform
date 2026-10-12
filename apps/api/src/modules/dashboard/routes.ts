import { Router } from 'express';
import { simulateMasterOrderSchema } from '@ct/shared';
import { listPaperMasterOrders, resolveRecipients, simulateMasterOrder, startOfIstDay } from '@ct/engine';
import type { ApiDeps } from '../../deps.js';
import { ah, parse } from '../../middleware/errors.js';
import { uid } from '../../middleware/auth.js';

export async function workerStatus(deps: ApiDeps) {
  const hb = await deps.db.workerHeartbeat.findMany({ orderBy: { lastSeen: 'desc' }, take: 5 });
  const staleAfterMs = deps.cfg.WORKER_HEARTBEAT_SECONDS * 3000;
  const latest = hb[0];
  return {
    healthy: !!latest && Date.now() - latest.lastSeen.getTime() < staleAfterMs,
    lastSeen: latest?.lastSeen ?? null,
    workers: hb.map((w) => ({ workerId: w.workerId, hostname: w.hostname, lastSeen: w.lastSeen, startedAt: w.startedAt, healthy: Date.now() - w.lastSeen.getTime() < staleAfterMs })),
  };
}

export function dashboardRoutes(deps: ApiDeps) {
  const r = Router();
  const { db, brokers } = deps;

  r.get(
    '/dashboard/summary',
    ah(async (req, res) => {
      const userId = uid(req);
      const since = startOfIstDay();
      const [control, accounts, groups, configs, taskGroups, eventsToday, recent, alerts, worker] = await Promise.all([
        db.tradingControl.findUnique({ where: { userId } }),
        db.brokerAccount.findMany({ where: { userId, deletedAt: null }, select: { id: true, accountRole: true, connectionStatus: true, copyEnabled: true, blocked: true, displayName: true, broker: true } }),
        db.copyGroup.findMany({ where: { userId, deletedAt: null }, select: { id: true, name: true, enabled: true, _count: { select: { members: true } } } }),
        db.copyConfiguration.findMany({ where: { userId, deletedAt: null }, include: { masterAccount: { select: { displayName: true, connectionStatus: true, broker: true } } }, orderBy: { createdAt: 'asc' } }),
        db.copyTask.groupBy({ by: ['status'], where: { event: { userId }, createdAt: { gte: since } }, _count: { _all: true } }),
        db.copyEvent.count({ where: { userId, receivedAt: { gte: since } } }),
        db.copyTask.findMany({
          where: { event: { userId } },
          include: { childAccount: { select: { displayName: true } }, event: { select: { eventType: true, sourceOrderKey: true, configuration: { select: { name: true } } } } },
          orderBy: { updatedAt: 'desc' },
          take: 12,
        }),
        db.alert.findMany({ where: { userId, acknowledgedAt: null }, orderBy: { createdAt: 'desc' }, take: 10 }),
        workerStatus(deps),
      ]);

      const configurations = [];
      for (const c of configs) {
        const preview = await resolveRecipients(db, userId, c.id).catch(() => null);
        configurations.push({
          id: c.id,
          name: c.name,
          tradingMode: c.tradingMode,
          recipientScope: c.recipientScope,
          executionMode: c.executionMode,
          enabled: c.enabled,
          version: c.version,
          pausedReason: c.pausedReason,
          activatedAt: c.activatedAt,
          masterAccount: c.masterAccount,
          eligibleCount: preview?.eligibleCount ?? 0,
          excludedCount: preview?.excludedCount ?? 0,
          warnings: preview?.warnings ?? [],
        });
      }
      const tasksToday: Record<string, number> = {};
      for (const t of taskGroups) tasksToday[t.status] = t._count._all;
      const pending = await db.copyTask.count({ where: { event: { userId }, status: { in: ['RECEIVED', 'VALIDATED', 'QUEUED', 'SUBMITTING', 'UNKNOWN'] } } });

      res.json({
        data: {
          killSwitch: { active: !!control?.killSwitchActive, reason: control?.killSwitchReason ?? null, at: control?.killSwitchAt ?? null },
          worker,
          masters: accounts.filter((a) => a.accountRole === 'MASTER'),
          accountStats: {
            total: accounts.length,
            children: accounts.filter((a) => a.accountRole === 'CHILD').length,
            connected: accounts.filter((a) => a.connectionStatus === 'CONNECTED').length,
            disconnected: accounts.filter((a) => a.connectionStatus !== 'CONNECTED').length,
            copyEligible: accounts.filter((a) => a.accountRole === 'CHILD' && a.copyEnabled && !a.blocked && a.connectionStatus === 'CONNECTED').length,
          },
          groupStats: { total: groups.length, enabled: groups.filter((g) => g.enabled).length, groups: groups.map((g) => ({ id: g.id, name: g.name, enabled: g.enabled, members: g._count.members })) },
          configurations,
          today: { events: eventsToday, tasks: tasksToday, pending },
          recentActivity: recent.map((t) => ({
            id: t.id,
            account: t.childAccount.displayName,
            configuration: t.event.configuration.name,
            eventType: t.event.eventType,
            action: t.action,
            masterOrderId: t.event.sourceOrderKey,
            symbol: (t.request as { symbol?: string }).symbol ?? null,
            side: (t.request as { side?: string }).side ?? null,
            quantity: t.requestedQuantity,
            filled: t.filledQuantity,
            status: t.status,
            error: t.lastErrorMessage,
            updatedAt: t.updatedAt,
          })),
          alerts,
        },
      });
    }),
  );

  // ── Paper simulator (development / paper testing only) ──
  r.post(
    '/simulator/master-orders',
    ah(async (req, res) => {
      const body = parse(simulateMasterOrderSchema, req.body);
      res.status(201).json({ data: await simulateMasterOrder(db, brokers, uid(req), body) });
    }),
  );

  r.get(
    '/simulator/master-orders',
    ah(async (req, res) => {
      const id = String(req.query.masterAccountId ?? '');
      const orders = await listPaperMasterOrders(db, brokers, uid(req), id);
      res.json({ data: orders.reverse().slice(0, 50) });
    }),
  );

  return r;
}
