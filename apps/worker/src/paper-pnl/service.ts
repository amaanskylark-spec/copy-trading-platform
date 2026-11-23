/**
 * PaperPnLService — server-side mark-to-market of paper positions, inside the market-data worker
 * (the process that already holds every live quote in memory, so valuation never triggers a
 * market-data request and never depends on a browser being open).
 *
 * Pipeline per quote update (event driven, coalesced every PAPER_PNL_PUBLISH_MS):
 *   QuoteStore.apply (identity + timestamp validated, older data rejected)
 *     → instrument key → affected accounts (index of OPEN positions only)
 *     → revalue those accounts (decimal-safe, from fills)
 *     → user totals over DISTINCT accounts + group totals (distinct members)
 *     → NOTIFY ct_pnl (API fans out to pnl:user / pnl:account / pnl:group rooms)
 *
 * Persistence: checkpoints every PAPER_PNL_SNAPSHOT_SECONDS into paper_pnl_snapshots — one row per
 * account per IST date, written only when the values changed. Never per tick. Fills (orders) stay
 * the source of truth; positions are rebuilt from them on start and whenever paper fills change.
 */
import { createHash } from 'node:crypto';
import { Prisma, type Db } from '@ct/database';
import {
  accountTuple,
  buildPositions,
  groupTuples,
  loadPaperFills,
  sumAccounts,
  valueAccount,
  type AccountValuation,
  type ChargePolicy,
  type PositionState,
  type QuoteView,
} from '@ct/engine';
import {
  istParts,
  PNL_REALTIME_CHANNEL,
  type MarketStatus,
  type PnlAccountPositionsMessage,
  type PnlPositionTuple,
  type PnlUserMessage,
} from '@ct/shared';
import type { ConsumerItem } from '../market-data/subscription-manager.js';
import type { SnapshotRow } from '../market/quote-store.js';
import { quoteView } from '../valuation/quote-view.js';

export interface PaperPnlDeps {
  db: Db;
  quote: (key: string) => SnapshotRow | undefined;
  status: () => MarketStatus;
  resolveToken: (exchange: string, symbol: string) => string | null;
  notify: (channel: string, payload: string) => Promise<void>;
  charges: ChargePolicy;
  publishMs: number;
  epoch: number;
  log?: { warn: (m: string, x?: Record<string, unknown>) => void; info: (m: string, x?: Record<string, unknown>) => void };
}

const MAX_NOTIFY = 7000;

export class PaperPnLService {
  positions = new Map<string, PositionState>();
  private byAccount = new Map<string, Set<string>>();
  private byInstrument = new Map<string, Set<string>>();
  private accountUser = new Map<string, string>();
  private groupsByUser = new Map<string, Array<{ id: string; memberIds: string[] }>>();
  readonly valuations = new Map<string, AccountValuation>();
  private lastTuple = new Map<string, string>();
  private dirty = new Set<string>();
  private changedUsers = new Set<string>();
  private changedAccounts = new Set<string>();
  private persisted = new Map<string, string>();
  private signature = '';
  private timer: NodeJS.Timeout | null = null;
  seq = 0;
  loadedAt: Date | null = null;
  readonly stats = { reloads: 0, quoteEvents: 0, revaluations: 0, published: 0, checkpoints: 0, rowsWritten: 0, rowsSkipped: 0 };

  constructor(private readonly d: PaperPnlDeps) {}

  /** Cheap change detector for paper fills and group membership (one aggregate query). */
  private async currentSignature(): Promise<string> {
    const r = await this.d.db.$queryRaw<Array<{ n: bigint; o: Date | null; g: Date | null; m: bigint }>>`
      SELECT (SELECT count(*) FROM orders WHERE is_paper AND filled_quantity > 0) AS n,
             (SELECT max(updated_at) FROM orders WHERE is_paper) AS o,
             (SELECT max(updated_at) FROM copy_groups) AS g,
             (SELECT count(*) FROM copy_group_members) AS m`;
    const x = r[0]!;
    return `${x.n}|${x.o?.getTime() ?? 0}|${x.g?.getTime() ?? 0}|${x.m}`;
  }

  async reloadIfChanged(): Promise<boolean> {
    const sig = await this.currentSignature();
    if (sig === this.signature) return false;
    await this.reload(sig);
    return true;
  }

