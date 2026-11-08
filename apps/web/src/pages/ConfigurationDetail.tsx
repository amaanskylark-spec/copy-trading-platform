import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, type ApiError } from '../lib/api';
import { useAction, useResource } from '../lib/hooks';
import type { Account, Configuration, Group, Preview } from '../lib/types';
import { fmtAgo, fmtTime, humanize } from '../lib/format';
import { ModeControl } from '../components/ModeControl';
import { ActivateDialog } from '../components/ActivateDialog';
import { PreviewSummary, RecipientTable } from '../components/RecipientPreview';
import { Badge, Button, Callout, Checkbox, ConnectionBadge, ErrorBanner, ExecutionBadge, Field, Input, Loading, Modal, ModeBadge, PageHeader, Panel, Select, useToast } from '../components/ui';

export function ConfigurationDetailPage() {
  const { id } = useParams<{ id: string }>();
  const cfg = useResource(() => api.get<Configuration>(`/copy-configurations/${id}`), [id], { topics: ['configuration.updated', 'kill_switch'] });
  const [activateOpen, setActivateOpen] = useState(false);
  const [pauseOpen, setPauseOpen] = useState(false);

  if (cfg.loading && !cfg.data) return <Loading />;
  if (cfg.error && !cfg.data) return <ErrorBanner error={cfg.error} />;
  const c = cfg.data!;
  const setConfig = (n: Configuration) => {
    cfg.setData(n);
    void cfg.refresh();
  };

  return (
    <>
      <div className="mb-2 text-xs"><Link to="/configurations" className="text-slate-400 hover:text-slate-200">← Configurations</Link></div>
      <PageHeader
        title={<span className="flex flex-wrap items-center gap-2">{c.name} <ModeBadge mode={c.tradingMode} /> <ExecutionBadge mode={c.executionMode} /></span>}
        subtitle={<>Master: <span className="text-slate-200">{c.masterAccount.displayName}</span> ({c.masterAccount.clientCodeMasked}) · version {c.version}</>}
        actions={
          c.enabled ? (
            <Button variant="warning" onClick={() => setPauseOpen(true)}>Pause copying</Button>
          ) : (
            <Button variant="primary" onClick={() => setActivateOpen(true)}>Activate…</Button>
          )
        }
      />

      {c.enabled ? (
        <Callout tone={c.executionMode === 'LIVE' ? 'danger' : 'ok'} className="mb-5" title={c.executionMode === 'LIVE' ? 'Active — LIVE orders' : 'Active — paper orders'}>
          The server is accepting new master orders for this configuration since {fmtTime(c.activatedAt, true)}. Copying continues with this browser closed.
        </Callout>
      ) : (
        <Callout tone="info" className="mb-5" title="Paused — not copying">
          {c.pausedReason ? <>Reason: {humanize(c.pausedReason)}{c.pausedAt && <> ({fmtAgo(c.pausedAt)})</>}. </> : 'Never activated. '}
          Pausing never closes positions or cancels existing child orders. Master modifications/cancellations are not propagated while paused.
        </Callout>
      )}

      <div className="space-y-5">
        <Panel title="Trading mode" subtitle="Highlighted option is the mode saved on the server. Changing it shows who will receive copies before anything is applied.">
          <ModeControl config={c} onChanged={setConfig} />
        </Panel>

        <EffectivePreview config={c} />

        <div className="grid gap-5 xl:grid-cols-2">
          <SelectionEditor config={c} scope="MANUAL" onSaved={setConfig} />
          <SelectionEditor config={c} scope="AUTOMATION" onSaved={setConfig} />
        </div>

        <PolicySettings config={c} onSaved={setConfig} />
        <DangerZone config={c} />
      </div>

      <ActivateDialog config={c} open={activateOpen} onClose={() => setActivateOpen(false)} onActivated={setConfig} />
      <PauseDialog config={c} open={pauseOpen} onClose={() => setPauseOpen(false)} onPaused={setConfig} />
    </>
  );
}

