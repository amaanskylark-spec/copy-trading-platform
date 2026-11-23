/**
 * InstrumentSearchService — instrument METADATA only (never quotes).
 *
 *  - list():   paginated, filterable instrument list for the virtualized Stocks page. Served from the
 *              in-memory instrument cache (metadata policy TTL), so scrolling costs no market-data
 *              request and no per-row query.
 *  - search(): server-side search for the symbol box. Exact symbol first, then symbol prefix,
 *              company-name prefix, then partial matches — uses the pg_trgm GIN indexes on
 *              market_instruments(symbol, name). Bounded result limit; short-lived result cache.
 */
import { Prisma, type PrismaClient } from '@ct/database';
import { QUOTE_FRESHNESS_POLICY } from '@ct/shared';
import type { MarketService } from './service.js';
import type { InstrumentDto } from './market-data.types.js';

export function rankMatch(symbol: string, name: string, q: string): number {
  const s = symbol.toUpperCase();
  const n = name.toUpperCase();
  if (s === q) return 0;
  if (s.startsWith(q)) return 1;
  if (n.startsWith(q)) return 2;
  if (s.includes(q)) return 3;
  if (n.split(/[\s.&-]+/).some((w) => w.startsWith(q))) return 4;
  if (n.includes(q)) return 5;
  return -1;
}

export class InstrumentSearchService {
  private cache = new Map<string, { at: number; rows: InstrumentDto[] }>();
  readonly stats = { searches: 0, cacheHits: 0, dbQueries: 0 };

  constructor(
    private readonly db: PrismaClient,
    private readonly svc: MarketService,
  ) {}

  async list(f: { index?: string; sector?: string; q?: string; sort?: 'symbol' | 'name'; dir?: 'asc' | 'desc'; page: number; pageSize: number }) {
    const inst = await this.svc.instruments();
    const index = f.index?.toUpperCase();
    const q = f.q?.trim().toUpperCase();
    const sectors = new Set<string>();
    let rows: Array<{ dto: InstrumentDto; rank: number }> = [];
    for (const i of inst.rows) {
      if (i.kind !== 'STOCK') continue;
      if (index && index !== 'ALL' && !i.indices.includes(index)) continue;
      if (!index && !i.indices.length) continue;
      if (i.sector) sectors.add(i.sector);
      if (f.sector && (i.sector ?? '').toLowerCase() !== f.sector.toLowerCase()) continue;
      const rank = q ? rankMatch(i.symbol, i.name, q) : 0;
      if (rank < 0) continue;
      rows.push({ dto: { key: `${i.exchange}:${i.token}`, exchange: i.exchange, token: i.token, symbol: i.symbol, name: i.name, sector: i.sector, indices: i.indices, kind: i.kind }, rank });
    }
    const mul = f.dir === 'desc' ? -1 : 1;
    const field = f.sort === 'name' ? 'name' : 'symbol';
    rows = rows.sort((a, b) => (q ? a.rank - b.rank : 0) || a.dto[field].localeCompare(b.dto[field]) * mul);
    const total = rows.length;
    const start = (f.page - 1) * f.pageSize;
    return { rows: rows.slice(start, start + f.pageSize).map((r) => r.dto), total, sectors: [...sectors].sort() };
  }

  async search(qRaw: string, limit: number, opts: { includeIndices?: boolean } = {}): Promise<InstrumentDto[]> {
    const q = qRaw.trim().toUpperCase().replace(/[%_\\]/g, '');
    if (!q) return [];
    this.stats.searches++;
    const ck = `${q}|${limit}|${opts.includeIndices ? 1 : 0}`;
    const hit = this.cache.get(ck);
    if (hit && Date.now() - hit.at < QUOTE_FRESHNESS_POLICY.metadata.searchTtlMs) {
      this.stats.cacheHits++;
      return hit.rows;
    }
    this.stats.dbQueries++;
    const like = `%${q}%`;
    const kinds = opts.includeIndices ? Prisma.sql`kind IN ('STOCK', 'INDEX')` : Prisma.sql`kind = 'STOCK'`;
    // ILIKE '%q%' is served by the gin_trgm_ops indexes (for q of 3+ characters).
    const rows = await this.db.$queryRaw<Array<{ exchange: string; token: string; symbol: string; name: string; sector: string | null; indices: string[]; kind: 'STOCK' | 'INDEX' }>>`
      SELECT exchange, token, symbol, name, sector, indices, kind::text AS kind
      FROM market_instruments
      WHERE ${kinds} AND (symbol ILIKE ${like} OR name ILIKE ${like})
      ORDER BY CASE WHEN upper(symbol) = ${q} THEN 0 WHEN upper(symbol) LIKE ${q + '%'} THEN 1 WHEN upper(name) LIKE ${q + '%'} THEN 2 WHEN symbol ILIKE ${like} THEN 3 ELSE 5 END,
               (exchange = 'NSE') DESC, cardinality(indices) DESC, symbol
      LIMIT ${limit * 3}`;
    const out = rows
      .map((r) => ({ dto: { key: `${r.exchange}:${r.token}`, exchange: r.exchange, token: r.token, symbol: r.symbol, name: r.name, sector: r.sector, indices: r.indices, kind: r.kind }, rank: rankMatch(r.symbol, r.name, q) }))
      .filter((r) => r.rank >= 0)
      .sort((a, b) => a.rank - b.rank)
      .slice(0, limit)
      .map((r) => r.dto);
    this.cache.set(ck, { at: Date.now(), rows: out });
    if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value!);
    return out;
  }
}