  /** Rebuild positions from fills (start-up recovery and whenever fills change). */
  async reload(sig?: string): Promise<void> {
    const fills = await loadPaperFills(this.d.db, { resolveToken: this.d.resolveToken });
    const positions = buildPositions(fills, this.d.charges);
    const accountUser = new Map<string, string>();
    for (const f of fills) accountUser.set(f.accountId, f.userId);
    const userIds = [...new Set(accountUser.values())];
    const groups = userIds.length
      ? await this.d.db.copyGroup.findMany({ where: { userId: { in: userIds }, deletedAt: null }, select: { id: true, userId: true, members: { select: { childAccountId: true } } } })
      : [];
    this.positions = positions;
    this.accountUser = accountUser;
    this.byAccount.clear();
    this.byInstrument.clear();
    for (const p of positions.values()) {
      let s = this.byAccount.get(p.accountId);
      if (!s) this.byAccount.set(p.accountId, (s = new Set()));
      s.add(p.key);
      if (p.qty !== 0 && p.token) {
        const k = `${p.exchange}:${p.token}`;
        let a = this.byInstrument.get(k);
        if (!a) this.byInstrument.set(k, (a = new Set()));
        a.add(p.accountId);
      }
    }
    this.groupsByUser.clear();
    for (const g of groups) {
      const list = this.groupsByUser.get(g.userId) ?? [];
      list.push({ id: g.id, memberIds: g.members.map((m) => m.childAccountId) });
      this.groupsByUser.set(g.userId, list);
    }
    for (const id of [...this.valuations.keys()]) if (!accountUser.has(id)) this.valuations.delete(id);
    for (const id of accountUser.keys()) this.dirty.add(id);
    for (const u of userIds) this.changedUsers.add(u); // group membership may have changed
    this.signature = sig ?? (await this.currentSignature());
    this.loadedAt = new Date();
    this.stats.reloads++;
    this.schedule(0);
  }

  /** Subscriptions every open position needs (POSITION consumers never get released by the UI). */
  consumers(): ConsumerItem[] {
    const out: ConsumerItem[] = [];
    for (const p of this.positions.values()) {
      if (p.qty === 0 || !p.token) continue;
      out.push({ consumerId: `position:${p.accountId}`, kind: 'POSITION', ref: { exchange: p.exchange, token: p.token }, mode: 'QUOTE' });
    }
    return out;
  }

  /** Positions with no instrument token cannot be priced — surfaced as PARTIAL valuation. */
  unresolved(): string[] {
    return [...this.positions.values()].filter((p) => p.qty !== 0 && !p.token).map((p) => `${p.exchange}:${p.symbol}`);
  }

  /** Called for every accepted quote update. O(1) when nobody holds the instrument. */
  onQuote(key: string) {
    const accts = this.byInstrument.get(key);
    if (!accts) return;
    this.stats.quoteEvents++;
    for (const a of accts) this.dirty.add(a);
    this.schedule(this.d.publishMs);
  }

  /** Re-evaluate every account with open positions (freshness changes with time even without ticks). */
  touchAll() {
    for (const [acc, keys] of this.byAccount) for (const k of keys) if (this.positions.get(k)?.qty) {
      this.dirty.add(acc);
      break;
    }
    if (this.dirty.size) this.schedule(this.d.publishMs);
  }