function PauseDialog({ config, open, onClose, onPaused }: { config: Configuration; open: boolean; onClose: () => void; onPaused: (c: Configuration) => void }) {
  const toast = useToast();
  const pause = useAction(() => api.post<Configuration>(`/copy-configurations/${config.id}/pause`, { reason: 'Paused by user' }));
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="sm"
      title={`Pause “${config.name}”?`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            variant="warning"
            loading={pause.pending}
            onClick={async () => {
              const r = await pause.run();
              if (r) {
                toast('ok', 'Configuration paused. No new copies will be created.');
                onPaused(r);
                onClose();
              }
            }}
          >
            Pause copying
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm text-slate-300">
        <p>New master orders will no longer be copied by this configuration.</p>
        <Callout tone="warn">Open child orders stay open and positions stay as they are. Later modifications or cancellations of master orders will <b>not</b> be copied while paused — manage those at the broker if needed.</Callout>
        <ErrorBanner error={pause.error} />
      </div>
    </Modal>
  );
}

function EffectivePreview({ config }: { config: Configuration }) {
  const [sample, setSample] = useState({ symbol: 'NIFTY-FUT', exchange: 'NFO', quantity: 75, lotSize: 75, price: '' });
  const [useSample, setUseSample] = useState(false);
  const [applied, setApplied] = useState<typeof sample | null>(null);
  const preview = useResource(
    () =>
      api.post<Preview>(`/copy-configurations/${config.id}/preview-recipients`, applied ? { sampleOrder: { ...applied, price: applied.price ? Number(applied.price) : null } } : {}),
    [config.id, config.version, applied],
    { topics: ['account.updated', 'group.updated', 'configuration.updated', 'risk.updated', 'kill_switch'] },
  );
  return (
    <Panel
      title="Effective recipients (current mode)"
      subtitle="Computed by the server with the same service the copy engine uses for every master order."
      actions={<Button size="sm" variant="ghost" onClick={() => void preview.refresh()}>Refresh</Button>}
    >
      <div className="mb-4 rounded-lg border border-ink-700 bg-ink-850 p-3">
        <Checkbox checked={useSample} onChange={(v) => { setUseSample(v); if (!v) setApplied(null); }} label="Calculate quantities for a sample master order" description="Shows the exact child quantity each account would get (lot rounding and caps applied)." />
        {useSample && (
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-6">
            <Field label="Symbol"><Input value={sample.symbol} onChange={(e) => setSample({ ...sample, symbol: e.target.value })} /></Field>
            <Field label="Exchange">
              <Select value={sample.exchange} onChange={(e) => setSample({ ...sample, exchange: e.target.value })}>
                {['NSE', 'BSE', 'NFO', 'BFO', 'MCX', 'CDS'].map((x) => <option key={x}>{x}</option>)}
              </Select>
            </Field>
            <Field label="Master qty"><Input type="number" min={1} value={sample.quantity} onChange={(e) => setSample({ ...sample, quantity: Number(e.target.value) })} /></Field>
            <Field label="Lot size"><Input type="number" min={1} value={sample.lotSize} onChange={(e) => setSample({ ...sample, lotSize: Number(e.target.value) })} /></Field>
            <Field label="Price (opt.)"><Input type="number" min={0} step="0.05" value={sample.price} onChange={(e) => setSample({ ...sample, price: e.target.value })} /></Field>
            <div className="flex items-end"><Button className="w-full" onClick={() => setApplied({ ...sample })}>Calculate</Button></div>
          </div>
        )}
      </div>
      <ErrorBanner error={preview.error} />
      {preview.loading && !preview.data ? <Loading /> : preview.data && (
        <div className="space-y-3">
          <PreviewSummary preview={preview.data} />
          <RecipientTable preview={preview.data} />
        </div>
      )}
    </Panel>
  );
}

