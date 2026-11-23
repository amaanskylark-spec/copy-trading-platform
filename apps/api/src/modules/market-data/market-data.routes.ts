/**
 * Metadata / quote / status endpoints for lazy, visible-only market data:
 *
 *   GET /market/instruments            paginated instrument METADATA (no prices) — virtualized lists
 *   GET /market/instruments/search     server-side search (exact symbol → prefix → partial), limited
 *   GET /market/quotes?keys=…          cached quotes for ≤100 visible instruments (never hits the broker)
 *   GET /market/subscription-status    the worker's central subscription registry + this API's sockets
 *   GET /market/health                 MarketDataHealthService
 *
 * Subscriptions are NOT created by these endpoints — only by the single Socket.IO connection's
 * declared visible set (market:subscribe), so a REST call can never start a stream.
 */
import { Router } from 'express';
import { z } from 'zod';
import type { ApiDeps } from '../../deps.js';
import { ah, parse } from '../../middleware/errors.js';
import type { MarketRuntime } from './runtime.js';
import type { MarketDataHealthService } from './health.service.js';
import type { LiveSlot, QuoteItemDto } from './market-data.types.js';

const KEY_RE = /^(NSE|BSE|NFO|BFO|MCX|CDS):\d{1,12}$/;
export const MAX_QUOTE_KEYS = 100;

const instrumentsQuery = z.object({
  q: z.string().trim().max(60).optional(),
  index: z.string().max(30).optional(),
  sector: z.string().max(80).optional(),
  sort: z.enum(['symbol', 'name']).default('symbol'),
  dir: z.enum(['asc', 'desc']).default('asc'),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(100),
});

const searchQuery = z.object({
  q: z.string().trim().min(1).max(40),
  limit: z.coerce.number().int().min(1).max(25).default(10),
  include: z.enum(['stocks', 'all']).default('stocks'),
});

const quotesQuery = z.object({
  keys: z
    .string()
    .max(2000)
    .transform((s) => [...new Set(s.split(',').map((k) => k.trim()).filter(Boolean))])
    .refine((a) => a.length >= 1 && a.length <= MAX_QUOTE_KEYS, `Between 1 and ${MAX_QUOTE_KEYS} keys`)
    .refine((a) => a.every((k) => KEY_RE.test(k)), 'Keys look like NSE:2885'),
});

export function marketDataRoutes(_deps: ApiDeps, rt: MarketRuntime, health: MarketDataHealthService) {
  const r = Router();
  const { svc, search } = rt;

  r.get(
    '/market/instruments',
    ah(async (req, res) => {
      const f = parse(instrumentsQuery, req.query);
      const out = await search.list({ ...f, q: f.q || undefined });
      res.json({ data: out.rows, meta: { page: f.page, pageSize: f.pageSize, total: out.total, hasMore: f.page * f.pageSize < out.total, sectors: out.sectors, quotes: 'not included — request /market/quotes for visible rows' } });
    }),
  );

  r.get(
    '/market/instruments/search',
    ah(async (req, res) => {
      const f = parse(searchQuery, req.query);
      res.json({ data: await search.search(f.q, f.limit, { includeIndices: f.include === 'all' }), meta: { limit: f.limit } });
    }),
  );

  r.get(
    '/market/quotes',
    ah(async (req, res) => {
      const { keys } = parse(quotesQuery, req.query);
      const status = svc.status();
      const [snaps, inst, worker] = await Promise.all([svc.quotes.getMany(keys), svc.instruments(), health.workerInfo()]);
      const info = worker.info as { streamingKeys?: string[]; subscriptions?: { deferredKeys?: string[] } };
      // A slot only counts as live when the worker is up AND its feed is actually delivering (stream or REST poll).
      const feeding = worker.alive && ['STREAMING', 'POLLING'].includes(worker.row?.state ?? '');
      const streaming = new Set(feeding ? (info.streamingKeys ?? []) : []);
      const deferred = new Set(worker.alive ? (info.subscriptions?.deferredKeys ?? []) : []);
      const data: QuoteItemDto[] = keys.map((k) => {
        const s = snaps.get(k);
        const liveSlot: LiveSlot = deferred.has(k) ? 'DEFERRED' : streaming.has(k) ? 'STREAMING' : 'NONE';
        let quote = s ? svc.present(s, inst.byKey.get(k), status) : null;
        // A deferred instrument has no live slot: whatever we hold is cached, never "live".
        if (quote && liveSlot === 'DEFERRED' && quote.freshness === 'LIVE') quote = { ...quote, freshness: 'STALE' };
        return { key: k, quote, liveSlot };
      });
      res.json({ data, meta: { market: status, fetchedAt: new Date().toISOString(), source: 'cache' } });
    }),
  );

  r.get('/market/subscription-status', ah(async (_req, res) => res.json({ data: await health.subscriptionStatus() })));
  r.get('/market/health', ah(async (_req, res) => res.json({ data: await health.health() })));
  return r;
}
