/**
 * Client paper-P&L live state (framework-free).
 *
 * The server pushes already-valued P&L (`pnl:update` to the auto-joined pnl:user:<id> room;
 * `pnl:positions` to pnl:account:<id> rooms the UI joins on demand). This module:
 *   - keeps the newest message per user/account by (epoch, seq), dropping out-of-order ones;
 *   - notifies per-entity listeners (`a:<accountId>`, `g:<groupId>`, `u`) so only affected
 *     components re-render;
 *   - ref-counts pnl:account / pnl:group rooms over the ONE socket and re-joins them on reconnect.
 * Filters (scope/date range) are applied by re-reading REST read-models; they never subscribe to
 * market data. Live figures are applied IN PLACE to the rows that REST returned.
 */
import type { AccountPnlDto, GroupPnlDto, PnlAccountPositionsMessage, PnlAccountTuple, PnlGroupTuple, PnlTotalsDto, PnlUserMessage, ValuationStatus } from '@ct/shared';

const newer = (a: { e: number; s: number }, b: { e: number; s: number } | undefined) => !b || a.e > b.e || (a.e === b.e && a.s >= b.s);

const add = (...xs: Array<string | number>) => xs.reduce<number>((n, x) => n + Number(x), 0);
const money = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

/** Apply a live account tuple to a REST row: today's component is swapped for the live figure. */
export function liveAccountRow(row: AccountPnlDto, t: PnlAccountTuple | undefined, todayIncluded: boolean): AccountPnlDto {
  if (!t) return row;
  const realized = todayIncluded ? add(row.realized, -Number(row.realizedToday), t[1]) : Number(row.realized);
  const charges = todayIncluded ? add(row.charges, -Number(row.chargesToday), t[3]) : Number(row.charges);
  const unrealized = Number(t[2]);
  return {
    ...row,
    realized: money(realized),
    charges: money(charges),
    realizedToday: todayIncluded ? t[1] : row.realizedToday,
    chargesToday: todayIncluded ? t[3] : row.chargesToday,
    unrealized: t[2],
    net: money(realized - charges + unrealized),
    openPositions: t[4],
    staleQuotes: t[5],
    unpriced: t[6],
    quoteAsOf: t[7] != null ? new Date(t[7]).toISOString() : null,
    status: t[8],
  };
}

export function liveGroupRow(row: GroupPnlDto, t: PnlGroupTuple | undefined, todayIncluded: boolean): GroupPnlDto {
  if (!t) return row;
  const realized = todayIncluded ? add(row.realized, -Number(row.realizedToday), t[1]) : Number(row.realized);
  const charges = todayIncluded ? add(row.charges, -Number(row.chargesToday), t[3]) : Number(row.charges);
  const unrealized = Number(t[2]);
  return { ...row, realized: money(realized), charges: money(charges), realizedToday: todayIncluded ? t[1] : row.realizedToday, chargesToday: todayIncluded ? t[3] : row.chargesToday, unrealized: t[2], net: money(realized - charges + unrealized), openPositions: t[4], status: t[6] };
}

const RANK: Record<ValuationStatus, number> = { FLAT: 0, CLOSE: 1, LIVE: 2, PARTIAL: 3, STALE: 4 };

/** Totals over DISTINCT accounts (an account in two groups is counted once). */
export function totalsOf(rows: AccountPnlDto[]): Pick<PnlTotalsDto, 'realized' | 'charges' | 'unrealized' | 'net' | 'openPositions' | 'accounts' | 'status'> {
  const seen = new Set<string>();
  let r = 0;
  let c = 0;
  let u = 0;
  let open = 0;
  let status: ValuationStatus = 'FLAT';
  for (const a of rows) {
    if (seen.has(a.accountId)) continue;
    seen.add(a.accountId);
    r += Number(a.realized);
    c += Number(a.charges);
    u += Number(a.unrealized);
    open += a.openPositions;
    if (RANK[a.status] > RANK[status]) status = a.status;
  }
  return { realized: money(r), charges: money(c), unrealized: money(u), net: money(r - c + u), openPositions: open, accounts: seen.size, status };
}

export interface PnlSocket {
  emit: (ev: string, msg: unknown, ack?: (r: { ok: boolean; room?: string }) => void) => void;
}

export class PnlLiveStore {
  readonly accounts = new Map<string, { e: number; s: number; at: number; t: PnlAccountTuple }>();
  readonly groups = new Map<string, { e: number; s: number; at: number; t: PnlGroupTuple }>();
  readonly positions = new Map<string, PnlAccountPositionsMessage>();
  user: { e: number; s: number; at: number; t: PnlUserMessage['t'] } | null = null;
  readonly stats = { messages: 0, dropped: 0, joins: 0 };
  private listeners = new Map<string, Set<() => void>>();
  private versions = new Map<string, number>();
  private rooms = new Map<string, { scope: 'account' | 'group'; id: string; refs: number }>();
  private socket: PnlSocket | null = null;

  setSocket(s: PnlSocket | null) {
    this.socket = s;
    if (s) for (const r of this.rooms.values()) this.join(r.scope, r.id); // reconnect ⇒ rejoin once
  }

  /** Ref-counted room interest; returns release. */
  want(scope: 'account' | 'group', id: string): () => void {
    const k = `${scope}:${id}`;
    const cur = this.rooms.get(k);
    if (cur) cur.refs++;
    else {
      this.rooms.set(k, { scope, id, refs: 1 });
      this.join(scope, id);
    }
    return () => {
      const r = this.rooms.get(k);
      if (!r) return;
      if (--r.refs > 0) return;
      this.rooms.delete(k);
      this.socket?.emit('pnl:leave', { room: `pnl:${scope}:${id}` });
    };
  }

  private join(scope: 'account' | 'group', id: string) {
    if (!this.socket) return;
    this.stats.joins++;
    this.socket.emit('pnl:join', { scope, id });
  }

  applyUser(m: PnlUserMessage) {
    this.stats.messages++;
    const changed: string[] = [];
    if (newer(m, this.user ?? undefined)) {
      this.user = { e: m.e, s: m.s, at: m.at, t: m.t };
      changed.push('u');
    }
    for (const t of m.a) {
      const cur = this.accounts.get(t[0]);
      if (!newer(m, cur)) {
        this.stats.dropped++;
        continue;
      }
      this.accounts.set(t[0], { e: m.e, s: m.s, at: m.at, t });
      changed.push(`a:${t[0]}`);
    }
    for (const t of m.g) {
      const cur = this.groups.get(t[0]);
      if (!newer(m, cur)) continue;
      this.groups.set(t[0], { e: m.e, s: m.s, at: m.at, t });
      changed.push(`g:${t[0]}`);
    }
    this.notify(changed);
  }

  applyPositions(m: PnlAccountPositionsMessage) {
    if (!newer(m, this.positions.get(m.acc))) {
      this.stats.dropped++;
      return;
    }
    this.positions.set(m.acc, m);
    this.notify([`p:${m.acc}`]);
  }

  version(k: string) {
    return this.versions.get(k) ?? 0;
  }

  subscribe(k: string, fn: () => void) {
    let s = this.listeners.get(k);
    if (!s) this.listeners.set(k, (s = new Set()));
    s.add(fn);
    return () => void s!.delete(fn);
  }

  private notify(keys: string[]) {
    for (const k of keys) {
      this.versions.set(k, (this.versions.get(k) ?? 0) + 1);
      this.listeners.get(k)?.forEach((f) => f());
      this.listeners.get('*')?.forEach((f) => f());
    }
  }
}
