import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useAction, useResource } from '../lib/hooks';
import type { Configuration, Group, RiskSetting } from '../lib/types';
import { fmtAgo, fmtNum } from '../lib/format';
import { KillSwitchButton } from '../components/KillSwitch';
import { Badge, Button, Callout, Checkbox, ErrorBanner, Field, Input, Loading, Modal, PageHeader, Panel, Table, Td, Th, useToast } from '../components/ui';

type RiskRow = RiskSetting & { configurationName?: string | null; groupName?: string | null };
type Target = { kind: 'configuration' | 'group'; id: string; name: string };
const EXCHANGES = ['NSE', 'BSE', 'NFO', 'BFO', 'MCX', 'CDS'];

export function RiskPage() {
  const controls = useResource(() => api.get<{ killSwitchActive: boolean; killSwitchReason: string | null; killSwitchAt: string | null }>('/trading/controls'), [], { topics: ['kill_switch'] });
  const settings = useResource(() => api.get<RiskRow[]>('/risk-settings'), [], { topics: ['risk.updated'] });
  const configs = useResource(() => api.get<Configuration[]>('/copy-configurations'), [], { topics: ['configuration.updated'] });
  const groups = useResource(() => api.get<Group[]>('/groups'), [], { topics: ['group.updated'] });
  const [editing, setEditing] = useState<Target | null>(null);

  const byConfig = new Map((settings.data ?? []).filter((s) => s.configurationId).map((s) => [s.configurationId!, s]));
  const byGroup = new Map((settings.data ?? []).filter((s) => s.groupId).map((s) => [s.groupId!, s]));
  const k = controls.data;

  const rows: Array<Target & { s?: RiskRow }> = [
    ...(configs.data ?? []).map((c) => ({ kind: 'configuration' as const, id: c.id, name: c.name, s: byConfig.get(c.id) })),
    ...(groups.data ?? []).map((g) => ({ kind: 'group' as const, id: g.id, name: g.name, s: byGroup.get(g.id) })),
  ];

  return (
    <>
      <PageHeader title="Risk controls" subtitle="All limits are enforced by the server and worker before every child order — the browser only edits them." />

      <Panel title="Global kill switch" className="mb-5">
        {!k ? <Loading /> : (
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              {k.killSwitchActive ? (
                <>
                  <div className="text-lg font-semibold text-rose-300">Active — all copying stopped</div>
                  <div className="text-sm text-slate-400">{k.killSwitchReason ?? 'No reason given'} · {fmtAgo(k.killSwitchAt)}</div>
                </>
              ) : (
                <>
                  <div className="text-lg font-semibold text-emerald-300">Off</div>
                  <div className="text-sm text-slate-400">Copying follows each configuration’s own active/paused state.</div>
                </>
              )}
            </div>
            <KillSwitchButton active={k.killSwitchActive} reason={k.killSwitchReason} onChanged={() => void controls.refresh()} />
          </div>
        )}
        <ul className="mt-4 list-disc space-y-1 pl-5 text-xs text-slate-400">
          <li>Activating pauses every configuration and blocks queued child orders immediately.</li>
          <li>It never cancels open orders and never squares off positions.</li>
          <li>Releasing requires your password and does not resume anything — re-activate configurations individually.</li>
        </ul>
      </Panel>

      <Panel title="Limits per configuration and group" subtitle="Account-level limits are set on the Accounts page. When several limits apply, the strictest wins." bodyClass="p-0">
        {(settings.loading && !settings.data) || (configs.loading && !configs.data) ? <div className="px-4"><Loading /></div> : rows.length === 0 ? <p className="p-4 text-sm text-slate-500">Create a configuration or group first.</p> : (
          <Table>
            <thead><tr><Th>Scope</Th><Th className="text-right">Max qty / order</Th><Th className="text-right">Max order value</Th><Th className="text-right">Max open exposure</Th><Th className="text-right">Max daily loss</Th><Th>Exchanges</Th><Th></Th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.kind + r.id}>
                  <Td><Badge tone={r.kind === 'configuration' ? 'violet' : 'slate'}>{r.kind === 'configuration' ? 'Config' : 'Group'}</Badge> <span className="ml-1">{r.name}</span>{r.s && !r.s.enabled && <Badge className="ml-2">limits off</Badge>}</Td>
                  <Td className="text-right tabular-nums">{fmtNum(r.s?.maxOrderQuantity)}</Td>
                  <Td className="text-right tabular-nums">{r.s?.maxOrderValue ? `₹${fmtNum(r.s.maxOrderValue)}` : '—'}</Td>
                  <Td className="text-right tabular-nums">{r.s?.maxOpenExposure ? `₹${fmtNum(r.s.maxOpenExposure)}` : '—'}</Td>
                  <Td className="text-right tabular-nums">{r.s?.maxDailyLoss ? `₹${fmtNum(r.s.maxDailyLoss)}` : '—'}</Td>
                  <Td className="text-xs">{r.s?.allowedExchanges.length ? r.s.allowedExchanges.join(', ') : 'All'}</Td>
                  <Td className="text-right"><Button size="sm" variant="ghost" onClick={() => setEditing(r)}>Edit</Button></Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Panel>
      <Callout tone="info" className="mt-5">
        Daily loss uses today’s realised + unrealised P&amp;L, which the worker reads from each child account’s broker position book about once a minute. Once an account reaches its limit, new orders that would increase its exposure are blocked; orders that reduce exposure are still copied. If the broker does not report P&amp;L (the paper simulator doesn’t) or the read fails, the limit cannot be checked: orders are <b>not</b> blocked, and you get a “daily loss unverifiable” alert.
      </Callout>
      <RiskModal target={editing} current={editing ? (editing.kind === 'configuration' ? byConfig.get(editing.id) : byGroup.get(editing.id)) : undefined} onClose={() => setEditing(null)} onSaved={() => void settings.refresh()} />
    </>
  );
}

function RiskModal({ target, current, onClose, onSaved }: { target: Target | null; current?: RiskRow; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({ maxOrderQuantity: '', maxOrderValue: '', maxOpenExposure: '', maxDailyLoss: '', allowedExchanges: [] as string[], enabled: true });
  useEffect(() => {
    if (!target) return;
    setF({
      maxOrderQuantity: current?.maxOrderQuantity ? String(current.maxOrderQuantity) : '',
      maxOrderValue: current?.maxOrderValue ? String(current.maxOrderValue) : '',
      maxOpenExposure: current?.maxOpenExposure ? String(current.maxOpenExposure) : '',
      maxDailyLoss: current?.maxDailyLoss ? String(current.maxDailyLoss) : '',
      allowedExchanges: current?.allowedExchanges ?? [],
      enabled: current?.enabled ?? true,
    });
  }, [target, current]);
  const n = (s: string) => (s.trim() === '' ? null : Number(s));
  const save = useAction(() =>
    api.put('/risk-settings', {
      ...(target!.kind === 'configuration' ? { configurationId: target!.id } : { groupId: target!.id }),
      maxOrderQuantity: n(f.maxOrderQuantity),
      maxOrderValue: n(f.maxOrderValue),
      maxOpenExposure: n(f.maxOpenExposure),
      maxDailyLoss: n(f.maxDailyLoss),
      allowedExchanges: f.allowedExchanges,
      enabled: f.enabled,
    }),
  );
  return (
    <Modal open={!!target} onClose={onClose} title={`Risk limits — ${target?.name ?? ''}`}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={save.pending} onClick={async () => { if (await save.run()) { toast('ok', 'Risk limits saved'); onSaved(); onClose(); } }}>Save limits</Button></>}>
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Max quantity per child order"><Input type="number" min={1} value={f.maxOrderQuantity} onChange={(e) => setF({ ...f, maxOrderQuantity: e.target.value })} placeholder="No cap" /></Field>
          <Field label="Max order value (₹)"><Input type="number" min={0} value={f.maxOrderValue} onChange={(e) => setF({ ...f, maxOrderValue: e.target.value })} placeholder="No cap" /></Field>
          <Field label="Max open exposure per account (₹)"><Input type="number" min={0} value={f.maxOpenExposure} onChange={(e) => setF({ ...f, maxOpenExposure: e.target.value })} placeholder="No cap" /></Field>
          <Field label="Max daily loss per account (₹)"><Input type="number" min={0} value={f.maxDailyLoss} onChange={(e) => setF({ ...f, maxDailyLoss: e.target.value })} placeholder="No cap" /></Field>
        </div>
        <Field label="Allowed exchanges" hint="None selected = all allowed">
          <div className="flex flex-wrap gap-3 pt-1">
            {EXCHANGES.map((x) => (
              <Checkbox key={x} checked={f.allowedExchanges.includes(x)} onChange={(v) => setF({ ...f, allowedExchanges: v ? [...f.allowedExchanges, x] : f.allowedExchanges.filter((y) => y !== x) })} label={x} />
            ))}
          </div>
        </Field>
        <Checkbox checked={f.enabled} onChange={(v) => setF({ ...f, enabled: v })} label="Enforce these limits" />
        <ErrorBanner error={save.error} />
      </div>
    </Modal>
  );
}
