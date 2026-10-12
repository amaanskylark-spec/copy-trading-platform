import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { useAction, useResource } from '../lib/hooks';
import type { Account, Group } from '../lib/types';
import { fmtNum } from '../lib/format';
import { Badge, Button, Callout, Checkbox, ConnectionBadge, cx, EmptyState, ErrorBanner, Field, Input, Loading, Modal, PageHeader, Select, ServerSwitch, Table, Td, Th, useToast } from '../components/ui';

const EXCHANGES = ['NSE', 'BSE', 'NFO', 'BFO', 'MCX', 'CDS'];
const PRODUCTS = ['DELIVERY', 'INTRADAY', 'CARRYFORWARD', 'MARGIN'];

export function GroupsPage() {
  const groups = useResource(() => api.get<Group[]>('/groups'), [], { topics: ['group.updated', 'account.updated', 'configuration.updated'] });
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<'all' | 'enabled' | 'disabled'>('all');
  const [open, setOpen] = useState(false);

  const list = useMemo(() => {
    const term = q.trim().toLowerCase();
    return (groups.data ?? []).filter(
      (g) => (filter === 'all' || (filter === 'enabled') === g.enabled) && (!term || g.name.toLowerCase().includes(term) || (g.description ?? '').toLowerCase().includes(term) || g.members.some((m) => m.displayName.toLowerCase().includes(term))),
    );
  }, [groups.data, q, filter]);

  return (
    <>
      <PageHeader
        title="Groups"
        subtitle="Organise child accounts any way you like (family, plans, strategies). An account can be in several groups; it still receives only one order per master order."
        actions={<Button variant="primary" onClick={() => setOpen(true)}>New group</Button>}
      />
      <div className="mb-4 flex flex-wrap gap-2">
        <Input className="max-w-xs" placeholder="Search groups or members…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search groups" />
        <Select className="w-40" value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)} aria-label="Filter by status">
          <option value="all">All groups</option>
          <option value="enabled">Enabled</option>
          <option value="disabled">Disabled</option>
        </Select>
      </div>
      {groups.loading && !groups.data ? (
        <Loading />
      ) : groups.error ? (
        <ErrorBanner error={groups.error} />
      ) : (groups.data ?? []).length === 0 ? (
        <EmptyState title="No groups yet" action={<Button variant="primary" onClick={() => setOpen(true)}>Create a group</Button>}>
          Groups are optional — you can also select accounts individually — but they make quantity rules and selection easier.
        </EmptyState>
      ) : list.length === 0 ? (
        <p className="text-sm text-slate-400">No groups match.</p>
      ) : (
        <div className="overflow-hidden rounded-xl border border-ink-700 bg-ink-900">
          <Table>
            <thead>
              <tr><Th>Group</Th><Th>Status</Th><Th className="text-right">Members</Th><Th>Default quantity</Th><Th>Limits</Th><Th>Used by</Th></tr>
            </thead>
            <tbody>
              {list.map((g) => <GroupRow key={g.id} g={g} onChanged={() => void groups.refresh()} />)}
            </tbody>
          </Table>
        </div>
      )}
      <GroupFormModal open={open} onClose={() => setOpen(false)} />
    </>
  );
}

function GroupRow({ g, onChanged }: { g: Group; onChanged: () => void }) {
  const toast = useToast();
  const toggle = useAction(() => api.post<Group>(`/groups/${g.id}/${g.enabled ? 'disable' : 'enable'}`));
  return (
    <tr className="hover:bg-ink-850">
      <Td>
        <Link to={`/groups/${g.id}`} className="font-medium text-slate-100 hover:text-emerald-300">{g.name}</Link>
        {g.description && <div className="max-w-xs truncate text-[11px] text-slate-500">{g.description}</div>}
      </Td>
      <Td>
        <div className="flex items-center gap-2">
          <ServerSwitch
            label={`${g.name} enabled`}
            on={g.enabled}
            pending={toggle.pending}
            onToggle={async () => {
              const r = await toggle.run();
              if (r) { toast('ok', `${g.name} ${r.enabled ? 'enabled' : 'disabled'}`); onChanged(); }
              else toast('error', 'Could not change group status');
            }}
          />
          <span className="text-xs text-slate-400">{g.enabled ? 'Enabled' : 'Disabled'}</span>
        </div>
      </Td>
      <Td className="text-right tabular-nums"><span className="text-emerald-300">{g.eligibleMemberCount}</span><span className="text-slate-500"> / {g.memberCount}</span></Td>
      <Td className="tabular-nums">{g.defaultQuantityMode === 'FIXED' ? `${g.defaultFixedQuantity} lot(s)` : `${g.defaultMultiplier}×`}</Td>
      <Td className="text-xs text-slate-400">
        {g.maxOrderQuantity ? `max ${fmtNum(g.maxOrderQuantity)} qty` : 'no qty cap'}
        {g.allowedExchanges.length > 0 && <div>{g.allowedExchanges.join(', ')}</div>}
      </Td>
      <Td>{g.activeConfigurations.length ? <div className="flex flex-wrap gap-1">{g.activeConfigurations.map((c) => <Badge key={c.id} tone="green">{c.name}</Badge>)}</div> : <span className="text-xs text-slate-500">—</span>}</Td>
    </tr>
  );
}

