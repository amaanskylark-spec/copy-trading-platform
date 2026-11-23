/**
 * AccountPerformanceService / GroupPerformanceService (API side) — read models for paper P&L.
 *
 * The valuation itself happens in the market-data worker; this service only COMBINES:
 *   - paper_pnl_snapshots (one row per account per IST day: realized, charges, last unrealized), and
 *   - the live P&L cache (latest NOTIFY ct_pnl push, fresher than the last checkpoint).
 * Filters (all / account / group, today / 7d / 30d / custom) are pure reads: they never subscribe,
 * never request market data and never change how the backend values positions.
 * Accounts are always de-duplicated, so an account in two overlapping groups is counted once in
 * any total. Only paper fills feed these numbers — live-broker P&L is never mixed in.
 */
import { Prisma, type PaperPnlSnapshot, type PrismaClient } from '@ct/database';
import {
  combineStatus,
  istParts,
  pnlRangeDates,
  type AccountPnlDto,
  type GroupPnlDto,
  type PnlHistoryPoint,
  type PnlRange,
  type PnlSummaryDto,
  type PnlTotalsDto,
  type ValuationStatus,
} from '@ct/shared';
import { HttpError } from '../../middleware/errors.js';
import type { PnlLiveCache } from './live-cache.js';

const D = Prisma.Decimal;
type Dec = Prisma.Decimal;

export interface PnlQuery {
  scope: 'all' | 'account' | 'group';
  accountId?: string;
  groupId?: string;
  range: PnlRange;
  from?: string;
  to?: string;
}

interface AccountCalc {
  accountId: string;
  displayName: string;
  broker: string;
  groupIds: string[];
  realized: Dec;
  charges: Dec;
  realizedToday: Dec;
  chargesToday: Dec;
  unrealized: Dec;
  openPositions: number;
  stale: number;
  unpriced: number;
  status: ValuationStatus;
  quoteAsOf: Date | null;
  computedAt: Date | null;
  hasData: boolean;
}

export class PaperPnlQueryService {
  constructor(
    private readonly db: PrismaClient,
    private readonly live: PnlLiveCache,
  ) {}

  private async scopeAccounts(userId: string, q: PnlQuery) {
    const accounts = await this.db.brokerAccount.findMany({
      where: { userId, deletedAt: null },
      select: { id: true, displayName: true, broker: true, memberships: { where: { group: { deletedAt: null } }, select: { groupId: true } } },
      orderBy: { createdAt: 'asc' },
    });
    let ids = accounts.map((a) => a.id);
    if (q.scope === 'account') {
      if (!q.accountId || !ids.includes(q.accountId)) throw new HttpError(404, 'NOT_FOUND', 'Account not found');
      ids = [q.accountId];
    } else if (q.scope === 'group') {
      const g = q.groupId ? await this.db.copyGroup.findFirst({ where: { id: q.groupId, userId, deletedAt: null }, select: { members: { select: { childAccountId: true } } } }) : null;
      if (!g) throw new HttpError(404, 'NOT_FOUND', 'Group not found');
      const members = new Set(g.members.map((m) => m.childAccountId));
      ids = ids.filter((id) => members.has(id));
    }
    return { accounts: accounts.filter((a) => ids.includes(a.id)), all: accounts };
  }

  private range(q: PnlQuery) {
    try {
      return pnlRangeDates(q.range, { from: q.from, to: q.to });
    } catch (e) {
      throw new HttpError(400, 'VALIDATION_ERROR', (e as Error).message);
    }
  }

  async engineState() {
    const row = await this.db.marketFeedStatus.findUnique({ where: { id: 1 }, select: { heartbeatAt: true, state: true, info: true } });
    const alive = !!row && Date.now() - row.heartbeatAt.getTime() < 20_000 && row.state !== 'STOPPED';
    const pnlOn = !!(row?.info as { pnl?: unknown } | null)?.pnl;
    return { offline: !alive || !pnlOn, heartbeatAt: row?.heartbeatAt ?? null };
  }

