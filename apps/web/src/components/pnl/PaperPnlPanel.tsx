import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { AccountPnlDto, GroupPnlDto, PnlRange, PnlSummaryDto, ValuationStatus } from '@ct/shared';
import { api } from '../../lib/api';
import { useResource } from '../../lib/hooks';
import { useRealtime } from '../../lib/realtime';
import { liveAccountRow, liveGroupRow, PnlLiveStore, totalsOf } from '../../lib/pnl-live';
import type { Account, Group } from '../../lib/types';
import { fmtDateTime, fmtPx, fmtSigned, fmtTime } from '../../lib/format';
import { Badge, Callout, ErrorBanner, Input, Panel, Select, Table, Tabs, Td, Th, cx } from '../ui';

/** The tab's single P&L live store, fed by the one Socket.IO connection. */
export const pnlLive = new PnlLiveStore();

/** Mount once inside RealtimeProvider: wires `pnl:*` socket events into the store. */
export function PnlLiveBridge() {
  const { socket, connected } = useRealtime();
  useEffect(() => {
    if (!socket) return;
    const u = (m: Parameters<PnlLiveStore['applyUser']>[0]) => pnlLive.applyUser(m);
    const p = (m: Parameters<PnlLiveStore['applyPositions']>[0]) => pnlLive.applyPositions(m);
    socket.on('pnl:update', u);
    socket.on('pnl:positions', p);
    return () => {
      socket.off('pnl:update', u);
      socket.off('pnl:positions', p);
    };
  }, [socket]);
  useEffect(() => pnlLive.setSocket(socket && connected ? socket : null), [socket, connected]);
  return null;
}

const STATUS: Record<ValuationStatus, { tone: 'green' | 'slate' | 'amber' | 'red'; label: string; help: string }> = {
  LIVE: { tone: 'green', label: 'Live', help: 'Every open position is valued from a live quote' },
  CLOSE: { tone: 'slate', label: 'Market closed', help: 'Valued at the last traded / closing price — correct, but not live' },
  STALE: { tone: 'amber', label: 'Stale', help: 'At least one quote stopped updating — showing the last valuation' },
  PARTIAL: { tone: 'amber', label: 'Partially priced', help: 'At least one open position has no price yet; unrealized excludes it' },
  FLAT: { tone: 'slate', label: 'No open positions', help: 'Nothing to mark to market' },
};

export function ValuationBadge({ status, connected = true }: { status: ValuationStatus; connected?: boolean }) {
  const s = !connected && status === 'LIVE' ? { tone: 'amber' as const, label: 'Disconnected', help: 'Live connection lost — showing the last valuation received' } : STATUS[status];
  return <Badge tone={s.tone} title={s.help}>{s.label}</Badge>;
}

const tone = (n: number) => (n > 0 ? 'text-emerald-400' : n < 0 ? 'text-rose-400' : 'text-slate-300');
const Money = ({ v, className }: { v: string; className?: string }) => <span className={cx('tabular-nums', tone(Number(v)), className)}>{fmtSigned(Number(v))}</span>;

/** Re-render when any of `keys` changes in the live store (throttled). */
function usePnlKeys(keys: string[], throttleMs = 0) {
  const [, setN] = useState(0);
  const sig = keys.join(',');
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | null = null;
    const kick = () => {
      if (!throttleMs) return setN((n) => n + 1);
      if (t) return;
      t = setTimeout(() => {
        t = null;
        setN((n) => n + 1);
      }, throttleMs);
    };
    const offs = keys.map((k) => pnlLive.subscribe(k, kick));
    return () => {
      offs.forEach((o) => o());
      if (t) clearTimeout(t);
    };
  }, [sig, throttleMs]); // eslint-disable-line react-hooks/exhaustive-deps
}

const liveFor = (row: AccountPnlDto, todayIncluded: boolean) => {
  const l = pnlLive.accounts.get(row.accountId);
  return l && (!row.computedAt || l.at >= Date.parse(row.computedAt)) ? liveAccountRow(row, l.t, todayIncluded) : row;
};

