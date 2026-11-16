/** /watchlists — per-user watchlists (persisted; every query is scoped to the authenticated user). */
import { Router } from 'express';
import { z } from 'zod';
import type { ApiDeps } from '../../deps.js';
import { ah, HttpError, notFound, parse } from '../../middleware/errors.js';
import { uid } from '../../middleware/auth.js';
import type { MarketService } from './service.js';

export const MAX_WATCHLISTS = 20;
export const MAX_WATCHLIST_STOCKS = 100;

const nameSchema = z.string().trim().min(1, 'Name is required').max(60);

export function watchlistRoutes(deps: ApiDeps, svc: MarketService) {
  const r = Router();
  const { db } = deps;

  const owned = async (userId: string, id: string) => {
    if (!z.string().uuid().safeParse(id).success) throw notFound('Watchlist');
    const w = await db.watchlist.findFirst({ where: { id, userId } });
    if (!w) throw notFound('Watchlist');
    return w;
  };

  const present = async (userId: string, onlyId?: string) => {
    const lists = await db.watchlist.findMany({ where: { userId, ...(onlyId ? { id: onlyId } : {}) }, include: { stocks: { orderBy: [{ position: 'asc' }, { addedAt: 'asc' }] } }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] });
    const status = svc.status();
    return Promise.all(
      lists.map(async (w) => ({
        id: w.id,
        name: w.name,
        position: w.position,
        createdAt: w.createdAt,
        updatedAt: w.updatedAt,
        stocks: await Promise.all(w.stocks.map(async (s) => ({ id: s.id, symbol: s.symbol, name: s.name, exchange: s.exchange, token: s.token, addedAt: s.addedAt, quote: await svc.quoteFor(s.exchange, s.token, status) }))),
      })),
    );
  };

  r.get(
    '/watchlists',
    ah(async (req, res) => {
      res.json({ data: await present(uid(req)), meta: { market: svc.status() } });
    }),
  );

  r.post(
    '/watchlists',
    ah(async (req, res) => {
      const userId = uid(req);
      const body = parse(z.object({ name: nameSchema }), req.body);
      const count = await db.watchlist.count({ where: { userId } });
      if (count >= MAX_WATCHLISTS) throw new HttpError(422, 'LIMIT_REACHED', `You can have up to ${MAX_WATCHLISTS} watchlists`);
      const dupe = await db.watchlist.findFirst({ where: { userId, name: { equals: body.name, mode: 'insensitive' } } });
      if (dupe) throw new HttpError(409, 'CONFLICT', 'A watchlist with this name already exists');
      const w = await db.watchlist.create({ data: { userId, name: body.name, position: count } });
      res.status(201).json({ data: (await present(userId, w.id))[0] });
    }),
  );

  r.patch(
    '/watchlists/:id',
    ah(async (req, res) => {
      const userId = uid(req);
      const w = await owned(userId, req.params.id!);
      const body = parse(z.object({ name: nameSchema.optional(), position: z.number().int().min(0).max(1000).optional(), stockOrder: z.array(z.string().uuid()).max(MAX_WATCHLIST_STOCKS).optional() }), req.body);
      if (body.name && body.name.toLowerCase() !== w.name.toLowerCase()) {
        const dupe = await db.watchlist.findFirst({ where: { userId, name: { equals: body.name, mode: 'insensitive' }, NOT: { id: w.id } } });
        if (dupe) throw new HttpError(409, 'CONFLICT', 'A watchlist with this name already exists');
      }
      await db.$transaction(async (tx) => {
        await tx.watchlist.update({ where: { id: w.id }, data: { name: body.name, position: body.position } });
        if (body.stockOrder) for (const [i, sid] of body.stockOrder.entries()) await tx.watchlistStock.updateMany({ where: { id: sid, watchlistId: w.id }, data: { position: i } });
      });
      res.json({ data: (await present(userId, w.id))[0] });
    }),
  );

  r.delete(
    '/watchlists/:id',
    ah(async (req, res) => {
      const w = await owned(uid(req), req.params.id!);
      await db.watchlist.delete({ where: { id: w.id } });
      res.json({ data: { id: w.id, deleted: true } });
    }),
  );

  r.post(
    '/watchlists/:id/stocks',
    ah(async (req, res) => {
      const userId = uid(req);
      const w = await owned(userId, req.params.id!);
      const body = parse(z.object({ symbol: z.string().trim().min(1).max(40) }), req.body);
      const inst = await svc.resolveSymbol(body.symbol);
      const count = await db.watchlistStock.count({ where: { watchlistId: w.id } });
      if (count >= MAX_WATCHLIST_STOCKS) throw new HttpError(422, 'LIMIT_REACHED', `A watchlist can hold up to ${MAX_WATCHLIST_STOCKS} instruments`);
      const exists = await db.watchlistStock.findFirst({ where: { watchlistId: w.id, exchange: inst.exchange, token: inst.token } });
      if (exists) throw new HttpError(409, 'CONFLICT', `${inst.symbol} is already in this watchlist`);
      await db.watchlistStock.create({ data: { watchlistId: w.id, exchange: inst.exchange, token: inst.token, symbol: inst.symbol, name: inst.name, position: count } });
      await db.watchlist.update({ where: { id: w.id }, data: { updatedAt: new Date() } });
      res.status(201).json({ data: (await present(userId, w.id))[0] });
    }),
  );

  r.delete(
    '/watchlists/:id/stocks/:stockId',
    ah(async (req, res) => {
      const userId = uid(req);
      const w = await owned(userId, req.params.id!);
      const del = await db.watchlistStock.deleteMany({ where: { id: z.string().uuid().safeParse(req.params.stockId).success ? req.params.stockId : '00000000-0000-0000-0000-000000000000', watchlistId: w.id } });
      if (!del.count) throw notFound('Watchlist item');
      res.json({ data: (await present(userId, w.id))[0] });
    }),
  );

  return r;
}
