import { Router } from 'express';
import { z } from 'zod';
import { paginationSchema } from '@ct/shared';
import type { Prisma } from '@ct/database';
import type { ApiDeps } from '../../deps.js';
import { ah, notFound, parse } from '../../middleware/errors.js';
import { uid } from '../../middleware/auth.js';

const auditFilter = paginationSchema.extend({
  entityType: z.string().max(40).optional(),
  entityId: z.string().max(64).optional(),
  action: z.string().max(80).optional(),
  actor: z.enum(['user', 'worker', 'system']).optional(),
});

export function auditRoutes(deps: ApiDeps) {
  const r = Router();
  const { db } = deps;

  r.get(
    '/audit-logs',
    ah(async (req, res) => {
      const userId = uid(req);
      const f = parse(auditFilter, req.query);
      const where: Prisma.AuditLogWhereInput = {
        userId,
        ...(f.entityType ? { entityType: f.entityType } : {}),
        ...(f.entityId ? { entityId: f.entityId } : {}),
        ...(f.action ? { action: { contains: f.action } } : {}),
        ...(f.actor ? { actor: f.actor } : {}),
      };
      const [total, rows] = await Promise.all([
        db.auditLog.count({ where }),
        db.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (f.page - 1) * f.pageSize, take: f.pageSize }),
      ]);
      res.json({ data: rows, meta: { page: f.page, pageSize: f.pageSize, total } });
    }),
  );

  r.get(
    '/alerts',
    ah(async (req, res) => {
      const userId = uid(req);
      const open = req.query.open !== 'false';
      const rows = await db.alert.findMany({ where: { userId, ...(open ? { acknowledgedAt: null } : {}) }, orderBy: { createdAt: 'desc' }, take: 100 });
      res.json({ data: rows });
    }),
  );

  r.post(
    '/alerts/:id/ack',
    ah(async (req, res) => {
      const userId = uid(req);
      const a = await db.alert.findFirst({ where: { id: req.params.id, userId } });
      if (!a) throw notFound('Alert');
      const updated = await db.alert.update({ where: { id: a.id }, data: { acknowledgedAt: new Date() } });
      res.json({ data: updated });
    }),
  );

  r.post(
    '/alerts/ack-all',
    ah(async (req, res) => {
      const out = await db.alert.updateMany({ where: { userId: uid(req), acknowledgedAt: null }, data: { acknowledgedAt: new Date() } });
      res.json({ data: { acknowledged: out.count } });
    }),
  );

  return r;
}
