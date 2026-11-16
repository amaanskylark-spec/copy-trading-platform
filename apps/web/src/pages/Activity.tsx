import { useState } from 'react';
import { TASK_STATUSES, TASK_STATUS_LABEL } from '@ct/shared';
import { api } from '../lib/api';
import { useDebounced, useResource } from '../lib/hooks';
import type { Account, Configuration, CopyEvent, Group, Order, PositionsBlock, Task, TaskDetail } from '../lib/types';
import { fmtNum, fmtPrice, fmtTime, humanize, RULE_SOURCE_LABEL, ruleLabel } from '../lib/format';
import { Badge, Button, Callout, ErrorBanner, Field, Input, Loading, Modal, PageHeader, Pager, Panel, Select, SideBadge, Table, Tabs, TaskStatusBadge, Td, Th } from '../components/ui';

type TabKey = 'tasks' | 'events' | 'orders' | 'positions';

export function ActivityPage({ initialTab = 'tasks' }: { initialTab?: TabKey }) {
  const [tab, setTab] = useState<TabKey>(initialTab);
  return (
    <>
      <PageHeader title="Orders & copy log" subtitle="Every master event, every child copy task and its full state history. Nothing here is computed in the browser." />
      <div className="mb-4">
        <Tabs value={tab} onChange={setTab} items={[{ value: 'tasks', label: 'Child copy tasks' }, { value: 'events', label: 'Master events' }, { value: 'orders', label: 'Orders' }, { value: 'positions', label: 'Positions' }]} />
      </div>
      {tab === 'tasks' && <TasksTab />}
      {tab === 'events' && <EventsTab />}
      {tab === 'orders' && <OrdersTab />}
      {tab === 'positions' && <PositionsTab />}
    </>
  );
}

