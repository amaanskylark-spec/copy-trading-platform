/**
 * /paper/pnl/* — paper P&L read endpoints (authenticated; every query is scoped to the caller's
 * own accounts and groups). Filters are read-only: they never touch market-data subscriptions.
 */
import { Router } from 'express';
import { z } from 'zod';
import { PNL_RANGES } from '@ct/shared';
import type { ApiDeps } from '../../deps.js';
import { ah, parse } from '../../middleware/errors.js';
import { uid } from '../../middleware/auth.js';
import type { PaperPnlQueryService, PnlQuery } from './service.js';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
export const pnlQuerySchema = z
  .object({
    scope: z.enum(['all', 'account', 'group']).default('all'),
    accountId: z.string().uuid().optional(),
    groupId: z.string().uuid().optional(),
    range: z.enum(PNL_RANGES as [string, ...string[]]).default('today'),
    from: date.optional(),
    to: date.optional(),
  })
  .refine((q) => q.scope !== 'account' || !!q.accountId, { message: 'accountId is required for scope=account', path: ['accountId'] })
  .refine((q) => q.scope !== 'group' || !!q.groupId, { message: 'groupId is required for scope=group', path: ['groupId'] })
  .refine((q) => q.range !== 'custom' || !!q.from, { message: 'from is required for range=custom', path: ['from'] });

export function paperPnlRoutes(_deps: ApiDeps, svc: PaperPnlQueryService) {
  const r = Router();
  const q = (req: { query: unknown }) => parse(pnlQuerySchema, req.query) as PnlQuery;

  r.get('/paper/pnl/summary', ah(async (req, res) => res.json({ data: await svc.summary(uid(req), q(req)) })));
  r.get('/paper/pnl/accounts', ah(async (req, res) => res.json({ data: await svc.accounts(uid(req), q(req)) })));
  r.get('/paper/pnl/groups', ah(async (req, res) => res.json({ data: await svc.groups(uid(req), q(req)) })));
  r.get('/paper/pnl/history', ah(async (req, res) => res.json({ data: await svc.history(uid(req), q(req)) })));
  r.get(
    '/paper/pnl/accounts/:id/positions',
    ah(async (req, res) => {
      const id = parse(z.string().uuid(), req.params.id);
      res.json({ data: await svc.positions(uid(req), id) });
    }),
  );
  return r;
}
