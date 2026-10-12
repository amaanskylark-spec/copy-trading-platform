import { Router } from 'express';
import { z } from 'zod';
import { maskClientCode, paginationSchema, taskFilterSchema, COPY_EVENT_STATUSES, ORDER_STATUSES } from '@ct/shared';
import { loadBrokerContext } from '@ct/engine';
import { asBrokerError } from '@ct/broker-adapter';
import type { Prisma } from '@ct/database';
import type { ApiDeps } from '../../deps.js';
import { ah, notFound, parse } from '../../middleware/errors.js';
import { uid } from '../../middleware/auth.js';

const orderFilter = paginationSchema.extend({
  accountId: z.string().uuid().optional(),
  symbol: z.string().trim().max(40).optional(),
  status: z.enum(ORDER_STATUSES).optional(),
  isMaster: z.enum(['true', 'false']).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

const eventFilter = paginationSchema.extend({
  configurationId: z.string().uuid().optional(),
  status: z.enum(COPY_EVENT_STATUSES).optional(),
  eventType: z.enum(['NEW', 'MODIFY', 'CANCEL']).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

export function tradingDataRoutes(deps: ApiDeps) {
  const r = Router();
  const { db, ecfg, brokers } = deps;

  r.get(
    '/orders',
    ah(async (req, res) => {
      const userId = uid(req);
      const f = parse(orderFilter, req.query);
      const where: Prisma.OrderWhereInput = {
        account: { userId },
        ...(f.accountId ? { accountId: f.accountId } : {}),
        ...(f.symbol ? { symbol: { contains: f.symbol, mode: 'insensitive' } } : {}),
        ...(f.status ? { status: f.status } : {}),
        ...(f.isMaster ? { isMaster: f.isMaster === 'true' } : {}),
        ...(f.from || f.to ? { createdAt: { gte: f.from, lte: f.to } } : {}),
      };
      const [total, rows] = await Promise.all([
        db.order.count({ where }),
        db.order.findMany({
          where,
          include: { account: { select: { displayName: true, clientCode: true, accountRole: true } }, childMappings: { select: { masterOrderReference: true, copyTaskId: true } } },
          orderBy: { createdAt: 'desc' },
          skip: (f.page - 1) * f.pageSize,
          take: f.pageSize,
        }),
      ]);
      res.json({
        data: rows.map((o) => ({
          ...o,
          price: o.price != null ? Number(o.price) : null,
          triggerPrice: o.triggerPrice != null ? Number(o.triggerPrice) : null,
          averageFillPrice: o.averageFillPrice != null ? Number(o.averageFillPrice) : null,
          account: { displayName: o.account.displayName, clientCodeMasked: maskClientCode(o.account.clientCode), accountRole: o.account.accountRole },
          masterOrderReference: o.childMappings[0]?.masterOrderReference ?? null,
        })),
        meta: { page: f.page, pageSize: f.pageSize, total },
      });
    }),
  );

  /** Live positions fetched from the broker (or the paper simulator) for the user's accounts. */
  r.get(
    '/positions',
    ah(async (req, res) => {
      const userId = uid(req);
      const accountId = typeof req.query.accountId === 'string' ? req.query.accountId : undefined;
      const accounts = await db.brokerAccount.findMany({ where: { userId, deletedAt: null, ...(accountId ? { id: accountId } : {}) }, orderBy: { displayName: 'asc' } });
      const out = [];
      for (const a of accounts) {
        const adapter = brokers.forAccount(a);
        try {
          if (a.connectionStatus !== 'CONNECTED') throw new Error(`Account ${a.connectionStatus}`);
          const positions = await adapter.getPositions(await loadBrokerContext(db, a, ecfg));
          out.push({ accountId: a.id, displayName: a.displayName, broker: a.broker, accountRole: a.accountRole, source: a.broker === 'PAPER' ? 'PAPER_SIMULATOR' : 'BROKER', positions, error: null });
        } catch (e) {
          out.push({ accountId: a.id, displayName: a.displayName, broker: a.broker, accountRole: a.accountRole, source: a.broker === 'PAPER' ? 'PAPER_SIMULATOR' : 'BROKER', positions: [], error: asBrokerError(e).message });
        }
      }
      res.json({ data: out });
    }),
  );

  r.get(
    '/copy-events',
    ah(async (req, res) => {
      const userId = uid(req);
      const f = parse(eventFilter, req.query);
      const where: Prisma.CopyEventWhereInput = {
        userId,
        ...(f.configurationId ? { configurationId: f.configurationId } : {}),
        ...(f.status ? { status: f.status } : {}),
        ...(f.eventType ? { eventType: f.eventType } : {}),
        ...(f.from || f.to ? { receivedAt: { gte: f.from, lte: f.to } } : {}),
      };
      const [total, rows] = await Promise.all([
        db.copyEvent.count({ where }),
        db.copyEvent.findMany({
          where,
          include: { configuration: { select: { name: true } }, tasks: { select: { status: true } } },
          orderBy: { receivedAt: 'desc' },
          skip: (f.page - 1) * f.pageSize,
          take: f.pageSize,
        }),
      ]);
      res.json({
        data: rows.map((e) => {
          const order = (e.payload as { order?: Record<string, unknown> }).order ?? {};
          const counts: Record<string, number> = {};
          for (const t of e.tasks) counts[t.status] = (counts[t.status] ?? 0) + 1;
          return {
            id: e.id,
            configurationId: e.configurationId,
            configurationName: e.configuration.name,
            sourceOrderKey: e.sourceOrderKey,
            eventType: e.eventType,
            status: e.status,
            decision: e.decision,
            configVersion: e.configVersion,
            tradingModeAtAccept: e.tradingModeAtAccept,
            executionModeAtAccept: e.executionModeAtAccept,
            symbol: order.symbol ?? null,
            side: order.side ?? null,
            quantity: order.quantity ?? null,
            orderType: order.orderType ?? null,
            price: order.price ?? null,
            taskCounts: counts,
            receivedAt: e.receivedAt,
            processedAt: e.processedAt,
          };
        }),
        meta: { page: f.page, pageSize: f.pageSize, total },
      });
    }),
  );

  r.get(
    '/copy-events/:id',
    ah(async (req, res) => {
      const userId = uid(req);
      const e = await db.copyEvent.findFirst({
        where: { id: req.params.id, userId },
        include: { configuration: { select: { name: true } }, tasks: { include: { childAccount: { select: { displayName: true } }, transitions: { orderBy: { createdAt: 'asc' } } } } },
      });
      if (!e) throw notFound('Event');
      res.json({ data: e });
    }),
  );

  r.get(
    '/copy-tasks',
    ah(async (req, res) => {
      const userId = uid(req);
      const f = parse(taskFilterSchema, req.query);
      const where: Prisma.CopyTaskWhereInput = {
        event: { userId, ...(f.configurationId ? { configurationId: f.configurationId } : {}) },
        ...(f.status ? { status: f.status } : {}),
        ...(f.accountId ? { childAccountId: f.accountId } : {}),
        ...(f.groupId ? { resolution: { path: ['primaryGroupId'], equals: f.groupId } } : {}),
        ...(f.symbol ? { request: { path: ['symbol'], string_contains: f.symbol.toUpperCase() } } : {}),
        ...(f.from || f.to ? { createdAt: { gte: f.from, lte: f.to } } : {}),
      };
      const [total, rows] = await Promise.all([
        db.copyTask.count({ where }),
        db.copyTask.findMany({
          where,
          include: {
            childAccount: { select: { displayName: true, clientCode: true, broker: true } },
            event: { select: { id: true, sourceOrderKey: true, eventType: true, receivedAt: true, configuration: { select: { id: true, name: true } }, payload: true } },
            mapping: { include: { childOrder: true } },
          },
          orderBy: { createdAt: 'desc' },
          skip: (f.page - 1) * f.pageSize,
          take: f.pageSize,
        }),
      ]);
      res.json({
        data: rows.map((t) => {
          const reqd = t.request as Record<string, unknown>;
          const master = (t.event.payload as { order?: Record<string, unknown> }).order ?? {};
          const resolution = t.resolution as { primaryGroupName?: string; rule?: unknown };
          return {
            id: t.id,
            action: t.action,
            status: t.status,
            account: { id: t.childAccountId, displayName: t.childAccount.displayName, clientCodeMasked: maskClientCode(t.childAccount.clientCode), broker: t.childAccount.broker },
            configuration: t.event.configuration,
            eventId: t.event.id,
            eventType: t.event.eventType,
            masterOrderId: t.event.sourceOrderKey,
            masterQuantity: master.quantity ?? null,
            masterPrice: master.price ?? master.averagePrice ?? null,
            symbol: (reqd.symbol as string) ?? (master.symbol as string) ?? null,
            exchange: (reqd.exchange as string) ?? (master.exchange as string) ?? null,
            side: (reqd.side as string) ?? (master.side as string) ?? null,
            orderType: (reqd.orderType as string) ?? null,
            price: (reqd.price as number) ?? null,
            group: resolution.primaryGroupName ?? null,
            rule: resolution.rule ?? null,
            requestedQuantity: t.requestedQuantity,
            acknowledgedQuantity: t.acknowledgedQuantity,
            filledQuantity: t.filledQuantity,
            rejectedQuantity: t.rejectedQuantity,
            brokerOrderId: t.brokerOrderId,
            orderTag: t.orderTag,
            childOrderStatus: t.mapping?.childOrder.status ?? null,
            averageFillPrice: t.mapping?.childOrder.averageFillPrice != null ? Number(t.mapping.childOrder.averageFillPrice) : null,
            lastErrorCode: t.lastErrorCode,
            lastErrorMessage: t.lastErrorMessage,
            attemptCount: t.attemptCount,
            latencyMs: t.latencyMs,
            masterReceivedAt: t.event.receivedAt,
            createdAt: t.createdAt,
            submittedAt: t.submittedAt,
            acknowledgedAt: t.acknowledgedAt,
            completedAt: t.completedAt,
          };
        }),
        meta: { page: f.page, pageSize: f.pageSize, total },
      });
    }),
  );

  r.get(
    '/copy-tasks/:id',
    ah(async (req, res) => {
      const userId = uid(req);
      const t = await db.copyTask.findFirst({
        where: { id: req.params.id, event: { userId } },
        include: { transitions: { orderBy: { createdAt: 'asc' } }, childAccount: { select: { displayName: true } }, mapping: { include: { childOrder: { include: { statusHistory: { orderBy: { createdAt: 'asc' } } } } } }, event: true },
      });
      if (!t) throw notFound('Task');
      res.json({ data: t });
    }),
  );

  return r;
}