  private async calc(userId: string, accounts: Array<{ id: string; displayName: string; broker: string; memberships: Array<{ groupId: string }> }>, from: string, to: string): Promise<AccountCalc[]> {
    const ids = accounts.map((a) => a.id);
    if (!ids.length) return [];
    const today = istParts(new Date()).date;
    const [rows, latest] = await Promise.all([
      this.db.paperPnlSnapshot.findMany({ where: { accountId: { in: ids }, tradingDate: { gte: from, lte: to } }, select: { accountId: true, tradingDate: true, realizedPnl: true, charges: true } }),
      this.db.paperPnlSnapshot.findMany({ where: { accountId: { in: ids } }, orderBy: [{ accountId: 'asc' }, { tradingDate: 'desc' }], distinct: ['accountId'] }),
    ]);
    const latestBy = new Map<string, PaperPnlSnapshot>(latest.map((r) => [r.accountId, r]));
    const live = this.live.user(userId);
    const todayInRange = from <= today && today <= to;
    return accounts.map((a) => {
      const lt = live?.accounts.get(a.id);
      let realized = new D(0);
      let charges = new D(0);
      let realizedToday = new D(0);
      let chargesToday = new D(0);
      let hasData = false;
      for (const r of rows) {
        if (r.accountId !== a.id) continue;
        hasData = true;
        if (lt && r.tradingDate === today) continue; // live figures replace today's checkpoint
        realized = realized.plus(r.realizedPnl);
        charges = charges.plus(r.charges);
        if (r.tradingDate === today) {
          realizedToday = realizedToday.plus(r.realizedPnl);
          chargesToday = chargesToday.plus(r.charges);
        }
      }
      const snap = latestBy.get(a.id);
      const liveNewer = !!lt && (!snap || live!.at >= snap.computedAt.getTime());
      if (lt && todayInRange) {
        realized = realized.plus(lt[1]);
        charges = charges.plus(lt[3]);
        realizedToday = new D(lt[1]);
        chargesToday = new D(lt[3]);
      }
      if (lt || snap) hasData = true;
      return {
        accountId: a.id,
        displayName: a.displayName,
        broker: a.broker,
        groupIds: a.memberships.map((m) => m.groupId),
        realized,
        charges,
        realizedToday,
        chargesToday,
        unrealized: liveNewer ? new D(lt![2]) : new D(snap?.unrealizedPnl ?? 0),
        openPositions: liveNewer ? lt![4] : (snap?.openPositions ?? 0),
        stale: liveNewer ? lt![5] : (snap?.staleQuotes ?? 0),
        unpriced: liveNewer ? lt![6] : (snap?.unpriced ?? 0),
        status: (liveNewer ? lt![8] : (snap?.status as ValuationStatus | undefined)) ?? 'FLAT',
        quoteAsOf: liveNewer ? (lt![7] != null ? new Date(lt![7]) : null) : (snap?.quoteAsOf ?? null),
        computedAt: liveNewer ? new Date(live!.at) : (snap?.computedAt ?? null),
        hasData,
      };
    });
  }