function SelectionEditor({ config, scope, onSaved }: { config: Configuration; scope: 'MANUAL' | 'AUTOMATION'; onSaved: (c: Configuration) => void }) {
  const toast = useToast();
  const groups = useResource(() => api.get<Group[]>('/groups'), [], { topics: ['group.updated'] });
  const accounts = useResource(() => api.get<Account[]>('/accounts').then((a) => a.filter((x) => x.accountRole === 'CHILD')), [], { topics: ['account.updated'] });
  const saved = config.selections[scope];
  const [g, setG] = useState<Set<string>>(new Set());
  const [a, setA] = useState<Set<string>>(new Set());
  const [error, setError] = useState<ApiError | null>(null);
  const [pending, setPending] = useState(false);

  const savedKey = saved.groups.map((x) => x.id).sort().join() + '|' + saved.accounts.map((x) => x.id).sort().join();
  useEffect(() => {
    setG(new Set(saved.groups.map((x) => x.id)));
    setA(new Set(saved.accounts.map((x) => x.id)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedKey]);

  const dirty = useMemo(() => [...g].sort().join() + '|' + [...a].sort().join() !== savedKey, [g, a, savedKey]);
  const isActiveScope = config.tradingMode === 'MANUAL' ? scope === 'MANUAL' : config.recipientScope === 'SELECTED' && scope === 'AUTOMATION';
  const locked = config.enabled && isActiveScope;

  const toggle = (set: Set<string>, setter: (s: Set<string>) => void, id: string) => {
    const n = new Set(set);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    setter(n);
  };

  const save = async () => {
    setPending(true);
    setError(null);
    try {
      let version = config.version;
      const gChanged = [...g].sort().join() !== saved.groups.map((x) => x.id).sort().join();
      const aChanged = [...a].sort().join() !== saved.accounts.map((x) => x.id).sort().join();
      if (gChanged) version = (await api.put<{ version: number }>(`/copy-configurations/${config.id}/selected-groups`, { scope, groupIds: [...g], expectedVersion: version })).version;
      if (aChanged) version = (await api.put<{ version: number }>(`/copy-configurations/${config.id}/selected-accounts`, { scope, accountIds: [...a], expectedVersion: version })).version;
      onSaved(await api.get<Configuration>(`/copy-configurations/${config.id}`));
      toast('ok', 'Selection saved.');
    } catch (e) {
      setError(e as ApiError);
    } finally {
      setPending(false);
    }
  };

  const title = scope === 'MANUAL' ? 'Manual account selection' : 'Automation recipients (selected scope)';
  const subtitle =
    scope === 'MANUAL'
      ? 'Used when the trading mode is “Manual account selection”.'
      : 'Used when the mode is “Automate — selected groups/accounts”. Not used for “All enabled accounts”.';

  return (
    <Panel
      title={<span className="flex items-center gap-2">{title} {isActiveScope && <Badge tone="green">In use</Badge>}</span>}
      subtitle={subtitle}
      actions={
        !locked && (
          <Button size="sm" variant="primary" disabled={!dirty} loading={pending} onClick={save}>Save selection</Button>
        )
      }
    >
      {locked && <Callout tone="warn" className="mb-3">This selection is driving live copying. Pause the configuration to change it, then review the preview and re-activate.</Callout>}
      <ErrorBanner error={error} className="mb-3" />
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <div className="mb-2 text-[11px] font-medium uppercase tracking-wider text-slate-500">Groups</div>
          {groups.loading && !groups.data ? <Loading /> : (groups.data ?? []).length === 0 ? (
            <p className="text-sm text-slate-500">No groups. <Link to="/groups" className="text-emerald-400">Create one</Link>.</p>
          ) : (
            <div className="space-y-2">
              {groups.data!.map((x) => (
                <Checkbox
                  key={x.id}
                  disabled={locked}
                  checked={g.has(x.id)}
                  onChange={() => toggle(g, setG, x.id)}
                  label={<span className="flex items-center gap-1.5">{x.name} {!x.enabled && <Badge>Disabled</Badge>}</span>}
                  description={`${x.eligibleMemberCount}/${x.memberCount} members eligible`}
                />
              ))}
            </div>
          )}
        </div>
        <div>
          <div className="mb-2 text-[11px] font-medium uppercase tracking-wider text-slate-500">Individual accounts</div>
          {accounts.loading && !accounts.data ? <Loading /> : (accounts.data ?? []).length === 0 ? (
            <p className="text-sm text-slate-500">No child accounts. <Link to="/accounts" className="text-emerald-400">Add one</Link>.</p>
          ) : (
            <div className="space-y-2">
              {accounts.data!.map((x) => (
                <Checkbox
                  key={x.id}
                  disabled={locked}
                  checked={a.has(x.id)}
                  onChange={() => toggle(a, setA, x.id)}
                  label={x.displayName}
                  description={<span className="flex items-center gap-1.5">{x.clientCodeMasked} <ConnectionBadge status={x.connectionStatus} /></span>}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </Panel>
  );
}

function PolicySettings({ config, onSaved }: { config: Configuration; onSaved: (c: Configuration) => void }) {
  const toast = useToast();
  const init = () => ({
    name: config.name,
    copyTrigger: config.copyTrigger,
    marketOrderPolicy: config.marketOrderPolicy,
    limitPriceBufferPct: String(config.limitPriceBufferPct),
    copyModifications: config.copyModifications,
    copyCancellations: config.copyCancellations,
  });
  const [f, setF] = useState(init);
  useEffect(() => setF(init()), [config.version]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = useAction(() =>
    api.patch<Configuration>(`/copy-configurations/${config.id}`, {
      expectedVersion: config.version,
      name: f.name,
      copyTrigger: f.copyTrigger,
      marketOrderPolicy: f.marketOrderPolicy,
      limitPriceBufferPct: Number(f.limitPriceBufferPct),
      copyModifications: f.copyModifications,
      copyCancellations: f.copyCancellations,
    }),
  );
  return (
    <Panel
      title="Order handling"
      actions={
        <Button size="sm" variant="primary" loading={save.pending} onClick={async () => {
          const r = await save.run();
          if (r) { toast('ok', 'Settings saved.'); onSaved(await api.get<Configuration>(`/copy-configurations/${config.id}`)); }
        }}>
          Save settings
        </Button>
      }
    >
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <Field label="Name"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={80} /></Field>
        <Field label="Copy when" hint="Accepted = copy when the master order is accepted by the broker.">
          <Select value={f.copyTrigger} onChange={(e) => setF({ ...f, copyTrigger: e.target.value as Configuration['copyTrigger'] })}>
            <option value="ON_MASTER_ACCEPTED">Master order accepted</option>
            <option value="ON_MASTER_FILLED">Master order filled</option>
          </Select>
        </Field>
        <Field label="Master MARKET orders" hint="Exchanges disallow MARKET orders from algos; LIMIT orders are recommended.">
          <Select value={f.marketOrderPolicy} onChange={(e) => setF({ ...f, marketOrderPolicy: e.target.value as Configuration['marketOrderPolicy'] })}>
            <option value="CONVERT_TO_LIMIT">Convert to LIMIT with buffer</option>
            <option value="BLOCK">Do not copy</option>
          </Select>
        </Field>
        <Field label="Limit price buffer (%)">
          <Input type="number" min={0} max={10} step="0.1" value={f.limitPriceBufferPct} disabled={f.marketOrderPolicy === 'BLOCK'} onChange={(e) => setF({ ...f, limitPriceBufferPct: e.target.value })} />
        </Field>
      </div>
      <div className="mt-4 flex flex-wrap gap-6">
        <Checkbox checked={f.copyModifications} onChange={(v) => setF({ ...f, copyModifications: v })} label="Copy master modifications" description="Price/qty changes are applied to linked child orders." />
        <Checkbox checked={f.copyCancellations} onChange={(v) => setF({ ...f, copyCancellations: v })} label="Copy master cancellations" description="Cancelling the master order cancels open child orders." />
      </div>
      <p className="mt-4 text-xs text-slate-500">After a worker restart, LIVE configurations are always paused and must be re-activated here.</p>
      <ErrorBanner error={save.error} className="mt-3" />
    </Panel>
  );
}

function DangerZone({ config }: { config: Configuration }) {
  const nav = useNavigate();
  const [open, setOpen] = useState(false);
  const del = useAction(async () => { await api.del(`/copy-configurations/${config.id}`); return true; });
  return (
    <Panel title="Delete configuration">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-slate-400">History (events, tasks, orders, audit) is kept. {config.enabled && 'Pause it first.'}</p>
        <Button variant="danger" size="sm" disabled={config.enabled} onClick={() => setOpen(true)}>Delete…</Button>
      </div>
      <Modal open={open} onClose={() => setOpen(false)} size="sm" danger title={`Delete “${config.name}”?`}
        footer={<><Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button><Button variant="danger" loading={del.pending} onClick={async () => { if (await del.run()) nav('/configurations'); }}>Delete</Button></>}>
        <p className="text-sm text-slate-300">The configuration will stop existing. Groups and accounts are not affected.</p>
        <ErrorBanner error={del.error} className="mt-3" />
      </Modal>
    </Panel>
  );
}
