import { useState } from 'react';
import { api } from '../lib/api';
import { useAction, useDebounced, useResource } from '../lib/hooks';
import type { Alert, AuditLog } from '../lib/types';
import { fmtAgo, fmtTime } from '../lib/format';
import { Badge, Button, ErrorBanner, Input, Loading, PageHeader, Pager, Panel, Select, Table, Tabs, Td, Th, useToast } from '../components/ui';

export function AlertsPage() {
  const [tab, setTab] = useState<'alerts' | 'audit'>('alerts');
  return (
    <>
      <PageHeader title="Alerts & audit log" subtitle="Operational alerts from the worker and an immutable record of every change you or the system made." />
      <div className="mb-4"><Tabs value={tab} onChange={setTab} items={[{ value: 'alerts', label: 'Alerts' }, { value: 'audit', label: 'Audit log' }]} /></div>
      {tab === 'alerts' ? <AlertsTab /> : <AuditTab />}
    </>
  );
}

function AlertsTab() {
  const [open, setOpen] = useState(true);
  const toast = useToast();
  const alerts = useResource(() => api.get<Alert[]>('/alerts', { open }), [open], { topics: ['alert'] });
  const ack = useAction((id: string) => api.post(`/alerts/${id}/ack`));
  const ackAll = useAction(() => api.post<{ acknowledged: number }>('/alerts/ack-all'));
  return (
    <Panel
      bodyClass="p-0"
      actions={
        <>
          <Select className="h-8 w-36 py-1 text-xs" value={open ? 'open' : 'all'} onChange={(e) => setOpen(e.target.value === 'open')} aria-label="Alert filter">
            <option value="open">Open</option>
            <option value="all">All (incl. acknowledged)</option>
          </Select>
          <Button size="sm" disabled={!alerts.data?.some((a) => !a.acknowledgedAt)} loading={ackAll.pending} onClick={async () => { const r = await ackAll.run(); if (r) { toast('ok', `${r.acknowledged} alert(s) acknowledged`); void alerts.refresh(); } }}>Acknowledge all</Button>
        </>
      }
      title="Alerts"
    >
      <ErrorBanner error={alerts.error ?? ack.error} className="m-3" />
      {alerts.loading && !alerts.data ? <div className="px-4"><Loading /></div> : (alerts.data ?? []).length === 0 ? <p className="p-6 text-center text-sm text-slate-500">No alerts.</p> : (
        <Table>
          <thead><tr><Th>When</Th><Th>Severity</Th><Th>Message</Th><Th>Code</Th><Th></Th></tr></thead>
          <tbody>
            {alerts.data!.map((a) => (
              <tr key={a.id} className={a.acknowledgedAt ? 'opacity-60' : ''}>
                <Td className="whitespace-nowrap font-mono text-xs text-slate-400" >{fmtTime(a.createdAt, true)}<div className="font-sans text-[11px] text-slate-500">{fmtAgo(a.createdAt)}</div></Td>
                <Td><Badge tone={a.severity === 'CRITICAL' ? 'red' : a.severity === 'WARNING' ? 'amber' : 'slate'}>{a.severity}</Badge></Td>
                <Td className="max-w-xl">{a.message}</Td>
                <Td className="font-mono text-[11px] text-slate-500">{a.code}</Td>
                <Td className="text-right">{a.acknowledgedAt ? <span className="text-[11px] text-slate-500">acknowledged</span> : <Button size="sm" variant="ghost" onClick={async () => { if (await ack.run(a.id)) void alerts.refresh(); }}>Acknowledge</Button>}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Panel>
  );
}

function AuditTab() {
  const [page, setPage] = useState(1);
  const [action, setAction] = useState('');
  const [actor, setActor] = useState('');
  const a = useDebounced(action);
  const logs = useResource(() => api.list<AuditLog>('/audit-logs', { page, pageSize: 50, action: a || undefined, actor: actor || undefined }), [page, a, actor]);
  const [expanded, setExpanded] = useState<string | null>(null);
  return (
    <>
      <div className="mb-3 flex flex-wrap gap-2">
        <Input className="max-w-xs" placeholder="Action, e.g. configuration.activated_live" value={action} onChange={(e) => { setAction(e.target.value); setPage(1); }} aria-label="Filter by action" />
        <Select className="w-36" value={actor} onChange={(e) => { setActor(e.target.value); setPage(1); }} aria-label="Filter by actor">
          <option value="">Any actor</option>
          <option value="user">User</option>
          <option value="worker">Worker</option>
          <option value="system">System</option>
        </Select>
      </div>
      <Panel bodyClass="p-0">
        <ErrorBanner error={logs.error} className="m-3" />
        {logs.loading && !logs.data ? <div className="px-4"><Loading /></div> : (logs.data?.data.length ?? 0) === 0 ? <p className="p-6 text-center text-sm text-slate-500">No audit entries.</p> : (
          <Table>
            <thead><tr><Th>When</Th><Th>Actor</Th><Th>Action</Th><Th>Entity</Th><Th>Details</Th></tr></thead>
            <tbody>
              {logs.data!.data.map((l) => (
                <tr key={l.id} className="align-top">
                  <Td className="whitespace-nowrap font-mono text-xs text-slate-400">{fmtTime(l.createdAt, true)}</Td>
                  <Td><Badge tone={l.actor === 'user' ? 'blue' : 'slate'}>{l.actor}</Badge></Td>
                  <Td className="font-mono text-xs">{l.action}</Td>
                  <Td className="text-xs text-slate-400">{l.entityType ?? '—'}{l.entityId && <div className="font-mono text-[10px] text-slate-600">{l.entityId.slice(0, 8)}…</div>}</Td>
                  <Td className="max-w-md">
                    {l.sanitizedMetadata ? (
                      expanded === l.id ? (
                        <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded bg-ink-850 p-2 text-[11px] text-slate-300" onClick={() => setExpanded(null)}>{JSON.stringify(l.sanitizedMetadata, null, 2)}</pre>
                      ) : (
                        <button className="text-xs text-emerald-400 hover:underline" onClick={() => setExpanded(l.id)}>Show</button>
                      )
                    ) : '—'}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        {logs.data?.meta && <div className="px-4 pb-3"><Pager {...logs.data.meta} onPage={setPage} /></div>}
      </Panel>
    </>
  );
}