function todayISODate() {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

function TasksTab() {
  const [f, setF] = useState({ from: todayISODate(), to: '', symbol: '', accountId: '', groupId: '', status: '', configurationId: '' });
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(null);
  const symbol = useDebounced(f.symbol);
  const accounts = useResource(() => api.get<Account[]>('/accounts'), []);
  const groups = useResource(() => api.get<Group[]>('/groups'), []);
  const configs = useResource(() => api.get<Configuration[]>('/copy-configurations'), []);
  const params = {
    page,
    pageSize: 50,
    from: f.from ? new Date(f.from + 'T00:00:00').toISOString() : undefined,
    to: f.to ? new Date(f.to + 'T23:59:59.999').toISOString() : undefined,
    symbol: symbol || undefined,
    accountId: f.accountId || undefined,
    groupId: f.groupId || undefined,
    status: f.status || undefined,
    configurationId: f.configurationId || undefined,
  };
  const tasks = useResource(() => api.list<Task>('/copy-tasks', params), [JSON.stringify(params)], { topics: ['copy_task'] });
  const set = (k: keyof typeof f, v: string) => { setF({ ...f, [k]: v }); setPage(1); };

  return (
    <>
      <div className="mb-4 grid grid-cols-2 gap-2 md:grid-cols-4 xl:grid-cols-7">
        <Field label="From"><Input type="date" value={f.from} onChange={(e) => set('from', e.target.value)} /></Field>
        <Field label="To"><Input type="date" value={f.to} onChange={(e) => set('to', e.target.value)} /></Field>
        <Field label="Symbol"><Input value={f.symbol} placeholder="Any" onChange={(e) => set('symbol', e.target.value.toUpperCase())} /></Field>
        <Field label="Account">
          <Select value={f.accountId} onChange={(e) => set('accountId', e.target.value)}>
            <option value="">All</option>
            {(accounts.data ?? []).filter((a) => a.accountRole === 'CHILD').map((a) => <option key={a.id} value={a.id}>{a.displayName}</option>)}
          </Select>
        </Field>
        <Field label="Group">
          <Select value={f.groupId} onChange={(e) => set('groupId', e.target.value)}>
            <option value="">All</option>
            {(groups.data ?? []).map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          </Select>
        </Field>
        <Field label="Status">
          <Select value={f.status} onChange={(e) => set('status', e.target.value)}>
            <option value="">All</option>
            {TASK_STATUSES.map((s) => <option key={s} value={s}>{TASK_STATUS_LABEL[s] ?? s}</option>)}
          </Select>
        </Field>
        <Field label="Configuration">
          <Select value={f.configurationId} onChange={(e) => set('configurationId', e.target.value)}>
            <option value="">All</option>
            {(configs.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </Field>
      </div>
      <Panel bodyClass="p-0">
        <ErrorBanner error={tasks.error} className="m-3" />
        {tasks.loading && !tasks.data ? <div className="px-4"><Loading /></div> : (tasks.data?.data.length ?? 0) === 0 ? (
          <p className="p-6 text-center text-sm text-slate-500">No copy tasks match these filters.</p>
        ) : (
          <Table>
            <thead>
              <tr><Th>Created</Th><Th>Child account</Th><Th>Order</Th><Th className="text-right">Master qty</Th><Th>Rule</Th><Th className="text-right">Child qty</Th><Th className="text-right">Filled</Th><Th>Status</Th><Th className="text-right">Latency</Th></tr>
            </thead>
            <tbody>
              {tasks.data!.data.map((t) => (
                <tr key={t.id} className="cursor-pointer hover:bg-ink-850" onClick={() => setOpenId(t.id)}>
                  <Td className="whitespace-nowrap font-mono text-xs text-slate-400">{fmtTime(t.createdAt, true)}</Td>
                  <Td><div>{t.account.displayName}</div><div className="text-[11px] text-slate-500">{t.configuration.name}{t.group && ` · ${t.group}`}</div></Td>
                  <Td className="whitespace-nowrap"><span className="text-xs text-slate-400">{t.action}</span> <SideBadge side={t.side} /> {t.symbol} <span className="text-[11px] text-slate-500">{t.exchange}</span></Td>
                  <Td className="text-right tabular-nums">{t.masterQuantity ?? '—'}</Td>
                  <Td className="text-xs">{ruleLabel(t.rule)}</Td>
                  <Td className="text-right tabular-nums font-medium">{t.requestedQuantity}</Td>
                  <Td className="text-right tabular-nums">{t.filledQuantity}{t.averageFillPrice ? <div className="text-[11px] text-slate-500">@ {fmtNum(t.averageFillPrice)}</div> : null}</Td>
                  <Td><TaskStatusBadge status={t.status} />{t.lastErrorMessage && <div className="max-w-[220px] truncate text-[11px] text-rose-300" title={t.lastErrorMessage}>{t.lastErrorMessage}</div>}</Td>
                  <Td className="text-right text-xs tabular-nums text-slate-400">{t.latencyMs != null ? `${t.latencyMs} ms` : '—'}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        {tasks.data?.meta && <div className="px-4 pb-3"><Pager {...tasks.data.meta} onPage={setPage} /></div>}
      </Panel>
      <TaskDrawer id={openId} onClose={() => setOpenId(null)} />
    </>
  );
}

function TaskDrawer({ id, onClose }: { id: string | null; onClose: () => void }) {
  const t = useResource(() => api.get<TaskDetail & Record<string, unknown>>(`/copy-tasks/${id}`), [id], { enabled: !!id, topics: ['copy_task'] });
  const d = t.data;
  const res = d?.resolution as { rule?: Task['rule']; calculatedQuantity?: number; via?: Array<{ kind: string; groupName?: string }>; primaryGroupName?: string } | undefined;
  return (
    <Modal open={!!id} onClose={onClose} size="lg" title="Copy task details">
      {t.loading && !d ? <Loading /> : t.error ? <ErrorBanner error={t.error} /> : d && (
        <div className="space-y-4 text-sm">
          <div className="flex flex-wrap items-center gap-2"><TaskStatusBadge status={d.status} /><Badge>{d.action}</Badge><span className="text-slate-300">{d.childAccount?.displayName}</span></div>
          {d.status === 'UNKNOWN' && <Callout tone="warn">The broker response was ambiguous. This order is <b>never</b> resent blindly — the reconciler checks the broker order book (by order tag) and resolves it.</Callout>}
          {d.lastErrorMessage && <Callout tone="danger" title={d.lastErrorCode ?? 'Error'}>{d.lastErrorMessage}</Callout>}
          <dl className="grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-3">
            <Def k="Child quantity" v={d.requestedQuantity} />
            <Def k="Filled" v={d.filledQuantity} />
            <Def k="Attempts" v={d.attemptCount} />
            <Def k="Broker order ID" v={<span className="font-mono text-xs">{d.brokerOrderId ?? '—'}</span>} />
            <Def k="Order tag" v={<span className="font-mono text-xs">{d.orderTag}</span>} />
            <Def k="Created" v={fmtTime(d.createdAt, true)} />
            {res?.rule && <Def k="Quantity rule" v={<>{ruleLabel(res.rule)} <span className="text-[11px] text-slate-500">({RULE_SOURCE_LABEL[res.rule.source] ?? res.rule.source})</span></>} />}
            {res?.primaryGroupName && <Def k="Rule from group" v={res.primaryGroupName} />}
            {res?.via && <Def k="Included via" v={res.via.map((v) => (v.kind === 'GROUP' ? v.groupName : v.kind === 'ACCOUNT' ? 'direct selection' : 'all enabled')).join(', ')} />}
          </dl>
          {d.request && Object.keys(d.request).length > 0 && (
            <div>
              <div className="mb-1 text-xs font-semibold uppercase tracking-wider text-slate-500">Order sent</div>
              <div className="grid grid-cols-2 gap-2 rounded-lg bg-ink-850 p-3 font-mono text-xs sm:grid-cols-4">
                {Object.entries(d.request).filter(([, v]) => v !== null && typeof v !== 'object').map(([k, v]) => (
                  <div key={k}><span className="text-slate-500">{k}</span> <span className="text-slate-200">{String(v)}</span></div>
                ))}
              </div>
            </div>
          )}
          <div>
            <div className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-500">State history</div>
            <ol className="relative space-y-3 border-l border-ink-600 pl-4">
              {d.transitions.map((x) => (
                <li key={x.id}>
                  <span className="absolute -left-[5px] mt-1.5 h-2.5 w-2.5 rounded-full border border-ink-500 bg-ink-700" />
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs text-slate-400">{fmtTime(x.createdAt, true)}</span>
                    {x.fromStatus && <><span className="text-xs text-slate-500">{TASK_STATUS_LABEL[x.fromStatus] ?? x.fromStatus}</span><span className="text-slate-600">→</span></>}
                    <TaskStatusBadge status={x.toStatus} />
                  </div>
                  {x.reason && <div className="mt-0.5 text-xs text-slate-400">{x.reason}</div>}
                </li>
              ))}
            </ol>
          </div>
        </div>
      )}
    </Modal>
  );
}

const Def = ({ k, v }: { k: string; v: React.ReactNode }) => (
  <div><dt className="text-[11px] uppercase tracking-wider text-slate-500">{k}</dt><dd className="text-slate-200">{v}</dd></div>
);

function EventsTab() {
  const [page, setPage] = useState(1);
  const events = useResource(() => api.list<CopyEvent>('/copy-events', { page, pageSize: 50 }), [page], { topics: ['copy_event', 'copy_task'] });
  return (
    <Panel bodyClass="p-0" subtitle="Each master order change is stored once (deduplicated) with the configuration version and mode in force when it was accepted.">
      <ErrorBanner error={events.error} className="m-3" />
      {events.loading && !events.data ? <div className="px-4"><Loading /></div> : (events.data?.data.length ?? 0) === 0 ? <p className="p-6 text-center text-sm text-slate-500">No master events yet.</p> : (
        <Table>
          <thead><tr><Th>Received</Th><Th>Configuration</Th><Th>Event</Th><Th className="text-right">Qty</Th><Th className="text-right">Price</Th><Th>Mode at accept</Th><Th>Decision</Th><Th>Child tasks</Th></tr></thead>
          <tbody>
            {events.data!.data.map((e) => (
              <tr key={e.id}>
                <Td className="whitespace-nowrap font-mono text-xs text-slate-400">{fmtTime(e.receivedAt, true)}</Td>
                <Td>{e.configurationName}<div className="text-[11px] text-slate-500">v{e.configVersion ?? '—'}</div></Td>
                <Td className="whitespace-nowrap"><Badge>{e.eventType}</Badge> <SideBadge side={e.side} /> {e.symbol} <span className="text-[11px] text-slate-500">{e.orderType}</span></Td>
                <Td className="text-right tabular-nums">{e.quantity}</Td>
                <Td className="text-right tabular-nums">{fmtPrice(e.price)}</Td>
                <Td className="text-xs">{e.tradingModeAtAccept ? <>{humanize(e.tradingModeAtAccept)} · {e.executionModeAtAccept}</> : '—'}</Td>
                <Td className="text-xs">{e.status === 'PROCESSED' ? <span className="text-slate-300">{humanize(e.decision ?? 'processed')}</span> : <Badge tone={e.status === 'FAILED' ? 'red' : 'slate'}>{e.status}</Badge>}</Td>
                <Td><div className="flex flex-wrap gap-1">{Object.entries(e.taskCounts).map(([s, n]) => <span key={s} className="text-[11px] text-slate-400">{TASK_STATUS_LABEL[s] ?? s}: <b className="text-slate-200">{n}</b></span>)}</div></Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {events.data?.meta && <div className="px-4 pb-3"><Pager {...events.data.meta} onPage={setPage} /></div>}
    </Panel>
  );
}

function OrdersTab() {
  const [page, setPage] = useState(1);
  const [which, setWhich] = useState<'' | 'true' | 'false'>('');
  const orders = useResource(() => api.list<Order>('/orders', { page, pageSize: 50, isMaster: which || undefined }), [page, which], { topics: ['copy_task', 'master.order'] });
  return (
    <>
      <div className="mb-3 w-48">
        <Select value={which} onChange={(e) => { setWhich(e.target.value as typeof which); setPage(1); }} aria-label="Order source">
          <option value="">Master and child</option>
          <option value="true">Master orders</option>
          <option value="false">Child orders</option>
        </Select>
      </div>
      <Panel bodyClass="p-0">
        <ErrorBanner error={orders.error} className="m-3" />
        {orders.loading && !orders.data ? <div className="px-4"><Loading /></div> : (orders.data?.data.length ?? 0) === 0 ? <p className="p-6 text-center text-sm text-slate-500">No orders recorded.</p> : (
          <Table>
            <thead><tr><Th>Updated</Th><Th>Account</Th><Th>Order</Th><Th className="text-right">Qty</Th><Th className="text-right">Price</Th><Th className="text-right">Filled</Th><Th>Status</Th><Th>Broker ID</Th></tr></thead>
            <tbody>
              {orders.data!.data.map((o) => (
                <tr key={o.id}>
                  <Td className="whitespace-nowrap font-mono text-xs text-slate-400">{fmtTime(o.updatedAt, true)}</Td>
                  <Td>{o.account.displayName} <span className="ml-1">{o.isMaster ? <Badge tone="violet">Master</Badge> : <Badge>Child</Badge>}</span> {o.isPaper && <Badge tone="amber">Paper</Badge>}</Td>
                  <Td className="whitespace-nowrap"><SideBadge side={o.side} /> {o.symbol} <span className="text-[11px] text-slate-500">{o.orderType} · {o.productType}</span></Td>
                  <Td className="text-right tabular-nums">{o.requestedQuantity}</Td>
                  <Td className="text-right tabular-nums">{fmtPrice(o.price)}</Td>
                  <Td className="text-right tabular-nums">{o.filledQuantity}{o.averageFillPrice ? <div className="text-[11px] text-slate-500">@ {fmtNum(o.averageFillPrice)}</div> : null}</Td>
                  <Td><span className="text-xs">{humanize(o.status)}</span>{o.rejectionReason && <div className="max-w-[200px] truncate text-[11px] text-rose-300" title={o.rejectionReason}>{o.rejectionReason}</div>}</Td>
                  <Td className="font-mono text-[11px] text-slate-400">{o.brokerOrderId}{o.masterOrderReference && <div className="text-slate-500">↳ master {o.masterOrderReference}</div>}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        {orders.data?.meta && <div className="px-4 pb-3"><Pager {...orders.data.meta} onPage={setPage} /></div>}
      </Panel>
    </>
  );
}

function PositionsTab() {
  const pos = useResource(() => api.get<PositionsBlock[]>('/positions'), [], { topics: ['copy_task'] });
  return (
    <>
      <div className="mb-3 flex items-center justify-between">
        <p className="text-xs text-slate-400">Read live from each broker (or the paper simulator). This app never closes positions automatically.</p>
        <Button size="sm" variant="ghost" onClick={() => void pos.refresh()}>Refresh</Button>
      </div>
      {pos.loading && !pos.data ? <Loading /> : pos.error ? <ErrorBanner error={pos.error} /> : (
        <div className="grid gap-4 lg:grid-cols-2">
          {pos.data!.map((b) => (
            <Panel key={b.accountId} title={<span className="flex items-center gap-2">{b.displayName} {b.accountRole === 'MASTER' ? <Badge tone="violet">Master</Badge> : <Badge>Child</Badge>}</span>} bodyClass="p-0">
              {b.error ? <p className="p-4 text-sm text-rose-300">{b.error}</p> : b.positions.length === 0 ? <p className="p-4 text-sm text-slate-500">No open positions.</p> : (
                <Table>
                  <thead><tr><Th>Symbol</Th><Th>Product</Th><Th className="text-right">Net qty</Th><Th className="text-right">Avg price</Th></tr></thead>
                  <tbody>
                    {b.positions.map((p, i) => (
                      <tr key={i}>
                        <Td>{p.symbol} <span className="text-[11px] text-slate-500">{p.exchange}</span></Td>
                        <Td className="text-xs">{p.productType ?? '—'}</Td>
                        <Td className={`text-right tabular-nums ${p.netQuantity > 0 ? 'text-emerald-300' : p.netQuantity < 0 ? 'text-rose-300' : ''}`}>{p.netQuantity}</Td>
                        <Td className="text-right tabular-nums">{fmtPrice(p.averagePrice ?? null)}</Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              )}
            </Panel>
          ))}
        </div>
      )}
    </>
  );
}
