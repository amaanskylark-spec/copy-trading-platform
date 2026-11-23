/**
 * Latest-value quote store for the market-data worker.
 *
 * - Merges partial updates field-by-field (a stream LTP tick never erases the 52-week range that a
 *   REST FULL quote supplied); fields reset when a new trading session starts.
 * - Tracks what changed for (a) realtime fan-out over Postgres NOTIFY and (b) batched persistence
 *   into market_data_snapshots — ONE row per instrument, never tick history.
 */
import { Prisma, type Db } from '@ct/database';
import { istParts, MARKET_REALTIME_CHANNEL, pctChange, type CompactTick, type DepthLevel } from '@ct/shared';
import type { ProviderQuote } from '@ct/market-data';

export interface SnapshotRow {
  exchange: string;
  token: string;
  symbol: string;
  kind: 'STOCK' | 'INDEX';
  ltp: number;
  open: number | null;
  high: number | null;
  low: number | null;
  prevClose: number | null;
  change: number | null;
  changePct: number | null;
  volume: number | null;
  avgPrice: number | null;
  tradedValue: number | null;
  week52High: number | null;
  week52Low: number | null;
  upperCircuit: number | null;
  lowerCircuit: number | null;
  totalBuyQty: number | null;
  totalSellQty: number | null;
  depth: { buy: DepthLevel[]; sell: DepthLevel[] } | null;
  exchangeTime: Date | null;
  receivedAt: Date;
  source: 'STREAM' | 'REST';
  sessionDate: string;
}

export interface InstrumentMeta {
  symbol: string;
  kind: 'STOCK' | 'INDEX';
}

const SESSION_FIELDS = ['open', 'high', 'low', 'volume', 'avgPrice', 'totalBuyQty', 'totalSellQty', 'depth', 'upperCircuit', 'lowerCircuit'] as const;

export class QuoteStore {
  readonly rows = new Map<string, SnapshotRow>();
  private notifyDirty = new Set<string>();
  private dbDirty = new Set<string>();
  lastTickAt: Date | null = null;
  lastRestAt: Date | null = null;
  /** Hook for consumers of accepted updates (paper P&L). Called synchronously, must be O(1). */
  onUpdate: ((key: string) => void) | null = null;

  constructor(private readonly meta: (key: string) => InstrumentMeta | undefined) {}

  get(key: string) {
    return this.rows.get(key);
  }

  load(rows: SnapshotRow[]) {
    for (const r of rows) this.rows.set(`${r.exchange}:${r.token}`, r);
  }

  apply(q: ProviderQuote, source: 'STREAM' | 'REST', now = new Date()): SnapshotRow | null {
    if (!(q.ltp > 0)) return null;
    const key = `${q.exchange}:${q.token}`;
    const m = this.meta(key);
    const sessionDate = istParts(q.exchangeTime ?? now).date;
    const prev = this.rows.get(key);
    // Older data than what we already hold (e.g. a slow REST reply racing the stream): only fill gaps.
    const older = !!(prev?.exchangeTime && q.exchangeTime && q.exchangeTime.getTime() < prev.exchangeTime.getTime()) || (prev && sessionDate < prev.sessionDate);
    const row: SnapshotRow = prev
      ? { ...prev }
      : {
          exchange: q.exchange,
          token: q.token,
          symbol: m?.symbol ?? q.token,
          kind: m?.kind ?? 'STOCK',
          ltp: q.ltp,
          open: null,
          high: null,
          low: null,
          prevClose: null,
          change: null,
          changePct: null,
          volume: null,
          avgPrice: null,
          tradedValue: null,
          week52High: null,
          week52Low: null,
          upperCircuit: null,
          lowerCircuit: null,
          totalBuyQty: null,
          totalSellQty: null,
          depth: null,
          exchangeTime: null,
          receivedAt: now,
          source,
          sessionDate,
        };
    if (prev && !older && prev.sessionDate !== sessionDate) {
      for (const f of SESSION_FIELDS) (row as unknown as Record<string, unknown>)[f] = null;
      row.prevClose = null;
    }
    const set = <K extends keyof SnapshotRow>(k: K, v: SnapshotRow[K] | null | undefined) => {
      if (v == null) return;
      if (older && row[k] != null) return;
      row[k] = v as SnapshotRow[K];
    };
    if (!older) {
      row.ltp = q.ltp;
      row.exchangeTime = q.exchangeTime ?? row.exchangeTime;
      row.receivedAt = now;
      row.source = source;
      row.sessionDate = sessionDate;
    }
    set('open', q.open);
    set('high', q.high);
    set('low', q.low);
    set('prevClose', q.prevClose);
    set('volume', q.volume);
    set('avgPrice', q.avgPrice);
    set('totalBuyQty', q.totalBuyQty);
    set('totalSellQty', q.totalSellQty);
    set('week52High', q.week52High);
    set('week52Low', q.week52Low);
    set('upperCircuit', q.upperCircuit);
    set('lowerCircuit', q.lowerCircuit);
    if (q.depth && (q.depth.buy.length || q.depth.sell.length)) set('depth', q.depth);
    if (m) {
      row.symbol = m.symbol;
      row.kind = m.kind;
    }
    // Keep the day's range consistent with the latest trade.
    if (!older && row.high != null && row.ltp > row.high) row.high = row.ltp;
    if (!older && row.low != null && row.ltp < row.low) row.low = row.ltp;
    row.change = row.prevClose != null ? row.ltp - row.prevClose : null;
    row.changePct = pctChange(row.ltp, row.prevClose);
    row.tradedValue = row.avgPrice != null && row.volume != null ? row.avgPrice * row.volume : null;
    this.rows.set(key, row);
    this.onUpdate?.(key);
    this.notifyDirty.add(key);
    this.dbDirty.add(key);
    if (source === 'STREAM') this.lastTickAt = now;
    else this.lastRestAt = now;
    return row;
  }

