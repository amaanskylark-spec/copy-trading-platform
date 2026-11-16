/**
 * /market-alerts — informational price/volume alerts evaluated by the market-data worker.
 * Alerts only notify (in-app + history); they never place, modify or cancel orders.
 */
import { Router } from 'express';
import { z } from 'zod';
import { alertDedupeKey } from '@ct/market-data';
import { MARKET_ALERT_TYPES } from '@ct/shared';
import type { Prisma } from '@ct/database';
import type { ApiDeps } from '../../deps.js';
import { ah, HttpError, notFound, parse } from '../../middleware/errors.js';
import { uid } from '../../middleware/auth.js';
import type { MarketService } from './service.js';

export const MAX_MARKET_ALERTS = 200;

const createSchema = z
  .object({
    symbol: z.string().trim().min(1).max(40),
    type: z.enum(MARKET_ALERT_TYPES),
    threshold: z.number().finite(),
    direction: z.enum(['UP', 'DOWN', 'EITHER']).default('EITHER'),
    repeat: z.enum(['ONCE', 'DAILY']).default('ONCE'),
    note: z.string().trim().max(200).optional(),
    expiresAt: z.coerce.date().optional().nullable(),
  })
  .superRefine((v, ctx) => {
    if (['PRICE_ABOVE', 'PRICE_BELOW', 'INDEX_LEVEL_CROSS', 'VOLUME_ABOVE', 'PERCENT_CHANGE'].includes(v.type) && !(v.threshold > 0)) ctx.addIssue({ code: 'custom', path: ['threshold'], message: 'Threshold must be greater than 0' });
    if ((v.type === 'DAY_HIGH_BREAKOUT' || v.type === 'DAY_LOW_BREAKDOWN') && (v.threshold < 0 || v.threshold > 20)) ctx.addIssue({ code: 'custom', path: ['threshold'], message: 'Breakout buffer must be between 0 and 20 %' });
    if (v.type === 'PERCENT_CHANGE' && v.threshold > 50) ctx.addIssue({ code: 'custom', path: ['threshold'], message: 'Percent threshold must be ≤ 50' });
    if (v.expiresAt && v.expiresAt.getTime() <= Date.now()) ctx.addIssue({ code: 'custom', path: ['expiresAt'], message: 'Expiry must be in the future' });
  });

const updateSchema = z.object({
  enabled: z.boolean().optional(),
  threshold: z.number().finite().positive().optional(),
  direction: z.enum(['UP', 'DOWN', 'EITHER']).optional(),
  repeat: z.enum(['ONCE', 'DAILY']).optional(),
  note: z.string().trim().max(200).nullable().optional(),
  expiresAt: z.coerce.date().nullable().optional(),
  /** Re-arm a TRIGGERED / EXPIRED alert. */
  rearm: z.boolean().optional(),
});

type AlertRow = Prisma.MarketAlertGetPayload<object>;