function ChipSelect({ options, value, onChange }: { options: string[]; value: string[]; onChange: (v: string[]) => void }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((o) => {
        const on = value.includes(o);
        return (
          <button type="button" key={o} onClick={() => onChange(on ? value.filter((x) => x !== o) : [...value, o])}
            className={cx('rounded-md px-2 py-1 text-xs ring-1 ring-inset', on ? 'bg-emerald-500/15 text-emerald-200 ring-emerald-500/40' : 'bg-ink-850 text-slate-400 ring-ink-600 hover:text-slate-200')}>
            {o}
          </button>
        );
      })}
    </div>
  );
}

/** Create or edit a group. On create, members can be chosen right away. */
export function GroupFormModal({ open, onClose, group, onSaved }: { open: boolean; onClose: () => void; group?: Group; onSaved?: (g: Group) => void }) {
  const nav = useNavigate();
  const toast = useToast();
  const accounts = useResource(() => api.get<Account[]>('/accounts'), [open], { enabled: open });
  const blank = () => ({
    name: group?.name ?? '',
    description: group?.description ?? '',
    masterAccountId: group?.masterAccountId ?? '',
    enabled: group?.enabled ?? true,
    defaultQuantityMode: group?.defaultQuantityMode ?? ('MULTIPLIER' as 'MULTIPLIER' | 'FIXED'),
    defaultMultiplier: String(group?.defaultMultiplier ?? 1),
    defaultFixedQuantity: group?.defaultFixedQuantity ? String(group.defaultFixedQuantity) : '',
    maxOrderQuantity: group?.maxOrderQuantity ? String(group.maxOrderQuantity) : '',
    maxOpenExposure: group?.maxOpenExposure ? String(group.maxOpenExposure) : '',
    allowedExchanges: group?.allowedExchanges ?? [],
    allowedProductTypes: group?.allowedProductTypes ?? [],
    priority: String(group?.priority ?? 100),
    memberAccountIds: [] as string[],
  });
  const [f, setF] = useState(blank);
  const [memberQ, setMemberQ] = useState('');
  useEffect(() => { if (open) setF(blank()); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const masters = (accounts.data ?? []).filter((a) => a.accountRole === 'MASTER');
  const children = (accounts.data ?? []).filter((a) => a.accountRole === 'CHILD' && a.id !== f.masterAccountId && a.displayName.toLowerCase().includes(memberQ.toLowerCase()));
  const optNum = (s: string) => (s.trim() === '' ? null : Number(s));

  const save = useAction(async () => {
    const body = {
      name: f.name,
      description: f.description || null,
      masterAccountId: f.masterAccountId || null,
      enabled: f.enabled,
      defaultQuantityMode: f.defaultQuantityMode,
      defaultMultiplier: Number(f.defaultMultiplier),
      defaultFixedQuantity: optNum(f.defaultFixedQuantity),
      maxOrderQuantity: optNum(f.maxOrderQuantity),
      maxOpenExposure: optNum(f.maxOpenExposure),
      allowedExchanges: f.allowedExchanges,
      allowedProductTypes: f.allowedProductTypes,
      priority: Number(f.priority),
    };
    return group ? api.patch<Group>(`/groups/${group.id}`, body) : api.post<Group>('/groups', { ...body, memberAccountIds: f.memberAccountIds });
  });

  const submit = async () => {
    const g = await save.run();
    if (!g) return;
    toast('ok', group ? 'Group updated' : `Group “${g.name}” created`);
    onClose();
    if (onSaved) onSaved(g);
    else if (!group) nav(`/groups/${g.id}`);
  };

  return (
    <Modal open={open} onClose={onClose} size="lg" title={group ? `Edit “${group.name}”` : 'New group'}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={save.pending} disabled={!f.name.trim()} onClick={submit}>{group ? 'Save changes' : 'Create group'}</Button></>}>
      <div className="space-y-5">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name"><Input value={f.name} maxLength={80} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. My Family" /></Field>
          <Field label="Master account (optional)" hint="Restricts this group to one master. The master can never be a member.">
            <Select value={f.masterAccountId} onChange={(e) => setF({ ...f, masterAccountId: e.target.value })}>
              <option value="">Any master</option>
              {masters.map((m) => <option key={m.id} value={m.id}>{m.displayName}</option>)}
            </Select>
          </Field>
          <Field label="Description" className="sm:col-span-2"><Input value={f.description} maxLength={500} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
        </div>

        <fieldset>
          <legend className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">Default quantity rule</legend>
          <p className="mb-2 text-xs text-slate-500">Applied to members unless the member or the account has its own override (member override → account override → group default).</p>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Mode">
              <Select value={f.defaultQuantityMode} onChange={(e) => setF({ ...f, defaultQuantityMode: e.target.value as 'MULTIPLIER' | 'FIXED' })}>
                <option value="MULTIPLIER">Multiplier of master qty</option>
                <option value="FIXED">Fixed number of lots</option>
              </Select>
            </Field>
            {f.defaultQuantityMode === 'MULTIPLIER' ? (
              <Field label="Multiplier" hint="e.g. 0.5 = half the master quantity"><Input type="number" min={0.01} step="0.01" value={f.defaultMultiplier} onChange={(e) => setF({ ...f, defaultMultiplier: e.target.value })} /></Field>
            ) : (
              <Field label="Lots per order"><Input type="number" min={1} value={f.defaultFixedQuantity} onChange={(e) => setF({ ...f, defaultFixedQuantity: e.target.value })} /></Field>
            )}
            <Field label="Priority" hint="Lower wins when an account is in several groups."><Input type="number" min={0} value={f.priority} onChange={(e) => setF({ ...f, priority: e.target.value })} /></Field>
          </div>
        </fieldset>

        <fieldset>
          <legend className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">Risk limits (enforced on the server)</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Max quantity per child order"><Input type="number" min={1} value={f.maxOrderQuantity} onChange={(e) => setF({ ...f, maxOrderQuantity: e.target.value })} placeholder="No cap" /></Field>
            <Field label="Max open exposure (₹)"><Input type="number" min={0} value={f.maxOpenExposure} onChange={(e) => setF({ ...f, maxOpenExposure: e.target.value })} placeholder="No cap" /></Field>
            <Field label="Allowed exchanges" hint="None selected = all allowed"><ChipSelect options={EXCHANGES} value={f.allowedExchanges} onChange={(v) => setF({ ...f, allowedExchanges: v })} /></Field>
            <Field label="Allowed product types" hint="None selected = all allowed"><ChipSelect options={PRODUCTS} value={f.allowedProductTypes} onChange={(v) => setF({ ...f, allowedProductTypes: v })} /></Field>
          </div>
        </fieldset>

        <Checkbox checked={f.enabled} onChange={(v) => setF({ ...f, enabled: v })} label="Group enabled" description="Disabled groups never contribute recipients." />

        {!group && (
          <fieldset>
            <legend className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">Members ({f.memberAccountIds.length} selected)</legend>
            <Input className="mb-2" placeholder="Filter accounts…" value={memberQ} onChange={(e) => setMemberQ(e.target.value)} />
            <div className="max-h-48 space-y-2 overflow-y-auto rounded-lg border border-ink-700 p-3">
              {children.length === 0 ? <p className="text-sm text-slate-500">No child accounts.</p> : children.map((a) => (
                <Checkbox key={a.id} checked={f.memberAccountIds.includes(a.id)}
                  onChange={(v) => setF({ ...f, memberAccountIds: v ? [...f.memberAccountIds, a.id] : f.memberAccountIds.filter((x) => x !== a.id) })}
                  label={a.displayName} description={<span className="flex items-center gap-1.5">{a.clientCodeMasked} <ConnectionBadge status={a.connectionStatus} /></span>} />
              ))}
            </div>
          </fieldset>
        )}
        {group && group.activeConfigurations.length > 0 && (
          <Callout tone="info">Used by active configuration(s): {group.activeConfigurations.map((c) => c.name).join(', ')}. Changes apply to master orders received after saving.</Callout>
        )}
        <ErrorBanner error={save.error} />
      </div>
    </Modal>
  );
}