  private schedule(ms: number) {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().catch((e) => this.d.log?.warn('paper pnl flush failed', { err: (e as Error).message }));
    }, ms);
    this.timer.unref?.();
  }

  private quoteFor = (p: PositionState): QuoteView | undefined => (p.token ? quoteView(this.d.quote(`${p.exchange}:${p.token}`), this.d.status()) : undefined);

  /** Revalue dirty accounts (pure CPU, no I/O). Returns the users whose figures changed. */
  revalue(now = new Date()): Set<string> {
    const users = new Set<string>(this.changedUsers);
    this.changedUsers.clear();
    for (const acc of this.dirty) {
      const userId = this.accountUser.get(acc);
      if (!userId) continue;
      const keys = this.byAccount.get(acc) ?? new Set();
      const v = valueAccount(acc, userId, [...keys].map((k) => this.positions.get(k)!).filter(Boolean), this.quoteFor, now);
      this.stats.revaluations++;
      const t = JSON.stringify([accountTuple(v), v.positions.map((p) => [p.key, p.ltp, p.unrealized, p.quoteFreshness])]);
      this.valuations.set(acc, v);
      if (this.lastTuple.get(acc) !== t) {
        this.lastTuple.set(acc, t);
        users.add(userId);
        this.changedAccounts.add(acc);
      }
    }
    this.dirty.clear();
    return users;
  }

  userMessage(userId: string, now = Date.now()): PnlUserMessage {
    const accts = [...this.valuations.values()].filter((v) => v.userId === userId);
    const t = sumAccounts(accts);
    const byId = new Map(accts.map((a) => [a.accountId, a]));
    return {
      v: 1,
      e: this.d.epoch,
      s: this.seq,
      u: userId,
      at: now,
      t: [t.realized.toFixed(2), t.unrealized.toFixed(2), t.net.toFixed(2), t.openPositions, t.accounts, t.status],
      a: accts.map(accountTuple),
      g: groupTuples(this.groupsByUser.get(userId) ?? [], byId),
    };
  }

  private async flush() {
    const users = this.revalue();
    if (!users.size && !this.changedAccounts.size) return;
    this.seq++;
    const now = Date.now();
    for (const u of users) {
      for (const chunk of splitUserMessage(this.userMessage(u, now))) await this.d.notify(PNL_REALTIME_CHANNEL, chunk);
      this.stats.published++;
    }
    for (const acc of this.changedAccounts) {
      const v = this.valuations.get(acc);
      if (!v) continue;
      const p: PnlPositionTuple[] = v.positions.map((x) => [x.key, x.symbol, x.quantity, x.avgPrice, x.ltp, x.unrealized, x.quoteFreshness, x.ltpAt ? Date.parse(x.ltpAt) : null]);
      const msg: PnlAccountPositionsMessage = { v: 1, k: 'p', e: this.d.epoch, s: this.seq, u: v.userId, acc, at: now, p };
      let s = JSON.stringify(msg);
      if (s.length > MAX_NOTIFY) s = JSON.stringify({ ...msg, p: p.slice(0, Math.max(1, Math.floor((p.length * MAX_NOTIFY) / s.length) - 1)), truncated: true });
      await this.d.notify(PNL_REALTIME_CHANNEL, s);
    }
    this.changedAccounts.clear();
  }

  /**
   * Checkpoint: upsert today's row for accounts whose valuation changed, plus realized/charges for
   * any past day whose figures changed after a fills reload. Returns rows written.
   */
  async checkpoint(now = new Date()): Promise<number> {
    const today = istParts(now).date;
    let written = 0;
    for (const v of this.valuations.values()) {
      const days = new Map<string, { realized: Prisma.Decimal; charges: Prisma.Decimal }>();
      for (const k of this.byAccount.get(v.accountId) ?? []) {
        const p = this.positions.get(k)!;
        for (const [d, x] of p.realizedByDay) days.set(d, { realized: (days.get(d)?.realized ?? new Prisma.Decimal(0)).plus(x), charges: days.get(d)?.charges ?? new Prisma.Decimal(0) });
        for (const [d, x] of p.chargesByDay) days.set(d, { realized: days.get(d)?.realized ?? new Prisma.Decimal(0), charges: (days.get(d)?.charges ?? new Prisma.Decimal(0)).plus(x) });
      }
      if (!days.has(today)) days.set(today, { realized: new Prisma.Decimal(0), charges: new Prisma.Decimal(0) });
      for (const [date, x] of days) {
        const isToday = date === today;
        const row = {
          userId: v.userId,
          realizedPnl: x.realized.toFixed(4),
          charges: x.charges.toFixed(4),
          ...(isToday
            ? {
                unrealizedPnl: v.unpriced && v.openPositions === v.unpriced ? null : v.unrealized.toFixed(4),
                realizedTotal: v.realizedTotal.toFixed(4),
                openPositions: v.openPositions,
                staleQuotes: v.stale,
                unpriced: v.unpriced,
                status: v.status,
                positions: v.positions as unknown as Prisma.InputJsonValue,
                quoteAsOf: v.quoteAsOf,
              }
            : {}),
        };
        const hash = createHash('sha1').update(JSON.stringify(row)).digest('base64');
        const pk = `${v.accountId}|${date}`;
        if (this.persisted.get(pk) === hash) {
          this.stats.rowsSkipped++;
          continue;
        }
        const data = { ...row, computedAt: now, seq: BigInt(this.seq) };
        await this.d.db.paperPnlSnapshot.upsert({
          where: { accountId_tradingDate: { accountId: v.accountId, tradingDate: date } },
          create: { accountId: v.accountId, tradingDate: date, ...data, positions: isToday ? (data as { positions?: Prisma.InputJsonValue }).positions : Prisma.JsonNull },
          update: data,
        });
        this.persisted.set(pk, hash);
        written++;
      }
    }
    this.stats.checkpoints++;
    this.stats.rowsWritten += written;
    return written;
  }

  status() {
    let open = 0;
    for (const p of this.positions.values()) if (p.qty !== 0) open++;
    return {
      accounts: this.accountUser.size,
      positions: this.positions.size,
      openPositions: open,
      instruments: this.byInstrument.size,
      unresolved: this.unresolved().slice(0, 20),
      seq: this.seq,
      loadedAt: this.loadedAt?.toISOString() ?? null,
      stats: { ...this.stats },
    };
  }
}

/** Split a user message so every NOTIFY payload stays under the 8000-byte limit. */
export function splitUserMessage(m: PnlUserMessage, max = MAX_NOTIFY): string[] {
  const whole = JSON.stringify(m);
  if (whole.length <= max) return [whole];
  const chunks: PnlUserMessage[] = [];
  let cur: PnlUserMessage = { ...m, a: [], g: m.g };
  for (const a of m.a) {
    cur.a.push(a);
    if (JSON.stringify(cur).length > max && cur.a.length > 1) {
      cur.a.pop();
      chunks.push(cur);
      cur = { ...m, a: [a], g: [] };
    }
  }
  chunks.push(cur);
  return chunks.map((c, i) => JSON.stringify({ ...c, part: [i + 1, chunks.length] }));
}
