import { BROKER_INFO, type BrokerName } from '@ct/shared';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { useResource } from '../lib/hooks';
import type { DashboardSummary, Task } from '../lib/types';
import { fmtAgo, fmtTime, humanize } from '../lib/format';
import { TaskChart } from '../components/TaskChart';
import { DashboardMarket } from '../components/market/DashboardMarket';
import { PaperPnlPanel } from '../components/pnl/PaperPnlPanel';
import { Badge, Callout, ConnectionBadge, EmptyState, ErrorBanner, ExecutionBadge, Loading, ModeBadge, PageHeader, Panel, SideBadge, Stat, Table, TaskStatusBadge, Td, Th } from '../components/ui';

const PROBLEM = ['REJECTED', 'FAILED', 'UNKNOWN'];

export function DashboardPage() {
  const summary = useResource(() => api.get<DashboardSummary>('/dashboard/summary'), [], {
    topics: ['copy_task', 'copy_event', 'configuration.updated', 'account.updated', 'group.updated', 'kill_switch', 'alert'],
    intervalMs: 30_000,
  });
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const tasks = useResource(() => api.list<Task>('/copy-tasks', { from: today.toISOString(), pageSize: 200 }).then((r) => r.data), [], { topics: ['copy_task'] });

  if (summary.loading && !summary.data) return <Loading />;
  if (summary.error && !summary.data) return <ErrorBanner error={summary.error} />;
  const s = summary.data!;
  const t = s.today.tasks;
  const filled = t.FILLED ?? 0;
  const problems = PROBLEM.reduce((n, k) => n + (t[k] ?? 0), 0);
  const active = s.configurations.filter((c) => c.enabled);

  return (
    <>
      <PageHeader title="Dashboard" subtitle="Server-confirmed state of your copy engine. Updates arrive live; everything shown is read back from the database." />

      {s.killSwitch.active && (
        <Callout tone="danger" title="Kill switch is active" className="mb-4">
          No new copy orders are being placed. {s.killSwitch.reason && <>Reason: {s.killSwitch.reason}. </>}Activated {fmtAgo(s.killSwitch.at)}.
        </Callout>
      )}
      {!s.worker.healthy && (
        <Callout tone="danger" title="Copy worker is offline" className="mb-4">
          No heartbeat {s.worker.lastSeen ? `since ${fmtAgo(s.worker.lastSeen)}` : 'received'}. Master orders are not being copied. When it restarts, live configurations stay paused until you re-activate them, and master orders placed while it was down are not copied.
        </Callout>
      )}

      <DashboardMarket />

      <div className="mb-6">
        <PaperPnlPanel />
      </div>

      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Active configs" value={active.length} hint={`${s.configurations.length} total`} tone={active.length ? 'good' : 'default'} />
        <Stat label="Copy-eligible accounts" value={s.accountStats.copyEligible} hint={`${s.accountStats.children} child accounts`} />
        <Stat label="Disconnected" value={s.accountStats.disconnected} tone={s.accountStats.disconnected ? 'warn' : 'default'} hint="need reconnect" />
        <Stat label="Master events today" value={s.today.events} />
        <Stat label="Child orders filled" value={filled} tone="good" hint={`${s.today.pending} pending`} />
        <Stat label="Rejected / failed / unknown" value={problems} tone={problems ? 'bad' : 'default'} />
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <div className="space-y-4 xl:col-span-2">
          <Panel title="Copy configurations" actions={<Link to="/configurations" className="text-xs text-emerald-400 hover:underline">Manage</Link>} bodyClass="p-0">
            {s.configurations.length === 0 ? (
              <div className="p-4"><EmptyState title="No configurations yet" action={<Link to="/configurations" className="text-sm text-emerald-400">Create one</Link>}>A configuration connects your master account to the child accounts that should copy it.</EmptyState></div>
            ) : (
              <Table>
                <thead>
                  <tr><Th>Name</Th><Th>Mode</Th><Th>Status</Th><Th className="text-right">Recipients</Th><Th>Master</Th></tr>
                </thead>
                <tbody>
                  {s.configurations.map((c) => (
                    <tr key={c.id} className="hover:bg-ink-850">
                      <Td>
                        <Link to={`/configurations/${c.id}`} className="font-medium text-slate-100 hover:text-emerald-300">{c.name}</Link>
                        {c.warnings.length > 0 && <div className="text-[11px] text-amber-300">{c.warnings[0]}</div>}
                      </Td>
                      <Td><ModeBadge mode={c.tradingMode} /></Td>
                      <Td>
                        {c.enabled ? (
                          <span className="flex items-center gap-1.5"><Badge tone="green">Active</Badge><ExecutionBadge mode={c.executionMode} /></span>
                        ) : (
                          <span title={c.pausedReason ?? ''}><Badge>Paused</Badge>{c.pausedReason && <span className="ml-1.5 text-[11px] text-slate-500">{humanize(c.pausedReason)}</span>}</span>
                        )}
                      </Td>
                      <Td className="text-right tabular-nums"><span className="text-emerald-300">{c.eligibleCount}</span><span className="text-slate-500"> / {c.eligibleCount + c.excludedCount}</span></Td>
                      <Td className="text-xs">{c.masterAccount.displayName}</Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Panel>

          <Panel title="Child orders today" subtitle="Per 10 minutes (IST). Green = all copy tasks, red = rejected, failed, unknown or blocked.">
            {tasks.data && tasks.data.length > 0 ? <TaskChart tasks={tasks.data} /> : <div className="py-10 text-center text-sm text-slate-500">No copy activity today.</div>}
          </Panel>

          <Panel title="Recent copy activity" actions={<Link to="/activity" className="text-xs text-emerald-400 hover:underline">Full log</Link>} bodyClass="p-0">
            {s.recentActivity.length === 0 ? (
              <div className="p-4 text-sm text-slate-500">Nothing copied yet.</div>
            ) : (
              <Table>
                <thead>
                  <tr><Th>Time</Th><Th>Account</Th><Th>Order</Th><Th className="text-right">Qty</Th><Th>Status</Th></tr>
                </thead>
                <tbody>
                  {s.recentActivity.slice(0, 12).map((a) => (
                    <tr key={a.id}>
                      <Td className="whitespace-nowrap font-mono text-xs text-slate-400">{fmtTime(a.updatedAt)}</Td>
                      <Td><div className="text-sm">{a.account}</div><div className="text-[11px] text-slate-500">{a.configuration}</div></Td>
                      <Td className="whitespace-nowrap"><span className="text-xs text-slate-400">{a.action}</span> <SideBadge side={a.side} /> {a.symbol}</Td>
                      <Td className="text-right tabular-nums">{a.filled}/{a.quantity}</Td>
                      <Td><TaskStatusBadge status={a.status} />{a.error && <div className="max-w-[220px] truncate text-[11px] text-rose-300" title={a.error}>{a.error}</div>}</Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Panel>
        </div>

        <div className="space-y-4">
          <Panel title="Master accounts">
            {s.masters.length === 0 ? (
              <p className="text-sm text-slate-500">No master account. <Link className="text-emerald-400" to="/accounts">Add one</Link>.</p>
            ) : (
              <ul className="space-y-2">
                {s.masters.map((m) => (
                  <li key={m.id} className="flex items-center justify-between gap-2">
                    <div><div className="text-sm text-slate-200">{m.displayName}</div><div className="text-[11px] text-slate-500">{BROKER_INFO[m.broker as BrokerName]?.shortLabel ?? m.broker}</div></div>
                    <ConnectionBadge status={m.connectionStatus} />
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <Panel title="Open alerts" actions={<Link to="/alerts" className="text-xs text-emerald-400 hover:underline">All</Link>}>
            {s.alerts.length === 0 ? (
              <p className="text-sm text-slate-500">No open alerts.</p>
            ) : (
              <ul className="space-y-2">
                {s.alerts.slice(0, 6).map((a) => (
                  <li key={a.id} className="text-sm">
                    <Badge tone={a.severity === 'CRITICAL' ? 'red' : a.severity === 'WARNING' ? 'amber' : 'slate'}>{a.severity}</Badge>{' '}
                    <span className="text-slate-200">{a.message}</span>
                    <div className="text-[11px] text-slate-500">{fmtAgo(a.createdAt)}</div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <Panel title="Groups">
            <div className="mb-2 text-xs text-slate-400">{s.groupStats.enabled} of {s.groupStats.total} enabled</div>
            <ul className="space-y-1.5">
              {s.groupStats.groups.slice(0, 8).map((g) => (
                <li key={g.id} className="flex items-center justify-between text-sm">
                  <Link to={`/groups/${g.id}`} className="text-slate-200 hover:text-emerald-300">{g.name}</Link>
                  <span className="flex items-center gap-2 text-xs text-slate-500">{g.members} member{g.members === 1 ? '' : 's'} {!g.enabled && <Badge>Disabled</Badge>}</span>
                </li>
              ))}
            </ul>
          </Panel>

          <Panel title="Worker">
            {s.worker.workers.length === 0 ? (
              <p className="text-sm text-rose-300">No worker has reported in.</p>
            ) : (
              <ul className="space-y-1 text-xs">
                {s.worker.workers.map((w) => (
                  <li key={w.workerId} className="flex justify-between text-slate-400">
                    <span className="truncate font-mono">{w.workerId}</span>
                    <span className={Date.now() - new Date(w.lastSeen).getTime() > 30_000 ? 'text-slate-600' : 'text-emerald-300'}>{Date.now() - new Date(w.lastSeen).getTime() > 30_000 ? `stale · ${fmtAgo(w.lastSeen)}` : fmtAgo(w.lastSeen)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>
      </div>
    </>
  );
}
