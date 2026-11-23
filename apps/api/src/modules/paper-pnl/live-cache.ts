/**
 * Latest P&L pushed by the market-data worker (NOTIFY ct_pnl), kept in API memory so REST reads
 * between checkpoints are as fresh as the socket stream. Ordering: (epoch, seq) — anything older
 * than what we hold is dropped. Purely a read cache; paper_pnl_snapshots + fills remain the record.
 */
import type { PnlAccountPositionsMessage, PnlAccountTuple, PnlGroupTuple, PnlUserMessage } from '@ct/shared';

interface UserState {
  e: number;
  s: number;
  at: number;
  t: PnlUserMessage['t'];
  accounts: Map<string, PnlAccountTuple>;
  groups: Map<string, PnlGroupTuple>;
}

const newer = (a: { e: number; s: number }, b: { e: number; s: number } | undefined) => !b || a.e > b.e || (a.e === b.e && a.s >= b.s);

export class PnlLiveCache {
  private users = new Map<string, UserState>();
  private positions = new Map<string, PnlAccountPositionsMessage>();
  readonly stats = { messages: 0, dropped: 0 };

  apply(m: PnlUserMessage | PnlAccountPositionsMessage): boolean {
    this.stats.messages++;
    if ('k' in m && m.k === 'p') {
      if (!newer(m, this.positions.get(m.acc))) {
        this.stats.dropped++;
        return false;
      }
      this.positions.set(m.acc, m);
      return true;
    }
    const u = m as PnlUserMessage;
    const cur = this.users.get(u.u);
    if (!newer(u, cur)) {
      this.stats.dropped++;
      return false;
    }
    const continuing = cur && cur.e === u.e && cur.s === u.s && u.part && u.part[0] > 1;
    const st: UserState = continuing ? cur! : { e: u.e, s: u.s, at: u.at, t: u.t, accounts: new Map(cur?.accounts ?? []), groups: new Map() };
    for (const a of u.a) st.accounts.set(a[0], a);
    for (const g of u.g) st.groups.set(g[0], g);
    st.t = u.t;
    st.at = u.at;
    this.users.set(u.u, st);
    return true;
  }

  user(userId: string) {
    return this.users.get(userId);
  }

  account(userId: string, accountId: string): { tuple: PnlAccountTuple; at: number } | null {
    const u = this.users.get(userId);
    const t = u?.accounts.get(accountId);
    return t && u ? { tuple: t, at: u.at } : null;
  }

  accountPositions(accountId: string) {
    return this.positions.get(accountId) ?? null;
  }
}
