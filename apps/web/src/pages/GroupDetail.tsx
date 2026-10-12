import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../lib/api';
import { useAction, useResource } from '../lib/hooks';
import type { Account, GroupDetail, GroupMember } from '../lib/types';
import { fmtAgo, fmtTime, humanize } from '../lib/format';
import { GroupFormModal } from './Groups';
import { Badge, Button, Callout, Checkbox, ConnectionBadge, ErrorBanner, Field, Input, Loading, Modal, PageHeader, Panel, Select, ServerSwitch, SideBadge, Stat, Table, TaskStatusBadge, Td, Th, useToast } from '../components/ui';

export function GroupDetailPage() {
  const { id } = useParams<{ id: string }>();
  const nav = useNavigate();
  const toast = useToast();
  const group = useResource(() => api.get<GroupDetail>(`/groups/${id}`), [id], { topics: ['group.updated', 'account.updated', 'copy_task', 'configuration.updated'] });
  const [edit, setEdit] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [member, setMember] = useState<GroupMember | null>(null);
  const [delOpen, setDelOpen] = useState(false);
  const toggle = useAction(() => api.post(`/groups/${id}/${group.data?.enabled ? 'disable' : 'enable'}`));
  const del = useAction(async () => { await api.del(`/groups/${id}`); return true; });
  const memberToggle = useAction((m: GroupMember) => api.patch(`/groups/${id}/members/${m.id}`, { enabled: !m.enabled }));

  if (group.loading && !group.data) return <Loading />;
  if (group.error && !group.data) return <ErrorBanner error={group.error} />;
  const g = group.data!;
  const refresh = () => void group.refresh();

  return (
    <>
      <div className="mb-2 text-xs"><Link to="/groups" className="text-slate-400 hover:text-slate-200">← Groups</Link></div>
      <PageHeader
        title={<span className="flex items-center gap-2">{g.name} {g.enabled ? <Badge tone="green">Enabled</Badge> : <Badge>Disabled</Badge>}</span>}
        subtitle={g.description ?? undefined}
        actions={
          <>
            <span className="flex items-center gap-2 text-sm text-slate-300">
              <ServerSwitch label="Group enabled" on={g.enabled} pending={toggle.pending} onToggle={async () => { if (await toggle.run()) refresh(); }} /> Enabled
            </span>
            <Button onClick={() => setEdit(true)}>Edit settings</Button>
            <Button variant="danger" onClick={() => setDelOpen(true)}>Delete</Button>
          </>
        }
      />
      <ErrorBanner error={toggle.error} className="mb-4" />

      <div className="mb-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Members" value={g.memberCount} hint={`${g.eligibleMemberCount} eligible`} />
        <Stat label="Default rule" value={g.defaultQuantityMode === 'FIXED' ? `${g.defaultFixedQuantity} lot` : `${g.defaultMultiplier}×`} hint={g.defaultQuantityMode === 'FIXED' ? 'fixed lots' : 'multiplier'} />
        <Stat label="Max qty / order" value={g.maxOrderQuantity ?? '—'} hint={g.allowedExchanges.length ? g.allowedExchanges.join(', ') : 'all exchanges'} />
        <Stat label="Configurations" value={g.configurations.length} hint={`${g.configurations.filter((c) => c.enabled).length} active`} />
      </div>

      <div className="grid gap-5 xl:grid-cols-3">
        <div className="space-y-5 xl:col-span-2">
          <Panel title="Members" subtitle="Per-member overrides take precedence over the group default." actions={<Button size="sm" variant="primary" onClick={() => setAddOpen(true)}>Add members</Button>} bodyClass="p-0">
            {g.members.length === 0 ? <p className="p-4 text-sm text-slate-500">No members yet.</p> : (
              <Table>
                <thead><tr><Th>Account</Th><Th>Connection</Th><Th>Quantity rule</Th><Th>Max qty</Th><Th>In group</Th><Th></Th></tr></thead>
                <tbody>
                  {g.members.map((m) => (
                    <tr key={m.id}>
                      <Td>
                        <div className="font-medium">{m.displayName}</div>
                        <div className="font-mono text-[11px] text-slate-500">{m.clientCodeMasked}</div>
                        {(!m.accountCopyEnabled || m.accountBlocked) && <div className="text-[11px] text-amber-300">{m.accountBlocked ? 'Account blocked' : 'Copying off for account'}</div>}
                      </Td>
                      <Td><ConnectionBadge status={m.connectionStatus} /></Td>
                      <Td className="tabular-nums">
                        {m.quantityModeOverride === 'FIXED' || (!m.quantityModeOverride && m.fixedQuantityOverride && !m.multiplierOverride) ? (
                          <span>{m.fixedQuantityOverride} lot(s) <Badge tone="blue">override</Badge></span>
                        ) : m.multiplierOverride ? (
                          <span>{m.multiplierOverride}× <Badge tone="blue">override</Badge></span>
                        ) : (
                          <span className="text-slate-400">Group default</span>
                        )}
                      </Td>
                      <Td className="tabular-nums">{m.maxQuantityOverride ?? <span className="text-slate-500">—</span>}</Td>
                      <Td>
                        <ServerSwitch label={`${m.displayName} enabled in group`} on={m.enabled} pending={memberToggle.pending} onToggle={async () => { if (await memberToggle.run(m)) refresh(); }} />
                      </Td>
                      <Td className="text-right"><Button size="sm" variant="ghost" onClick={() => setMember(m)}>Edit</Button></Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Panel>

          <Panel title="Recent copy tasks for members" bodyClass="p-0">
            {g.recentTasks.length === 0 ? <p className="p-4 text-sm text-slate-500">No tasks yet.</p> : (
              <Table>
                <thead><tr><Th>Time</Th><Th>Account</Th><Th>Order</Th><Th className="text-right">Qty</Th><Th>Status</Th></tr></thead>
                <tbody>
                  {g.recentTasks.map((t) => (
                    <tr key={t.id}>
                      <Td className="font-mono text-xs text-slate-400">{fmtTime(t.createdAt, true)}</Td>
                      <Td>{t.account?.displayName}</Td>
                      <Td className="whitespace-nowrap"><span className="text-xs text-slate-400">{t.action}</span> <SideBadge side={t.side} /> {t.symbol}</Td>
                      <Td className="text-right tabular-nums">{t.filledQuantity}/{t.requestedQuantity}</Td>
                      <Td><TaskStatusBadge status={t.status} /></Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Panel>
        </div>

        <div className="space-y-5">
          <Panel title="Used by configurations">
            {g.configurations.length === 0 ? <p className="text-sm text-slate-500">Not selected by any configuration.</p> : (
              <ul className="space-y-2">
                {g.configurations.map((c) => (
                  <li key={c.id + c.scope} className="flex items-center justify-between gap-2 text-sm">
                    <Link to={`/configurations/${c.id}`} className="text-slate-200 hover:text-emerald-300">{c.name}</Link>
                    <span className="flex gap-1">
                      <Badge>{c.scope === 'MANUAL' ? 'Manual' : 'Automation'}</Badge>
                      {c.enabled ? <Badge tone="green">Active</Badge> : <Badge>Paused</Badge>}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
          <Panel title="Activity">
            {g.activity.length === 0 ? <p className="text-sm text-slate-500">No changes recorded.</p> : (
              <ul className="space-y-2">
                {g.activity.map((a) => (
                  <li key={a.id} className="text-sm">
                    <div className="text-slate-200">{humanize(a.action.replace(/^group\./, ''))}</div>
                    <div className="text-[11px] text-slate-500">{fmtAgo(a.createdAt)}</div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>
      </div>

      <GroupFormModal open={edit} onClose={() => setEdit(false)} group={g} onSaved={refresh} />
      <AddMembersModal open={addOpen} onClose={() => setAddOpen(false)} group={g} onAdded={refresh} />
      <MemberModal member={member} groupId={g.id} onClose={() => setMember(null)} onSaved={refresh} />
      <Modal open={delOpen} onClose={() => setDelOpen(false)} danger size="sm" title={`Delete “${g.name}”?`}
        footer={<><Button variant="ghost" onClick={() => setDelOpen(false)}>Cancel</Button><Button variant="danger" loading={del.pending} onClick={async () => { if (await del.run()) { toast('ok', 'Group deleted'); nav('/groups'); } }}>Delete group</Button></>}>
        <p className="text-sm text-slate-300">Accounts are not deleted. Configurations that selected this group will no longer reach its members.</p>
        {g.configurations.some((c) => c.enabled) && <Callout tone="warn" className="mt-3">An active configuration uses this group. The server may refuse until it is paused.</Callout>}
        <ErrorBanner error={del.error} className="mt-3" />
      </Modal>
    </>
  );
}

function AddMembersModal({ open, onClose, group, onAdded }: { open: boolean; onClose: () => void; group: GroupDetail; onAdded: () => void }) {
  const accounts = useResource(() => api.get<Account[]>('/accounts'), [open], { enabled: open });
  const [sel, setSel] = useState<string[]>([]);
  useEffect(() => { if (open) setSel([]); }, [open]);
  const existing = new Set(group.members.map((m) => m.accountId));
  const candidates = (accounts.data ?? []).filter((a) => a.accountRole === 'CHILD' && !existing.has(a.id) && a.id !== group.masterAccountId);
  const add = useAction(() => api.post(`/groups/${group.id}/members`, { accountIds: sel }));
  return (
    <Modal open={open} onClose={onClose} title={`Add members to “${group.name}”`}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!sel.length} loading={add.pending} onClick={async () => { if (await add.run()) { onAdded(); onClose(); } }}>Add {sel.length || ''}</Button></>}>
      {accounts.loading && !accounts.data ? <Loading /> : candidates.length === 0 ? <p className="text-sm text-slate-400">All child accounts are already members.</p> : (
        <div className="space-y-2">
          {candidates.map((a) => (
            <Checkbox key={a.id} checked={sel.includes(a.id)} onChange={(v) => setSel(v ? [...sel, a.id] : sel.filter((x) => x !== a.id))}
              label={a.displayName} description={<span className="flex items-center gap-1.5">{a.clientCodeMasked} <ConnectionBadge status={a.connectionStatus} /> {a.groupCount > 0 && <span>· in {a.groupCount} other group(s)</span>}</span>} />
          ))}
        </div>
      )}
      <ErrorBanner error={add.error} className="mt-3" />
    </Modal>
  );
}

function MemberModal({ member, groupId, onClose, onSaved }: { member: GroupMember | null; groupId: string; onClose: () => void; onSaved: () => void }) {
  const [mode, setMode] = useState<'DEFAULT' | 'MULTIPLIER' | 'FIXED'>('DEFAULT');
  const [mult, setMult] = useState('');
  const [fixed, setFixed] = useState('');
  const [maxQ, setMaxQ] = useState('');
  const [confirmRemove, setConfirmRemove] = useState(false);
  useEffect(() => {
    if (!member) return;
    setMode(member.quantityModeOverride ?? (member.multiplierOverride ? 'MULTIPLIER' : member.fixedQuantityOverride ? 'FIXED' : 'DEFAULT'));
    setMult(member.multiplierOverride ? String(member.multiplierOverride) : '');
    setFixed(member.fixedQuantityOverride ? String(member.fixedQuantityOverride) : '');
    setMaxQ(member.maxQuantityOverride ? String(member.maxQuantityOverride) : '');
    setConfirmRemove(false);
  }, [member]);
  const save = useAction(() =>
    api.patch(`/groups/${groupId}/members/${member!.id}`, {
      quantityModeOverride: mode === 'DEFAULT' ? null : mode,
      multiplierOverride: mode === 'MULTIPLIER' ? Number(mult) : null,
      fixedQuantityOverride: mode === 'FIXED' ? Number(fixed) : null,
      maxQuantityOverride: maxQ ? Number(maxQ) : null,
    }),
  );
  const remove = useAction(async () => { await api.del(`/groups/${groupId}/members/${member!.id}`); return true; });
  return (
    <Modal open={!!member} onClose={onClose} size="sm" title={`${member?.displayName ?? ''} in this group`}
      footer={
        <>
          {confirmRemove ? (
            <Button variant="danger" loading={remove.pending} onClick={async () => { if (await remove.run()) { onSaved(); onClose(); } }}>Confirm remove</Button>
          ) : (
            <Button variant="ghost" className="mr-auto text-rose-300" onClick={() => setConfirmRemove(true)}>Remove from group</Button>
          )}
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={save.pending} onClick={async () => { if (await save.run()) { onSaved(); onClose(); } }}>Save</Button>
        </>
      }>
      <div className="space-y-3">
        <Field label="Quantity rule for this member">
          <Select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
            <option value="DEFAULT">Use account override or group default</option>
            <option value="MULTIPLIER">Multiplier override</option>
            <option value="FIXED">Fixed lots override</option>
          </Select>
        </Field>
        {mode === 'MULTIPLIER' && <Field label="Multiplier"><Input type="number" step="0.01" min={0.01} value={mult} onChange={(e) => setMult(e.target.value)} /></Field>}
        {mode === 'FIXED' && <Field label="Lots per order"><Input type="number" min={1} value={fixed} onChange={(e) => setFixed(e.target.value)} /></Field>}
        <Field label="Max quantity per order (optional)" hint="The strictest cap among member, account, group and risk settings applies."><Input type="number" min={1} value={maxQ} onChange={(e) => setMaxQ(e.target.value)} /></Field>
        <ErrorBanner error={save.error ?? remove.error} />
      </div>
    </Modal>
  );
}