/** One account row: subscribes to its own account only. */
const AccountRowView = memo(function AccountRowView({ row, todayIncluded, connected }: { row: AccountPnlDto; todayIncluded: boolean; connected: boolean }) {
  useSyncExternalStore(
    (fn) => pnlLive.subscribe(`a:${row.accountId}`, fn),
    () => pnlLive.version(`a:${row.accountId}`),
  );
  const r = liveFor(row, todayIncluded);
  return (
    <tr className="border-b border-ink-800">
      <Td>
        <div className="font-medium text-white">{r.displayName}</div>
        <div className="text-[11px] text-slate-500">{r.broker}</div>
      </Td>
      <Td className="text-right"><Money v={r.realized} /></Td>
      <Td className="text-right"><Money v={r.unrealized} /></Td>
      <Td className="text-right text-slate-400 tabular-nums">{fmtPx(Number(r.charges))}</Td>
      <Td className="text-right font-semibold"><Money v={r.net} /></Td>
      <Td className="text-right tabular-nums text-slate-300">{r.openPositions}</Td>
      <Td>
        <div className="flex flex-col items-end gap-0.5">
          <ValuationBadge status={r.status} connected={connected} />
          <span className="text-[10px] text-slate-500">{r.quoteAsOf ? `prices ${fmtTime(r.quoteAsOf)}` : r.computedAt ? `as of ${fmtTime(r.computedAt)}` : '—'}</span>
        </div>
      </Td>
    </tr>
  );
});

const GroupRowView = memo(function GroupRowView({ row, todayIncluded, connected }: { row: GroupPnlDto; todayIncluded: boolean; connected: boolean }) {
  useSyncExternalStore(
    (fn) => pnlLive.subscribe(`g:${row.groupId}`, fn),
    () => pnlLive.version(`g:${row.groupId}`),
  );
  const l = pnlLive.groups.get(row.groupId);
  const r = liveGroupRow(row, l?.t, todayIncluded);
  return (
    <tr className="border-b border-ink-800">
      <Td>
        <div className="font-medium text-white">{r.name}</div>
        <div className="text-[11px] text-slate-500">{r.memberCount} account{r.memberCount === 1 ? '' : 's'}</div>
      </Td>
      <Td className="text-right"><Money v={r.realized} /></Td>
      <Td className="text-right"><Money v={r.unrealized} /></Td>
      <Td className="text-right font-semibold"><Money v={r.net} /></Td>
      <Td className="text-right tabular-nums text-slate-300">{r.openPositions}</Td>
      <Td className="text-right"><ValuationBadge status={r.status} connected={connected} /></Td>
    </tr>
  );
});