  private totals(list: AccountCalc[]): PnlTotalsDto & { realizedToday: string; chargesToday: string } {
    const seen = new Set<string>();
    let realized = new D(0);
    let charges = new D(0);
    let unrealized = new D(0);
    let rToday = new D(0);
    let cToday = new D(0);
    let open = 0;
    let quoteAsOf: Date | null = null;
    let computedAt: Date | null = null;
    const st: ValuationStatus[] = [];
    for (const a of list) {
      if (seen.has(a.accountId)) continue; // never double count
      seen.add(a.accountId);
      realized = realized.plus(a.realized);
      charges = charges.plus(a.charges);
      unrealized = unrealized.plus(a.unrealized);
      rToday = rToday.plus(a.realizedToday);
      cToday = cToday.plus(a.chargesToday);
      open += a.openPositions;
      st.push(a.status);
      if (a.quoteAsOf && (!quoteAsOf || a.quoteAsOf < quoteAsOf)) quoteAsOf = a.quoteAsOf;
      if (a.computedAt && (!computedAt || a.computedAt < computedAt)) computedAt = a.computedAt;
    }
    return {
      realized: realized.toFixed(2),
      charges: charges.toFixed(2),
      unrealized: unrealized.toFixed(2),
      net: realized.minus(charges).plus(unrealized).toFixed(2),
      openPositions: open,
      accounts: seen.size,
      status: combineStatus(st),
      quoteAsOf: quoteAsOf?.toISOString() ?? null,
      computedAt: computedAt?.toISOString() ?? null,
      realizedToday: rToday.toFixed(2),
      chargesToday: cToday.toFixed(2),
    };
  }

  private dto(a: AccountCalc): AccountPnlDto {
    return {
      accountId: a.accountId,
      displayName: a.displayName,
      broker: a.broker,
      realized: a.realized.toFixed(2),
      charges: a.charges.toFixed(2),
      unrealized: a.unrealized.toFixed(2),
      net: a.realized.minus(a.charges).plus(a.unrealized).toFixed(2),
      openPositions: a.openPositions,
      staleQuotes: a.stale,
      unpriced: a.unpriced,
      status: a.status,
      quoteAsOf: a.quoteAsOf?.toISOString() ?? null,
      computedAt: a.computedAt?.toISOString() ?? null,
      groupIds: a.groupIds,
      realizedToday: a.realizedToday.toFixed(2),
      chargesToday: a.chargesToday.toFixed(2),
    };
  }

  async summary(userId: string, q: PnlQuery): Promise<PnlSummaryDto> {
    const { from, to } = this.range(q);
    const [{ accounts }, engine] = await Promise.all([this.scopeAccounts(userId, q), this.engineState()]);
    const calc = await this.calc(userId, accounts, from, to);
    const notes = [
      'Realized P&L counts closing fills inside the selected dates; unrealized is the mark-to-market of positions open now.',
      'Valued on the server from paper fills (not requested quantities). Live-broker P&L is never included.',
    ];
    if (engine.offline) notes.push('The valuation engine (market-data worker) is offline — showing the last saved valuation.');
    return {
      mode: 'PAPER',
      range: { key: q.range, from, to, todayIncluded: from <= istParts(new Date()).date && istParts(new Date()).date <= to },
      scope: { kind: q.scope, id: q.scope === 'account' ? (q.accountId ?? null) : q.scope === 'group' ? (q.groupId ?? null) : null },
      totals: (({ realizedToday: _r, chargesToday: _c, ...t }) => t)(this.totals(calc)),
      engineOffline: engine.offline,
      engineHeartbeatAt: engine.heartbeatAt?.toISOString() ?? null,
      notes,
    };
  }

  async accounts(userId: string, q: PnlQuery): Promise<AccountPnlDto[]> {
    const { from, to } = this.range(q);
    const { accounts } = await this.scopeAccounts(userId, q);
    const calc = await this.calc(userId, accounts, from, to);
    return calc.filter((a) => a.hasData || q.scope === 'account').map((a) => this.dto(a));
  }

