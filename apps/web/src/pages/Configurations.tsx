import { BROKER_INFO } from '@ct/shared';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { useAction, useResource } from '../lib/hooks';
import type { Account, Configuration } from '../lib/types';
import { fmtAgo, humanize } from '../lib/format';
import { Badge, Button, Callout, EmptyState, ErrorBanner, ExecutionBadge, Field, Input, Loading, Modal, ModeBadge, PageHeader, Select } from '../components/ui';

export function ConfigurationsPage() {
  const configs = useResource(() => api.get<Configuration[]>('/copy-configurations'), [], { topics: ['configuration.updated', 'kill_switch'] });
  const [open, setOpen] = useState(false);

  return (
    <>
      <PageHeader
        title="Copy configurations"
        subtitle="A configuration links one master account to its recipients and holds the trading mode. New configurations start paused, in paper mode."
        actions={<Button variant="primary" onClick={() => setOpen(true)}>New configuration</Button>}
      />
      {configs.loading && !configs.data ? (
        <Loading />
      ) : configs.error ? (
        <ErrorBanner error={configs.error} />
      ) : configs.data!.length === 0 ? (
        <EmptyState title="No configurations yet" action={<Button variant="primary" onClick={() => setOpen(true)}>Create configuration</Button>}>
          Start with a paper configuration, check the recipient preview, then try the paper simulator.
        </EmptyState>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {configs.data!.map((c) => {
            const sel = c.tradingMode === 'MANUAL' ? c.selections.MANUAL : c.selections.AUTOMATION;
            return (
              <Link key={c.id} to={`/configurations/${c.id}`} className="group rounded-xl border border-ink-700 bg-ink-900 p-4 shadow-panel transition-colors hover:border-ink-500">
                <div className="flex items-start justify-between gap-2">
                  <div className="font-semibold text-slate-100 group-hover:text-emerald-300">{c.name}</div>
                  {c.enabled ? <Badge tone="green">Active</Badge> : <Badge>Paused</Badge>}
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <ModeBadge mode={c.tradingMode} />
                  <ExecutionBadge mode={c.executionMode} />
                  {c.tradingMode === 'AUTOMATE' && <Badge>{c.recipientScope === 'ALL_ENABLED' ? 'All enabled accounts' : 'Selected recipients'}</Badge>}
                </div>
                <div className="mt-3 space-y-0.5 text-xs text-slate-400">
                  <div>Master: <span className="text-slate-300">{c.masterAccount.displayName}</span></div>
                  {!(c.tradingMode === 'AUTOMATE' && c.recipientScope === 'ALL_ENABLED') && (
                    <div>Selected: {sel.groups.length} group(s), {sel.accounts.length} account(s)</div>
                  )}
                  <div>{c.enabled ? `Activated ${fmtAgo(c.activatedAt)}` : c.pausedReason ? `Paused: ${humanize(c.pausedReason)}` : 'Never activated'}</div>
                </div>
              </Link>
            );
          })}
        </div>
      )}
      <CreateConfigModal open={open} onClose={() => setOpen(false)} />
    </>
  );
}

function CreateConfigModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const nav = useNavigate();
  const masters = useResource(() => api.get<Account[]>('/accounts').then((a) => a.filter((x) => x.accountRole === 'MASTER')), [open], { enabled: open });
  const [name, setName] = useState('');
  const [masterAccountId, setMaster] = useState('');
  const [mode, setMode] = useState<'MANUAL' | 'AUTOMATE_ALL' | 'AUTOMATE_SEL'>('MANUAL');
  const create = useAction(() =>
    api.post<Configuration>('/copy-configurations', {
      name,
      masterAccountId: masterAccountId || masters.data?.[0]?.id,
      tradingMode: mode === 'MANUAL' ? 'MANUAL' : 'AUTOMATE',
      recipientScope: mode === 'AUTOMATE_ALL' ? 'ALL_ENABLED' : 'SELECTED',
    }),
  );
  const submit = async () => {
    const c = await create.run();
    if (c) {
      onClose();
      nav(`/configurations/${c.id}`);
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New copy configuration"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={create.pending} disabled={!name.trim() || !masters.data?.length} onClick={submit}>Create (paused)</Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Name"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Intraday equity" maxLength={80} /></Field>
        <Field label="Master account" hint="Orders placed in this account are the source for copying.">
          {masters.data && masters.data.length === 0 ? (
            <Callout tone="warn">No master account yet. <Link to="/accounts" className="underline" onClick={onClose}>Add one first</Link>.</Callout>
          ) : (
            <Select value={masterAccountId} onChange={(e) => setMaster(e.target.value)}>
              {(masters.data ?? []).map((m) => <option key={m.id} value={m.id}>{m.displayName} ({m.clientCodeMasked}) — {BROKER_INFO[m.broker].shortLabel}</option>)}
            </Select>
          )}
        </Field>
        <Field label="Initial trading mode" hint="You can change this later; every change shows a recipient preview first.">
          <Select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
            <option value="MANUAL">Manual account selection</option>
            <option value="AUTOMATE_SEL">Automate — selected groups/accounts</option>
            <option value="AUTOMATE_ALL">Automate — all enabled accounts</option>
          </Select>
        </Field>
        <ErrorBanner error={create.error} />
      </div>
    </Modal>
  );
}