export function marketAlertRoutes(deps: ApiDeps, svc: MarketService) {
  const r = Router();
  const { db } = deps;

  const present = async (a: AlertRow) => ({
    id: a.id,
    symbol: a.symbol,
    exchange: a.exchange,
    token: a.token,
    kind: a.kind,
    type: a.type,
    threshold: a.threshold,
    direction: a.direction,
    repeat: a.repeat,
    enabled: a.enabled,
    status: a.status,
    note: a.note,
    expiresAt: a.expiresAt,
    referenceLevel: a.referenceLevel,
    referenceSession: a.referenceSession,
    lastTriggeredAt: a.lastTriggeredAt,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
    quote: await svc.quoteFor(a.exchange, a.token),
  });

  const owned = async (userId: string, id: string) => {
    if (!z.string().uuid().safeParse(id).success) throw notFound('Alert');
    const a = await db.marketAlert.findFirst({ where: { id, userId } });
    if (!a) throw notFound('Alert');
    return a;
  };

  r.get(
    '/market-alerts',
    ah(async (req, res) => {
      const userId = uid(req);
      const alerts = await db.marketAlert.findMany({ where: { userId }, orderBy: [{ status: 'asc' }, { createdAt: 'desc' }] });
      res.json({ data: await Promise.all(alerts.map(present)), meta: { market: svc.status(), feed: await svc.feed() } });
    }),
  );

  r.get(
    '/market-alerts/history',
    ah(async (req, res) => {
      const userId = uid(req);
      const q = parse(z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(30), unread: z.enum(['true', 'false']).optional() }), req.query);
      const where: Prisma.MarketAlertHistoryWhereInput = { userId, ...(q.unread === 'true' ? { readAt: null } : {}) };
      const [rows, total, unread] = await Promise.all([
        db.marketAlertHistory.findMany({ where, orderBy: { triggeredAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
        db.marketAlertHistory.count({ where }),
        db.marketAlertHistory.count({ where: { userId, readAt: null } }),
      ]);
      res.json({ data: rows, meta: { page: q.page, pageSize: q.pageSize, total, unread } });
    }),
  );

  r.post(
    '/market-alerts/history/read',
    ah(async (req, res) => {
      const userId = uid(req);
      const r2 = await db.marketAlertHistory.updateMany({ where: { userId, readAt: null }, data: { readAt: new Date() } });
      res.json({ data: { marked: r2.count } });
    }),
  );

  r.post(
    '/market-alerts',
    ah(async (req, res) => {
      const userId = uid(req);
      const body = parse(createSchema, req.body);
      const inst = await svc.resolveSymbol(body.symbol);
      if (body.type === 'INDEX_LEVEL_CROSS' && inst.kind !== 'INDEX') throw new HttpError(422, 'VALIDATION_ERROR', 'Index level crossing alerts need an index (e.g. NIFTY50)');
      if (body.type === 'VOLUME_ABOVE' && inst.kind === 'INDEX') throw new HttpError(422, 'VALIDATION_ERROR', 'Indices have no traded volume — choose a stock');
      if ((await db.marketAlert.count({ where: { userId } })) >= MAX_MARKET_ALERTS) throw new HttpError(422, 'LIMIT_REACHED', `You can have up to ${MAX_MARKET_ALERTS} market alerts`);
      const dedupeKey = alertDedupeKey({ userId, exchange: inst.exchange, token: inst.token, type: body.type, threshold: body.threshold, direction: body.direction });
      if (await db.marketAlert.findUnique({ where: { dedupeKey } })) throw new HttpError(409, 'DUPLICATE_ALERT', 'An identical alert already exists');
      const a = await db.marketAlert.create({
        data: { userId, exchange: inst.exchange, token: inst.token, symbol: inst.symbol, kind: inst.kind, type: body.type, threshold: body.threshold, direction: body.direction, repeat: body.repeat, note: body.note, expiresAt: body.expiresAt ?? null, dedupeKey },
      });
      res.status(201).json({ data: await present(a) });
    }),
  );

  r.patch(
    '/market-alerts/:id',
    ah(async (req, res) => {
      const userId = uid(req);
      const a = await owned(userId, req.params.id!);
      const body = parse(updateSchema, req.body);
      if (body.expiresAt && body.expiresAt.getTime() <= Date.now()) throw new HttpError(400, 'VALIDATION_ERROR', 'Expiry must be in the future');
      const threshold = body.threshold ?? a.threshold;
      const direction = body.direction ?? a.direction;
      const dedupeKey = alertDedupeKey({ userId, exchange: a.exchange, token: a.token, type: a.type, threshold, direction });
      if (dedupeKey !== a.dedupeKey && (await db.marketAlert.findUnique({ where: { dedupeKey } }))) throw new HttpError(409, 'DUPLICATE_ALERT', 'An identical alert already exists');
      const changedRule = body.threshold != null || body.direction != null;
      const rearm = body.rearm || (changedRule && a.status !== 'ACTIVE') || (body.expiresAt !== undefined && a.status === 'EXPIRED');
      const updated = await db.marketAlert.update({
        where: { id: a.id },
        data: {
          enabled: body.enabled,
          threshold,
          direction,
          repeat: body.repeat,
          note: body.note,
          expiresAt: body.expiresAt,
          dedupeKey,
          ...(rearm ? { status: 'ACTIVE', armCount: { increment: 1 }, referenceLevel: null, referenceSession: null } : {}),
          ...(changedRule ? { referenceLevel: null, referenceSession: null } : {}),
        },
      });
      res.json({ data: await present(updated) });
    }),
  );

  r.delete(
    '/market-alerts/:id',
    ah(async (req, res) => {
      const a = await owned(uid(req), req.params.id!);
      await db.marketAlert.delete({ where: { id: a.id } });
      res.json({ data: { id: a.id, deleted: true } });
    }),
  );

  return r;
}
