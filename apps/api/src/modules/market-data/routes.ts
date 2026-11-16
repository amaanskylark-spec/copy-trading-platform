/**
 * /market/* — read-only market-data endpoints. Every payload carries the market status, the feed
 * state and per-item freshness/timestamps so the UI can label LIVE / DELAYED / CACHED / STALE data.
 */
import { Router } from 'express';
import { z } from 'zod';
import { CHART_RANGES, indexByKey, INDICES, NEWS_CATEGORIES, SECTORS, type MarketQuote } from '@ct/shared';
import { indexConstituents } from '@ct/market-data';
import type { Prisma } from '@ct/database';
import type { ApiDeps } from '../../deps.js';
import { ah, HttpError, parse } from '../../middleware/errors.js';
import { uid } from '../../middleware/auth.js';
import type { MarketService } from './service.js';

const SORTABLE = ['symbol', 'name', 'ltp', 'change', 'changePct', 'open', 'high', 'low', 'prevClose', 'volume', 'vwap', 'tradedValue', 'receivedAt'] as const;

const stocksQuery = z.object({
  q: z.string().max(60).optional(),
  index: z.string().max(30).optional(),
  sector: z.string().max(80).optional(),
  sort: z.enum(SORTABLE).default('symbol'),
  dir: z.enum(['asc', 'desc']).default('asc'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

const historyQuery = z.object({
  range: z.enum(CHART_RANGES as [string, ...string[]]).default('1D'),
  interval: z.enum(['ONE_MINUTE', 'THREE_MINUTE', 'FIVE_MINUTE', 'TEN_MINUTE', 'FIFTEEN_MINUTE', 'THIRTY_MINUTE', 'ONE_HOUR', 'ONE_DAY']).optional(),
});

const moversQuery = z.object({
  index: z.string().max(30).default('NIFTY500'),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const newsQuery = z.object({
  category: z.enum(NEWS_CATEGORIES).optional(),
  symbol: z.string().max(30).optional(),
  q: z.string().max(80).optional(),
  source: z.string().max(80).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(30),
});

function sortQuotes<T extends { inst: { symbol: string; name: string }; quote: MarketQuote | null }>(rows: T[], sort: (typeof SORTABLE)[number], dir: 'asc' | 'desc') {
  const mul = dir === 'asc' ? 1 : -1;
  const val = (r: T): string | number | null => {
    if (sort === 'symbol') return r.inst.symbol;
    if (sort === 'name') return r.inst.name;
    if (!r.quote) return null;
    if (sort === 'receivedAt') return Date.parse(r.quote.receivedAt);
    return r.quote[sort] as number | null;
  };
  return rows.sort((a, b) => {
    const x = val(a);
    const y = val(b);
    if (x == null && y == null) return a.inst.symbol.localeCompare(b.inst.symbol);
    if (x == null) return 1; // missing data always last
    if (y == null) return -1;
    return (typeof x === 'string' ? x.localeCompare(String(y)) : x - (y as number)) * mul;
  });
}

const breadth = (qs: Array<MarketQuote | null>) => {
  let advances = 0;
  let declines = 0;
  let unchanged = 0;
  for (const q of qs) {
    if (!q || q.change == null) continue;
    if (q.change > 0) advances++;
    else if (q.change < 0) declines++;
    else unchanged++;
  }
  return { advances, declines, unchanged };
};

export function marketRoutes(deps: ApiDeps, svc: MarketService) {
  const r = Router();

  const meta = async () => ({ market: svc.status(), feed: await svc.feed() });

  r.get(
    '/market/status',
    ah(async (_req, res) => {
      res.json({ data: { ...(await meta()), reference: svc.reference() } });
    }),
  );

  // ── Indices ──
  r.get(
    '/market/indices',
    ah(async (req, res) => {
      const status = svc.status();
      const scope = String(req.query.scope ?? 'all');
      const defs = scope === 'overview' ? INDICES.filter((i) => i.overview) : INDICES;
      const data = await Promise.all(defs.map(async (d) => ({ ...d, hasConstituents: !!d.constituentsKey && indexConstituents(d.constituentsKey).length > 0, quote: await svc.quoteFor(d.exchange, d.token, status) })));
      res.json({ data, meta: await meta() });
    }),
  );

  r.get(
    '/market/indices/:symbol',
    ah(async (req, res) => {
      const d = indexByKey(req.params.symbol!);
      if (!d) throw new HttpError(404, 'NOT_FOUND', 'Unknown index');
      const status = svc.status();
      const quote = await svc.quoteFor(d.exchange, d.token, status);
      let constituents: Array<{ symbol: string; name: string; sector: string | null; exchange: string; token: string; quote: MarketQuote | null }> = [];
      if (d.constituentsKey) {
        const { rows } = await svc.stockRows({ index: d.constituentsKey });
        constituents = rows.map((x) => ({ symbol: x.inst.symbol, name: x.inst.name, sector: x.inst.sector, exchange: x.inst.exchange, token: x.inst.token, quote: x.quote }));
      }
      res.json({ data: { ...d, quote, constituents, breadth: breadth(constituents.map((c) => c.quote)), reference: d.constituentsKey ? svc.reference() : null }, meta: await meta() });
    }),
  );

  r.get(
    '/market/indices/:symbol/history',
    ah(async (req, res) => {
      const d = indexByKey(req.params.symbol!);
      if (!d) throw new HttpError(404, 'NOT_FOUND', 'Unknown index');
      const q = parse(historyQuery, req.query);
      res.json({ data: await svc.history(d.exchange, d.token, q.range as never, q.interval) });
    }),
  );

  // ── Stocks ──
  r.get(
    '/market/stocks',
    ah(async (req, res) => {
      const q = parse(stocksQuery, req.query);
      const { rows } = await svc.stockRows({ index: q.index ?? 'NIFTY500', sector: q.sector, q: q.q });
      sortQuotes(rows, q.sort, q.dir);
      const total = rows.length;
      const page = rows.slice((q.page - 1) * q.pageSize, q.page * q.pageSize);
      const inst = await svc.instruments();
      const sectors = [...new Set(inst.rows.filter((i) => i.kind === 'STOCK' && i.sector).map((i) => i.sector!))].sort();
      res.json({
        data: page.map((x) => ({ symbol: x.inst.symbol, name: x.inst.name, exchange: x.inst.exchange, token: x.inst.token, sector: x.inst.sector, indices: x.inst.indices, quote: x.quote })),
        meta: { page: q.page, pageSize: q.pageSize, total, sectors, ...(await meta()) },
      });
    }),
  );

  r.get(
    '/market/stocks/search',
    ah(async (req, res) => {
      const q = String(req.query.q ?? '').trim().toUpperCase();
      if (q.length < 1) return res.json({ data: [] });
      const inst = await svc.instruments();
      const scored: Array<{ score: number; i: (typeof inst.rows)[number] }> = [];
      for (const i of inst.rows) {
        const sym = i.symbol.toUpperCase();
        const name = i.name.toUpperCase();
        let score = -1;
        if (sym === q) score = 100;
        else if (sym.startsWith(q)) score = 80 - sym.length / 100;
        else if (name.startsWith(q)) score = 60;
        else if (name.includes(q)) score = 40;
        else if (sym.includes(q)) score = 30;
        if (score < 0) continue;
        if (i.indices.length) score += 5; // prefer index constituents
        if (i.kind === 'INDEX') score += 3;
        scored.push({ score, i });
      }
      scored.sort((a, b) => b.score - a.score);
      res.json({ data: scored.slice(0, 20).map(({ i }) => ({ symbol: i.symbol, name: i.name, exchange: i.exchange, token: i.token, kind: i.kind, sector: i.sector, indexKey: i.indexKey })) });
    }),
  );

  r.get(
    '/market/stocks/:symbol',
    ah(async (req, res) => {
      const i = await svc.resolveSymbol(req.params.symbol!);
      const quote = await svc.quoteFor(i.exchange, i.token);
      res.json({
        data: {
          symbol: i.symbol,
          name: i.name,
          exchange: i.exchange,
          token: i.token,
          kind: i.kind,
          tradingSymbol: i.tradingSymbol,
          isin: i.isin,
          sector: i.sector,
          indices: i.indices,
          quote,
          marketCap: null,
          fundamentals: null,
          unavailable: { marketCap: 'Not provided by Angel One SmartAPI', fundamentals: 'Not provided by Angel One SmartAPI' },
          reference: i.sector ? svc.reference() : null,
        },
        meta: await meta(),
      });
    }),
  );

  r.get(
    '/market/stocks/:symbol/quote',
    ah(async (req, res) => {
      const i = await svc.resolveSymbol(req.params.symbol!);
      res.json({ data: await svc.quoteFor(i.exchange, i.token), meta: { market: svc.status() } });
    }),
  );

  r.get(
    '/market/stocks/:symbol/history',
    ah(async (req, res) => {
      const i = await svc.resolveSymbol(req.params.symbol!);
      const q = parse(historyQuery, req.query);
      res.json({ data: await svc.history(i.exchange, i.token, q.range as never, q.interval) });
    }),
  );

  // ── Movers ──
  const movers = (kind: 'gainers' | 'losers') =>
    ah(async (req, res) => {
      const q = parse(moversQuery, req.query);
      const { quotes, sessionDate, universe } = await svc.sessionQuotes(q.index.toUpperCase());
      const sorted = quotes.filter((x) => (kind === 'gainers' ? x.changePct! > 0 : x.changePct! < 0)).sort((a, b) => (kind === 'gainers' ? b.changePct! - a.changePct! : a.changePct! - b.changePct!));
      res.json({ data: sorted.slice(0, q.limit), meta: { index: q.index.toUpperCase(), sessionDate, universe, priced: quotes.length, ...(await meta()) } });
    });
  r.get('/market/gainers', movers('gainers'));
  r.get('/market/losers', movers('losers'));

  r.get(
    '/market/most-active',
    ah(async (req, res) => {
      const q = parse(moversQuery.extend({ by: z.enum(['volume', 'value']).default('volume') }), req.query);
      const { quotes, sessionDate, universe } = await svc.sessionQuotes(q.index.toUpperCase());
      const field = q.by === 'volume' ? 'volume' : 'tradedValue';
      const sorted = quotes.filter((x) => x[field] != null && x[field]! > 0).sort((a, b) => b[field]! - a[field]!);
      res.json({ data: sorted.slice(0, q.limit), meta: { index: q.index.toUpperCase(), by: q.by, sessionDate, universe, priced: quotes.length, ...(await meta()) } });
    }),
  );

  // ── Heatmap & sectors ──
  r.get(
    '/market/heatmap',
    ah(async (req, res) => {
      const index = String(req.query.index ?? 'NIFTY50').toUpperCase();
      const sector = SECTORS.find((s) => s.key === index.replace(/^SECTOR:/, ''));
      const listKey = sector ? indexByKey(sector.indexKey)?.constituentsKey : indexByKey(index)?.constituentsKey;
      if (!listKey) throw new HttpError(400, 'BAD_REQUEST', 'Heatmap not available for this index');
      const { rows } = await svc.stockRows({ index: listKey });
      const tiles = rows.map((x) => ({ symbol: x.inst.symbol, name: x.inst.name, sector: x.inst.sector, exchange: x.inst.exchange, token: x.inst.token, quote: x.quote }));
      const asOf = tiles.reduce((m, t) => (t.quote && t.quote.receivedAt > m ? t.quote.receivedAt : m), '');
      res.json({ data: { index: listKey, title: sector ? `${sector.name} sector` : indexByKey(index)?.name, tiles, breadth: breadth(tiles.map((t) => t.quote)), asOf: asOf || null, sizing: 'equal', sizingNote: 'Tiles are equal-sized: market capitalisation is not available from the configured provider.' }, meta: await meta() });
    }),
  );

  r.get(
    '/market/sectors',
    ah(async (_req, res) => {
      const status = svc.status();
      const out = await Promise.all(
        SECTORS.map(async (s) => {
          const idx = indexByKey(s.indexKey)!;
          const quote = await svc.quoteFor(idx.exchange, idx.token, status);
          const { rows } = await svc.stockRows({ index: idx.constituentsKey });
          const constituents = rows.map((x) => ({ symbol: x.inst.symbol, name: x.inst.name, exchange: x.inst.exchange, token: x.inst.token, quote: x.quote })).sort((a, b) => (b.quote?.changePct ?? -1e9) - (a.quote?.changePct ?? -1e9));
          return { ...s, index: { key: idx.key, name: idx.name }, quote, breadth: breadth(constituents.map((c) => c.quote)), constituents };
        }),
      );
      const ranked = out.sort((a, b) => (b.quote?.changePct ?? -1e9) - (a.quote?.changePct ?? -1e9)).map((s, i) => ({ ...s, rank: s.quote?.changePct != null ? i + 1 : null }));
      res.json({ data: ranked, meta: { ...(await meta()), reference: svc.reference() } });
    }),
  );

  // ── News ──
  r.get(
    '/market/news',
    ah(async (req, res) => {
      const q = parse(newsQuery, req.query);
      const where: Prisma.MarketNewsWhereInput = {};
      if (q.category) where.categories = { has: q.category };
      if (q.symbol) where.symbols = { has: q.symbol.toUpperCase() };
      if (q.q) where.title = { contains: q.q, mode: 'insensitive' };
      if (q.source) where.feedKey = q.source;
      const [rows, total, sources, status] = await Promise.all([
        deps.db.marketNews.findMany({ where, orderBy: { publishedAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
        deps.db.marketNews.count({ where }),
        deps.db.marketNews.groupBy({ by: ['feedKey', 'source'], _count: true }),
        svc.feed(),
      ]);
      res.json({
        data: rows.map((n) => ({ id: n.id, title: n.title, url: n.url, source: n.source, feedKey: n.feedKey, publishedAt: n.publishedAt, fetchedAt: n.fetchedAt, categories: n.categories, symbols: n.symbols })),
        meta: {
          page: q.page,
          pageSize: q.pageSize,
          total,
          sources: sources.map((s) => ({ key: s.feedKey, source: s.source, count: s._count })),
          lastNewsAt: status.lastNewsAt,
          enabled: deps.ecfg.MARKET_NEWS_ENABLED,
          notice: 'Headlines link to the original publisher. Content belongs to the respective publishers and exchanges.',
        },
      });
    }),
  );

  // ── Data-source settings ──
  r.get(
    '/market/settings',
    ah(async (req, res) => {
      const userId = uid(req);
      const [conf, accounts, feed] = await Promise.all([
        deps.db.marketDataConfig.findUnique({ where: { id: 1 } }),
        deps.db.brokerAccount.findMany({ where: { userId, broker: 'ANGEL_ONE', deletedAt: null }, select: { id: true, displayName: true, clientCode: true, connectionStatus: true, accountRole: true } }),
        svc.feed(),
      ]);
      res.json({
        data: {
          sourceAccountId: conf?.sourceAccountId ?? null,
          ownedByYou: !conf?.updatedByUserId || conf.updatedByUserId === userId,
          candidates: accounts.map((a) => ({ id: a.id, label: a.displayName ?? a.clientCode, connectionStatus: a.connectionStatus, role: a.accountRole })),
          feed,
          enabled: deps.ecfg.MARKET_DATA_ENABLED,
          newsEnabled: deps.ecfg.MARKET_NEWS_ENABLED,
        },
      });
    }),
  );

  r.put(
    '/market/settings',
    ah(async (req, res) => {
      const userId = uid(req);
      const body = parse(z.object({ sourceAccountId: z.string().uuid().nullable() }), req.body);
      const conf = await deps.db.marketDataConfig.findUnique({ where: { id: 1 } });
      if (conf?.updatedByUserId && conf.updatedByUserId !== userId && req.user?.role !== 'ADMIN') throw new HttpError(403, 'FORBIDDEN', 'The market-data source was configured by another user');
      if (body.sourceAccountId) {
        const acc = await deps.db.brokerAccount.findFirst({ where: { id: body.sourceAccountId, userId, deletedAt: null } });
        if (!acc) throw new HttpError(404, 'NOT_FOUND', 'Account not found');
        if (acc.broker !== 'ANGEL_ONE') throw new HttpError(422, 'UNSUPPORTED_BROKER', 'Market data currently uses Angel One SmartAPI — choose an Angel One account');
      }
      await deps.db.marketDataConfig.upsert({ where: { id: 1 }, create: { id: 1, sourceAccountId: body.sourceAccountId, updatedByUserId: userId }, update: { sourceAccountId: body.sourceAccountId, updatedByUserId: userId } });
      svc.invalidateSource();
      res.json({ data: { sourceAccountId: body.sourceAccountId } });
    }),
  );

  return r;
}