  /** Compact ticks for realtime fan-out, chunked to stay under the 8000-byte NOTIFY limit. */
  drainNotifyChunks(maxBytes = 7000): string[] {
    const chunks: string[] = [];
    let cur: string[] = [];
    let size = 20;
    for (const key of this.notifyDirty) {
      const r = this.rows.get(key);
      if (!r) continue;
      const t: CompactTick = [r.exchange, r.token, r.ltp, r.open, r.high, r.low, r.prevClose, r.volume, r.avgPrice, r.receivedAt.getTime(), r.source === 'STREAM' ? 'S' : 'R', r.totalBuyQty, r.totalSellQty];
      const s = JSON.stringify(t);
      if (size + s.length + 1 > maxBytes && cur.length) {
        chunks.push(`{"t":[${cur.join(',')}]}`);
        cur = [];
        size = 20;
      }
      cur.push(s);
      size += s.length + 1;
    }
    if (cur.length) chunks.push(`{"t":[${cur.join(',')}]}`);
    this.notifyDirty.clear();
    return chunks;
  }

  async publish(db: Db): Promise<number> {
    const chunks = this.drainNotifyChunks();
    for (const c of chunks) await db.$executeRaw`SELECT pg_notify(${MARKET_REALTIME_CHANNEL}, ${c})`;
    return chunks.length;
  }

  /** Persist changed rows (latest value only) with one multi-row upsert per 400 rows. */
  async persist(db: Db): Promise<number> {
    if (!this.dbDirty.size) return 0;
    const keys = [...this.dbDirty];
    this.dbDirty.clear();
    const rows = keys.map((k) => this.rows.get(k)).filter((r): r is SnapshotRow => !!r);
    try {
      for (let i = 0; i < rows.length; i += 400) await upsertSnapshots(db, rows.slice(i, i + 400));
    } catch (e) {
      for (const k of keys) this.dbDirty.add(k); // retry next flush
      throw e;
    }
    return rows.length;
  }
}

const ts = (d: Date | null) => (d ? Prisma.sql`(${d.toISOString()}::timestamptz AT TIME ZONE 'UTC')` : Prisma.sql`NULL`);
const f8 = (n: number | null) => (n == null || !Number.isFinite(n) ? Prisma.sql`NULL` : Prisma.sql`${n}::float8`);

export async function upsertSnapshots(db: Db, rows: SnapshotRow[]): Promise<void> {
  if (!rows.length) return;
  const values = rows.map(
    (r) => Prisma.sql`(${r.exchange}, ${r.token}, ${r.symbol}, ${r.kind}::"MarketInstrumentKind", ${f8(r.ltp)}, ${f8(r.open)}, ${f8(r.high)}, ${f8(r.low)}, ${f8(r.prevClose)},
      ${f8(r.change)}, ${f8(r.changePct)}, ${r.volume == null ? Prisma.sql`NULL` : Prisma.sql`${Math.round(r.volume)}::bigint`}, ${f8(r.avgPrice)}, ${f8(r.tradedValue)},
      ${f8(r.week52High)}, ${f8(r.week52Low)}, ${f8(r.upperCircuit)}, ${f8(r.lowerCircuit)}, ${f8(r.totalBuyQty)}, ${f8(r.totalSellQty)},
      ${r.depth ? Prisma.sql`${JSON.stringify(r.depth)}::jsonb` : Prisma.sql`NULL`}, ${ts(r.exchangeTime)}, ${ts(r.receivedAt)}, ${r.source}::"MarketDataSource", ${r.sessionDate})`,
  );
  await db.$executeRaw`
    INSERT INTO market_data_snapshots (exchange, token, symbol, kind, ltp, open, high, low, prev_close, change, change_pct, volume, avg_price, traded_value,
      week52_high, week52_low, upper_circuit, lower_circuit, total_buy_qty, total_sell_qty, depth, exchange_time, received_at, source, session_date)
    VALUES ${Prisma.join(values)}
    ON CONFLICT (exchange, token) DO UPDATE SET
      symbol = EXCLUDED.symbol, kind = EXCLUDED.kind, ltp = EXCLUDED.ltp, open = EXCLUDED.open, high = EXCLUDED.high, low = EXCLUDED.low,
      prev_close = EXCLUDED.prev_close, change = EXCLUDED.change, change_pct = EXCLUDED.change_pct, volume = EXCLUDED.volume,
      avg_price = EXCLUDED.avg_price, traded_value = EXCLUDED.traded_value, week52_high = EXCLUDED.week52_high, week52_low = EXCLUDED.week52_low,
      upper_circuit = EXCLUDED.upper_circuit, lower_circuit = EXCLUDED.lower_circuit, total_buy_qty = EXCLUDED.total_buy_qty,
      total_sell_qty = EXCLUDED.total_sell_qty, depth = EXCLUDED.depth, exchange_time = EXCLUDED.exchange_time,
      received_at = EXCLUDED.received_at, source = EXCLUDED.source, session_date = EXCLUDED.session_date`;
}

export async function loadSnapshots(db: Db): Promise<SnapshotRow[]> {
  const rows = await db.marketDataSnapshot.findMany();
  return rows.map((r) => ({
    ...r,
    volume: r.volume == null ? null : Number(r.volume),
    depth: (r.depth as SnapshotRow['depth']) ?? null,
  }));
}