/** Positions of one account (joins the authorized pnl:account:<id> room while shown). */
function AccountPositions({ accountId, connected }: { accountId: string; connected: boolean }) {
  useEffect(() => pnlLive.want('account', accountId), [accountId]);
  const rest = useResource(() => api.get<{ source: string; at: string | null; positions: Array<{ key: string; symbol: string; quantity: number; avgPrice: string; ltp: number | null; unrealized: string | null; quoteFreshness: string; ltpAt: string | null }> }>(`/paper/pnl/accounts/${accountId}/positions`), [accountId], { topics: ['resync'] });
  useSyncExternalStore(
    (fn) => pnlLive.subscribe(`p:${accountId}`, fn),
    () => pnlLive.version(`p:${accountId}`),
  );
  const live = pnlLive.positions.get(accountId);
  const useLive = live && (!rest.data?.at || live.at >= Date.parse(rest.data.at));
  const rows = useLive
    ? live!.p.map(([key, symbol, quantity, avgPrice, ltp, unrealized, quoteFreshness, ltpAt]) => ({ key, symbol, quantity, avgPrice, ltp, unrealized, quoteFreshness, ltpAt: ltpAt ? new Date(ltpAt).toISOString() : null }))
    : (rest.data?.positions ?? []);
  if (!rows.length) return <div className="px-4 py-3 text-sm text-slate-500">No open paper positions in this account.</div>;
  return (
    <Table>
      <thead>
        <tr>
          <Th>Symbol</Th>
          <Th className="text-right">Qty</Th>
          <Th className="text-right">Avg</Th>
          <Th className="text-right">LTP</Th>
          <Th className="text-right">Unrealized</Th>
          <Th className="text-right">Price</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((p) => (
          <tr key={p.key} className="border-b border-ink-800">
            <Td className="font-mono text-xs text-white">{p.symbol}</Td>
            <Td className={cx('text-right tabular-nums', p.quantity < 0 ? 'text-rose-300' : 'text-slate-200')}>{p.quantity}</Td>
            <Td className="text-right tabular-nums text-slate-300">{fmtPx(Number(p.avgPrice))}</Td>
            <Td className="text-right tabular-nums text-slate-200">{fmtPx(p.ltp)}</Td>
            <Td className="text-right">{p.unrealized == null ? <span className="text-xs text-slate-500">unpriced</span> : <Money v={p.unrealized} />}</Td>
            <Td className="text-right">
              <Badge tone={p.quoteFreshness === 'LIVE' && connected ? 'green' : p.quoteFreshness === 'STALE' || (p.quoteFreshness === 'LIVE' && !connected) ? 'amber' : 'slate'} title={p.ltpAt ? `Quote received ${fmtDateTime(p.ltpAt)} IST` : 'No quote yet'}>
                {p.quoteFreshness === 'LIVE' && !connected ? 'Stale' : p.quoteFreshness === 'CACHED' ? 'Close' : p.quoteFreshness.charAt(0) + p.quoteFreshness.slice(1).toLowerCase()}
                {p.ltpAt && <span className="font-normal opacity-70"> · {fmtTime(p.ltpAt)}</span>}
              </Badge>
            </Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

function Totals({ rows, todayIncluded, summary, connected }: { rows: AccountPnlDto[]; todayIncluded: boolean; summary: PnlSummaryDto; connected: boolean }) {
  usePnlKeys(rows.map((r) => `a:${r.accountId}`), 300);
  const t = rows.length ? totalsOf(rows.map((r) => liveFor(r, todayIncluded))) : summary.totals;
  const Cell = ({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) => (
    <div className="rounded-lg border border-ink-700 bg-ink-900 px-3 py-2">
      <div className="text-[11px] uppercase tracking-wider text-slate-500">{label}</div>
      <div className="mt-0.5 text-lg font-semibold">{children}</div>
      {hint && <div className="text-[10px] text-slate-500">{hint}</div>}
    </div>
  );
  return (
    <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
      <Cell label="Net P&L"><Money v={t.net} /></Cell>
      <Cell label="Realized" hint={`${summary.range.from} → ${summary.range.to}`}><Money v={t.realized} /></Cell>
      <Cell label="Unrealized" hint={summary.totals.quoteAsOf ? `prices as of ${fmtTime(summary.totals.quoteAsOf)}` : 'open positions now'}><Money v={t.unrealized} /></Cell>
      <Cell label="Charges (est.)"><span className="tabular-nums text-slate-300">{fmtPx(Number(t.charges))}</span></Cell>
      <Cell label="Status" hint={`${t.accounts} account${t.accounts === 1 ? '' : 's'} · ${t.openPositions} open`}><ValuationBadge status={t.status} connected={connected} /></Cell>
    </div>
  );
}

const RANGES: Array<{ value: PnlRange; label: string }> = [
  { value: 'today', label: 'Today' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: 'custom', label: 'Custom' },
];

/**
 * Paper P&L with filters (all / one account / one group × today / 7d / 30d / custom).
 * Changing a filter re-reads the server read-model only — it never touches market-data
 * subscriptions, and valuation continues on the server whether or not this panel is open.
 */
export function PaperPnlPanel() {
  const { connected } = useRealtime();
  const [scope, setScope] = useState('all');
  const [range, setRange] = useState<PnlRange>('today');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const accounts = useResource(() => api.get<Account[]>('/accounts'), [], { topics: ['account.updated'] });
  const groups = useResource(() => api.get<Group[]>('/groups'), [], { topics: ['group.updated'] });

  const [kind, id] = scope.split(':') as ['all' | 'account' | 'group', string | undefined];
  const params = useMemo(
    () => ({ scope: kind, ...(kind === 'account' ? { accountId: id } : kind === 'group' ? { groupId: id } : {}), range, ...(range === 'custom' ? { from: from || undefined, to: to || undefined } : {}) }),
    [kind, id, range, from, to],
  );
  const ready = range !== 'custom' || !!from;
  const data = useResource(
    () => Promise.all([api.get<PnlSummaryDto>('/paper/pnl/summary', params), api.get<AccountPnlDto[]>('/paper/pnl/accounts', params), api.get<GroupPnlDto[]>('/paper/pnl/groups', params)]),
    [JSON.stringify(params)],
    { topics: ['resync', 'account.updated', 'group.updated'], enabled: ready },
  );
  const [summary, rows = [], groupRows = []] = data.data ?? [];
  const todayIncluded = !!summary?.range.todayIncluded;

  // A live update for an in-scope account that the REST read didn't include (first fill) → re-read once.
  const known = useRef(new Set<string>());
  known.current = new Set(rows.map((r) => r.accountId));
  useEffect(
    () =>
      pnlLive.subscribe('u', () => {
        for (const accId of pnlLive.accounts.keys()) {
          if (known.current.has(accId)) continue;
          if (kind === 'account' && accId !== id) continue;
          if (kind === 'group') continue; // membership unknown client-side; group re-reads on group.updated
          void data.refresh();
          break;
        }
      }),
    [kind, id], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const visibleGroups = kind === 'group' ? groupRows : groupRows.filter((g) => g.memberCount > 0);

  return (
    <Panel
      title={<span className="flex items-center gap-2">Paper P&L <Badge tone="violet" title="Simulated fills only — live-broker P&L is never mixed in">Paper</Badge></span>}
      subtitle="Valued on the server from paper fills; keeps running with the browser closed."
      bodyClass="p-0"
    >
      <div className="flex flex-wrap items-end gap-2 border-b border-ink-800 px-4 py-3">
        <Select value={scope} onChange={(e) => setScope(e.target.value)} aria-label="P&L scope" className="w-60">
          <option value="all">All accounts</option>
          {(accounts.data ?? []).length > 0 && (
            <optgroup label="Account">
              {accounts.data!.map((a) => (
                <option key={a.id} value={`account:${a.id}`}>
                  {a.displayName}
                </option>
              ))}
            </optgroup>
          )}
          {(groups.data ?? []).length > 0 && (
            <optgroup label="Group">
              {groups.data!.map((g) => (
                <option key={g.id} value={`group:${g.id}`}>
                  {g.name}
                </option>
              ))}
            </optgroup>
          )}
        </Select>
        <Tabs value={range} onChange={setRange} items={RANGES} />
        {range === 'custom' && (
          <>
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From date" className="w-40" />
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} aria-label="To date" className="w-40" />
          </>
        )}
        {summary && <span className="ml-auto text-[11px] text-slate-500">Valuation as of {summary.totals.computedAt ? fmtTime(summary.totals.computedAt) : '—'}</span>}
      </div>
      <div className="space-y-3 p-4">
        <ErrorBanner error={data.error} />
        {!ready && <div className="text-sm text-slate-500">Choose a start date for the custom range.</div>}
        {summary?.engineOffline && (
          <Callout tone="warn" title="Valuation engine offline">
            The market-data worker is not running, so P&L is not being re-valued. Showing the last saved valuation{summary.engineHeartbeatAt ? ` (worker last seen ${fmtDateTime(summary.engineHeartbeatAt)} IST)` : ''}.
          </Callout>
        )}
        {!connected && summary && !summary.engineOffline && <Callout tone="warn">Live connection lost — figures are the last ones received and will refresh when the connection returns.</Callout>}
        {summary && <Totals rows={rows} todayIncluded={todayIncluded} summary={summary} connected={connected} />}
        {data.loading && !data.data && ready && <div className="text-sm text-slate-500">Loading P&L…</div>}
      </div>
      {summary && (
        <>
          <div className="border-t border-ink-800">
            {rows.length === 0 ? (
              <div className="px-4 py-3 text-sm text-slate-500">No paper fills in this selection.</div>
            ) : (
              <Table>
                <thead>
                  <tr>
                    <Th>Account</Th>
                    <Th className="text-right">Realized</Th>
                    <Th className="text-right">Unrealized</Th>
                    <Th className="text-right">Charges</Th>
                    <Th className="text-right">Net</Th>
                    <Th className="text-right">Open</Th>
                    <Th className="text-right">Valuation</Th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <AccountRowView key={r.accountId} row={r} todayIncluded={todayIncluded} connected={connected} />
                  ))}
                </tbody>
              </Table>
            )}
          </div>
          {kind === 'account' && id && (
            <div className="border-t border-ink-800">
              <div className="px-4 pt-3 text-[11px] font-semibold uppercase tracking-wider text-slate-400">Open positions</div>
              <AccountPositions accountId={id} connected={connected} />
            </div>
          )}
          {kind !== 'account' && visibleGroups.length > 0 && (
            <div className="border-t border-ink-800">
              <div className="px-4 pt-3 text-[11px] font-semibold uppercase tracking-wider text-slate-400">By group <span className="font-normal normal-case text-slate-500">— an account in several groups appears in each group, but is counted once in the totals above</span></div>
              <Table>
                <thead>
                  <tr>
                    <Th>Group</Th>
                    <Th className="text-right">Realized</Th>
                    <Th className="text-right">Unrealized</Th>
                    <Th className="text-right">Net</Th>
                    <Th className="text-right">Open</Th>
                    <Th className="text-right">Valuation</Th>
                  </tr>
                </thead>
                <tbody>
                  {visibleGroups.map((g) => (
                    <GroupRowView key={g.groupId} row={g} todayIncluded={todayIncluded} connected={connected} />
                  ))}
                </tbody>
              </Table>
            </div>
          )}
          <div className="border-t border-ink-800 px-4 py-2 text-[11px] text-slate-500">{summary.notes.join(' ')}</div>
        </>
      )}
    </Panel>
  );
}