  async groups(userId: string, q: PnlQuery): Promise<GroupPnlDto[]> {
    const { from, to } = this.range(q);
    const groups = await this.db.copyGroup.findMany({
      where: { userId, deletedAt: null, ...(q.scope === 'group' && q.groupId ? { id: q.groupId } : {}) },
      select: { id: true, name: true, members: { select: { childAccountId: true } } },
      orderBy: { name: 'asc' },
    });
    if (q.scope === 'group' && !groups.length) throw new HttpError(404, 'NOT_FOUND', 'Group not found');
    const { all } = await this.scopeAccounts(userId, { ...q, scope: 'all' });
    const calc = await this.calc(userId, all, from, to);
    const by = new Map(calc.map((a) => [a.accountId, a]));
    return groups.map((g) => {
      const members = [...new Set(g.members.map((m) => m.childAccountId))].map((id) => by.get(id)).filter((a): a is AccountCalc => !!a);
      const t = this.totals(members);
      return { groupId: g.id, name: g.name, memberCount: members.length, realized: t.realized, charges: t.charges, unrealized: t.unrealized, net: t.net, openPositions: t.openPositions, status: t.status, realizedToday: t.realizedToday, chargesToday: t.chargesToday };
    });
  }

  async history(userId: string, q: PnlQuery): Promise<PnlHistoryPoint[]> {
    const { from, to } = this.range(q);
    const { accounts } = await this.scopeAccounts(userId, q);
    const ids = accounts.map((a) => a.id);
    const rows = ids.length ? await this.db.paperPnlSnapshot.findMany({ where: { accountId: { in: ids }, tradingDate: { gte: from, lte: to } }, select: { accountId: true, tradingDate: true, realizedPnl: true, charges: true, unrealizedPnl: true } }) : [];
    const today = istParts(new Date()).date;
    const live = this.live.user(userId);
    const days = new Map<string, { realized: Dec; charges: Dec; unrealized: Dec | null }>();
    const add = (date: string, r: Dec | string, c: Dec | string, u: Dec | string | null) => {
      const cur = days.get(date) ?? { realized: new D(0), charges: new D(0), unrealized: null };
      cur.realized = cur.realized.plus(r);
      cur.charges = cur.charges.plus(c);
      if (u != null) cur.unrealized = (cur.unrealized ?? new D(0)).plus(u);
      days.set(date, cur);
    };
    for (const r of rows) {
      const lt = live?.accounts.get(r.accountId);
      if (lt && r.tradingDate === today) continue;
      add(r.tradingDate, r.realizedPnl, r.charges, r.unrealizedPnl);
    }
    if (live && from <= today && today <= to) for (const id of ids) {
      const lt = live.accounts.get(id);
      if (lt) add(today, lt[1], lt[3], lt[2]);
    }
    const out: PnlHistoryPoint[] = [];
    for (let d = new Date(`${from}T00:00:00Z`); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) {
      const k = d.toISOString().slice(0, 10);
      const v = days.get(k);
      out.push({ date: k, realized: (v?.realized ?? new D(0)).toFixed(2), charges: (v?.charges ?? new D(0)).toFixed(2), unrealized: v?.unrealized?.toFixed(2) ?? null });
      if (out.length > 400) break;
    }
    return out;
  }

  /** Open positions of one account (live push if available, else the last checkpoint). */
  async positions(userId: string, accountId: string) {
    const acc = await this.db.brokerAccount.findFirst({ where: { id: accountId, userId, deletedAt: null }, select: { id: true } });
    if (!acc) throw new HttpError(404, 'NOT_FOUND', 'Account not found');
    const live = this.live.accountPositions(accountId);
    const snap = await this.db.paperPnlSnapshot.findFirst({ where: { accountId }, orderBy: { tradingDate: 'desc' } });
    if (live && (!snap || live.at >= snap.computedAt.getTime())) {
      const positions = live.p.map(([key, symbol, quantity, avgPrice, ltp, unrealized, quoteFreshness, ltpAt]) => ({ key, symbol, quantity, avgPrice, ltp, unrealized, quoteFreshness, ltpAt: ltpAt ? new Date(ltpAt).toISOString() : null }));
      return { source: 'LIVE' as const, at: new Date(live.at).toISOString(), positions };
    }
    return { source: 'CHECKPOINT' as const, at: snap?.computedAt.toISOString() ?? null, positions: snap?.positions ?? [] };
  }
}
