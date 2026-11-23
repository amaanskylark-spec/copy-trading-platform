/**
 * QuoteCacheService (API process) — in-memory latest-quote cache. No Redis.
 *
 * Fed by two sources, both produced by the market-data worker (the only process that talks to
 * the broker):
 *   1. market_data_snapshots (latest value per instrument) — bulk reload at most every
 *      `reloadMs`, and only when somebody asks for quotes;
 *   2. NOTIFY ct_market ticks — applied in place as they arrive, so reads between reloads are
 *      real-time without touching the database.
 * A tick is applied only if it is newer than what the cache holds (receivedAt), so a late
 * snapshot reload can never roll a price back.
 *
 * Reads never trigger a broker request. Freshness (LIVE / CACHED / STALE / DELAYED) is computed at
 * read time from the shared QUOTE_FRESHNESS_POLICY, so every price carries a current label.
 */
import type { MarketDataSnapshot, PrismaClient } from '@ct/database';
import { istParts, type CompactTick } from '@ct/shared';

export class QuoteCacheService {
  private rows = new Map<string, MarketDataSnapshot>();
  private loadedAt = 0;
  private loading: Promise<void> | null = null;
  /** True while the NOTIFY listener is connected; when false we fall back to frequent reloads. */
  listenerConnected = false;
  readonly stats = { reloads: 0, ticksApplied: 0, ticksIgnored: 0, reads: 0 };

  constructor(
    private readonly db: PrismaClient,
    private readonly opts: { reloadMs: number; reloadMsWithoutListener: number } = { reloadMs: 15_000, reloadMsWithoutListener: 1_000 },
  ) {}

  private ttl() {
    return this.listenerConnected ? this.opts.reloadMs : this.opts.reloadMsWithoutListener;
  }

  /** All cached snapshot rows (reloading from the DB when the cache is older than its TTL). */
  async all(): Promise<Map<string, MarketDataSnapshot>> {
    this.stats.reads++;
    if (Date.now() - this.loadedAt < this.ttl()) return this.rows;
    if (!this.loading) {
      this.loading = (async () => {
        const fresh = await this.db.marketDataSnapshot.findMany();
        const next = new Map<string, MarketDataSnapshot>();
        for (const r of fresh) {
          const k = `${r.exchange}:${r.token}`;
          const cur = this.rows.get(k);
          // Keep a newer streamed value the DB has not caught up with yet.
          next.set(k, cur && cur.receivedAt > r.receivedAt ? cur : r);
        }
        this.rows = next;
        this.loadedAt = Date.now();
        this.stats.reloads++;
      })().finally(() => (this.loading = null));
    }
    await this.loading;
    return this.rows;
  }

  async getMany(keys: string[]): Promise<Map<string, MarketDataSnapshot | null>> {
    const all = await this.all();
    return new Map(keys.map((k) => [k, all.get(k) ?? null]));
  }

  /** Apply worker ticks in place (only newer data wins). */
  ingest(ticks: CompactTick[]) {
    for (const t of ticks) {
      const k = `${t[0]}:${t[1]}`;
      const cur = this.rows.get(k);
      const at = new Date(t[9]);
      if (!cur) {
        this.stats.ticksIgnored++; // unknown instrument → picked up by the next reload
        continue;
      }
      if (cur.receivedAt >= at) {
        this.stats.ticksIgnored++;
        continue;
      }
      const prevClose = t[6] ?? cur.prevClose;
      const next: MarketDataSnapshot = {
        ...cur,
        ltp: t[2],
        open: t[3] ?? cur.open,
        high: t[4] ?? cur.high,
        low: t[5] ?? cur.low,
        prevClose,
        volume: t[7] == null ? cur.volume : BigInt(Math.round(t[7])),
        avgPrice: t[8] ?? cur.avgPrice,
        receivedAt: at,
        source: t[10] === 'S' ? 'STREAM' : 'REST',
        sessionDate: istParts(at).date,
        totalBuyQty: t[11] ?? cur.totalBuyQty,
        totalSellQty: t[12] ?? cur.totalSellQty,
        change: prevClose != null ? t[2] - prevClose : cur.change,
        changePct: prevClose ? ((t[2] - prevClose) / prevClose) * 100 : cur.changePct,
      };
      this.rows.set(k, next);
      this.stats.ticksApplied++;
    }
  }

  size() {
    return this.rows.size;
  }

  ageMs() {
    return this.loadedAt ? Date.now() - this.loadedAt : null;
  }
}
