import { useEffect, useState } from 'react';
import { api, type ApiError } from '../lib/api';
import { useAction, useResource } from '../lib/hooks';
import type { Account } from '../lib/types';
import { fmtAgo, fmtNum } from '../lib/format';
import { Badge, Button, Callout, Checkbox, ConnectionBadge, EmptyState, ErrorBanner, Field, Input, Loading, Modal, PageHeader, Select, ServerSwitch, Table, Tabs, Td, Th, useToast } from '../components/ui';

export function AccountsPage() {
  const accounts = useResource(() => api.get<Account[]>('/accounts'), [], { topics: ['account.updated', 'group.updated'] });
  const [tab, setTab] = useState<'ALL' | 'MASTER' | 'CHILD'>('ALL');
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Account | null>(null);
  const [connecting, setConnecting] = useState<Account | null>(null);
  const toast = useToast();
  const copyToggle = useAction((a: Account) => api.patch<Account>(`/accounts/${a.id}`, { copyEnabled: !a.copyEnabled }));

  const list = (accounts.data ?? []).filter((a) => tab === 'ALL' || a.accountRole === tab);
  const refresh = () => void accounts.refresh();

  return (
    <>
      <PageHeader
        title="Broker accounts"
        subtitle="Your master account and the child accounts that copy it. Credentials are encrypted on the server and never sent back to the browser."
        actions={<Button variant="primary" onClick={() => setAdding(true)}>Add account</Button>}
      />
      <div className="mb-4"><Tabs value={tab} onChange={setTab} items={[{ value: 'ALL', label: 'All' }, { value: 'MASTER', label: 'Master' }, { value: 'CHILD', label: 'Children' }]} /></div>
      {accounts.loading && !accounts.data ? <Loading /> : accounts.error ? <ErrorBanner error={accounts.error} /> : list.length === 0 ? (
        <EmptyState title="No accounts" action={<Button variant="primary" onClick={() => setAdding(true)}>Add account</Button>}>Add a paper account to try things out, or connect an Angel One account with your SmartAPI key.</EmptyState>
      ) : (
        <div className="overflow-hidden rounded-xl border border-ink-700 bg-ink-900">
          <Table>
            <thead><tr><Th>Account</Th><Th>Role</Th><Th>Connection</Th><Th>Copying</Th><Th>Quantity override</Th><Th>Limits</Th><Th className="text-right">Actions</Th></tr></thead>
            <tbody>
              {list.map((a) => (
                <tr key={a.id} className="hover:bg-ink-850">
                  <Td>
                    <div className="font-medium">{a.displayName}</div>
                    <div className="font-mono text-[11px] text-slate-500">{a.clientCodeMasked} · {a.broker === 'PAPER' ? 'Paper' : 'Angel One'}</div>
                  </Td>
                  <Td>{a.accountRole === 'MASTER' ? <Badge tone="violet">Master</Badge> : <Badge>Child</Badge>}{a.accountRole === 'CHILD' && a.groupCount > 0 && <div className="mt-0.5 text-[11px] text-slate-500">{a.groupCount} group(s)</div>}</Td>
                  <Td>
                    <ConnectionBadge status={a.connectionStatus} />
                    {a.connectionMessage && a.connectionStatus !== 'CONNECTED' && <div className="max-w-[200px] truncate text-[11px] text-slate-500" title={a.connectionMessage}>{a.connectionMessage}</div>}
                    {a.lastSuccessfulSyncAt && <div className="text-[11px] text-slate-500">synced {fmtAgo(a.lastSuccessfulSyncAt)}</div>}
                  </Td>
                  <Td>
                    {a.accountRole === 'CHILD' ? (
                      <div className="flex items-center gap-2">
                        <ServerSwitch label={`Copying for ${a.displayName}`} on={a.copyEnabled} pending={copyToggle.pending} onToggle={async () => { const r = await copyToggle.run(a); if (r) { toast('ok', `Copying ${r.copyEnabled ? 'enabled' : 'disabled'} for ${r.displayName}`); refresh(); } }} />
                        <div className="text-[11px]">
                          {a.blocked ? <span className="text-rose-300">Blocked</span> : a.copyEligible ? <span className="text-emerald-300">Eligible</span> : <span className="text-slate-500">Not eligible</span>}
                          {a.automationEligible && <div className="text-slate-500">in “all enabled”</div>}
                        </div>
                      </div>
                    ) : <span className="text-xs text-slate-500">Source</span>}
                  </Td>
                  <Td className="tabular-nums text-xs">
                    {a.quantityModeOverride === 'FIXED' || (!a.quantityModeOverride && a.fixedQuantityOverride && !a.multiplierOverride) ? `${a.fixedQuantityOverride} lot(s)` : a.multiplierOverride ? `${a.multiplierOverride}×` : <span className="text-slate-500">—</span>}
                  </Td>
                  <Td className="text-[11px] text-slate-400">
                    {a.maxOrderQuantity && <div>max qty {fmtNum(a.maxOrderQuantity)}</div>}
                    {a.maxDailyLoss && <div>daily loss ₹{fmtNum(a.maxDailyLoss)}</div>}
                    {a.maxOpenExposure && <div>exposure ₹{fmtNum(a.maxOpenExposure)}</div>}
                    {!a.maxOrderQuantity && !a.maxDailyLoss && !a.maxOpenExposure && '—'}
                  </Td>
                  <Td className="whitespace-nowrap text-right">
                    <Button size="sm" variant="ghost" onClick={() => setConnecting(a)}>{a.connectionStatus === 'CONNECTED' ? 'Connection' : 'Connect'}</Button>
                    <Button size="sm" variant="ghost" onClick={() => setEditing(a)}>Settings</Button>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
      <ErrorBanner error={copyToggle.error} className="mt-3" />
      <Callout tone="info" className="mt-5" title="Angel One requirements">
        SmartAPI orders must originate from a static IP registered for each client (from April 2026). A static IP may be shared only within a family as defined by SEBI, with a written request to the broker. Sessions expire daily — reconnect each trading day (TOTP).
      </Callout>
      <AddAccountModal open={adding} onClose={() => setAdding(false)} onAdded={refresh} />
      <AccountSettingsModal account={editing} onClose={() => setEditing(null)} onSaved={refresh} />
      <ConnectionModal account={connecting} onClose={() => setConnecting(null)} onChanged={refresh} />
    </>
  );
}

function CredentialsFields({ value, onChange, optional }: { value: { apiKey: string; pin: string; totpSecret: string }; onChange: (v: { apiKey: string; pin: string; totpSecret: string }) => void; optional?: boolean }) {
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      <Field label="SmartAPI key"><Input autoComplete="off" value={value.apiKey} onChange={(e) => onChange({ ...value, apiKey: e.target.value })} placeholder={optional ? 'unchanged' : ''} /></Field>
      <Field label="PIN / MPIN"><Input type="password" autoComplete="new-password" value={value.pin} onChange={(e) => onChange({ ...value, pin: e.target.value })} placeholder={optional ? 'unchanged' : ''} /></Field>
      <Field label="TOTP secret (optional)" hint="If omitted, you'll enter a 6-digit code each day."><Input type="password" autoComplete="off" value={value.totpSecret} onChange={(e) => onChange({ ...value, totpSecret: e.target.value })} /></Field>
    </div>
  );
}

function AddAccountModal({ open, onClose, onAdded }: { open: boolean; onClose: () => void; onAdded: () => void }) {
  const toast = useToast();
  const empty = { broker: 'PAPER' as 'PAPER' | 'ANGEL_ONE', accountRole: 'CHILD' as 'CHILD' | 'MASTER', clientCode: '', displayName: '', automationEligible: false, creds: { apiKey: '', pin: '', totpSecret: '' } };
  const [f, setF] = useState(empty);
  useEffect(() => { if (open) setF(empty); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const add = useAction(() =>
    api.post<Account>('/accounts', {
      broker: f.broker,
      accountRole: f.accountRole,
      clientCode: f.clientCode,
      displayName: f.displayName,
      automationEligible: f.accountRole === 'CHILD' ? f.automationEligible : false,
      ...(f.broker === 'ANGEL_ONE' ? { credentials: f.creds } : {}),
    }),
  );
  return (
    <Modal open={open} onClose={onClose} size="lg" title="Add broker account"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={add.pending} disabled={!f.clientCode || !f.displayName} onClick={async () => { const a = await add.run(); if (a) { toast('ok', `${a.displayName} added. ${a.broker === 'ANGEL_ONE' ? 'Connect it to verify the credentials.' : ''}`); onAdded(); onClose(); } }}>Add account</Button></>}>
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Broker">
            <Select value={f.broker} onChange={(e) => setF({ ...f, broker: e.target.value as typeof f.broker })}>
              <option value="PAPER">Paper (simulated)</option>
              <option value="ANGEL_ONE">Angel One (SmartAPI)</option>
            </Select>
          </Field>
          <Field label="Role">
            <Select value={f.accountRole} onChange={(e) => setF({ ...f, accountRole: e.target.value as typeof f.accountRole })}>
              <option value="CHILD">Child (receives copies)</option>
              <option value="MASTER">Master (source of orders)</option>
            </Select>
          </Field>
          <Field label="Client code"><Input value={f.clientCode} onChange={(e) => setF({ ...f, clientCode: e.target.value.toUpperCase() })} autoComplete="off" /></Field>
          <Field label="Display name"><Input value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value })} placeholder="e.g. Spouse — equity" /></Field>
        </div>
        {f.broker === 'ANGEL_ONE' && (
          <>
            <CredentialsFields value={f.creds} onChange={(creds) => setF({ ...f, creds })} />
            <Callout tone="warn">Only add accounts you own or are legally authorised to operate. Credentials are stored encrypted (AES-256-GCM) and are never shown again.</Callout>
          </>
        )}
        {f.accountRole === 'CHILD' && (
          <Checkbox checked={f.automationEligible} onChange={(v) => setF({ ...f, automationEligible: v })} label="Eligible for “Automate — all enabled accounts”" description="Off by default: an account is only reached by the all-accounts scope when you opt it in." />
        )}
        <ErrorBanner error={add.error} />
      </div>
    </Modal>
  );
}

function AccountSettingsModal({ account, onClose, onSaved }: { account: Account | null; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [f, setF] = useState<Record<string, string | boolean>>({});
  const [creds, setCreds] = useState({ apiKey: '', pin: '', totpSecret: '' });
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    if (!account) return;
    setF({
      displayName: account.displayName,
      copyEnabled: account.copyEnabled,
      automationEligible: account.automationEligible,
      blocked: account.blocked,
      blockedReason: account.blockedReason ?? '',
      mode: account.quantityModeOverride ?? (account.multiplierOverride ? 'MULTIPLIER' : account.fixedQuantityOverride ? 'FIXED' : ''),
      multiplierOverride: account.multiplierOverride ? String(account.multiplierOverride) : '',
      fixedQuantityOverride: account.fixedQuantityOverride ? String(account.fixedQuantityOverride) : '',
      maxOrderQuantity: account.maxOrderQuantity ? String(account.maxOrderQuantity) : '',
      maxOpenExposure: account.maxOpenExposure ? String(account.maxOpenExposure) : '',
      maxDailyLoss: account.maxDailyLoss ? String(account.maxDailyLoss) : '',
    });
    setCreds({ apiKey: '', pin: '', totpSecret: '' });
    setConfirmDelete(false);
  }, [account]);
  const n = (k: string) => (String(f[k] ?? '').trim() === '' ? null : Number(f[k]));
  const save = useAction(() => {
    const isChild = account!.accountRole === 'CHILD';
    const body: Record<string, unknown> = { displayName: f.displayName };
    if (isChild) {
      Object.assign(body, {
        copyEnabled: f.copyEnabled,
        automationEligible: f.automationEligible,
        blocked: f.blocked,
        blockedReason: f.blocked ? (f.blockedReason as string) || null : null,
        quantityModeOverride: f.mode || null,
        multiplierOverride: f.mode === 'MULTIPLIER' ? n('multiplierOverride') : null,
        fixedQuantityOverride: f.mode === 'FIXED' ? n('fixedQuantityOverride') : null,
        maxOrderQuantity: n('maxOrderQuantity'),
        maxOpenExposure: n('maxOpenExposure'),
        maxDailyLoss: n('maxDailyLoss'),
      });
    }
    if (account!.broker === 'ANGEL_ONE' && creds.apiKey && creds.pin) body.credentials = creds;
    return api.patch<Account>(`/accounts/${account!.id}`, body);
  });
  const del = useAction(async () => { await api.del(`/accounts/${account!.id}`); return true; });
  if (!account) return null;
  const isChild = account.accountRole === 'CHILD';
  return (
    <Modal open={!!account} onClose={onClose} size="lg" title={`${account.displayName} — settings`}
      footer={
        <>
          {confirmDelete ? (
            <Button variant="danger" className="mr-auto" loading={del.pending} onClick={async () => { if (await del.run()) { toast('ok', 'Account removed'); onSaved(); onClose(); } }}>Confirm delete</Button>
          ) : (
            <Button variant="ghost" className="mr-auto text-rose-300" onClick={() => setConfirmDelete(true)}>Delete account…</Button>
          )}
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={save.pending} onClick={async () => { if (await save.run()) { toast('ok', 'Account updated'); onSaved(); onClose(); } }}>Save</Button>
        </>
      }>
      <div className="space-y-5">
        <Field label="Display name"><Input value={String(f.displayName ?? '')} onChange={(e) => setF({ ...f, displayName: e.target.value })} /></Field>
        {isChild && (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <Checkbox checked={!!f.copyEnabled} onChange={(v) => setF({ ...f, copyEnabled: v })} label="Copying enabled" description="Off = this account never receives copies, in any configuration." />
              <Checkbox checked={!!f.automationEligible} onChange={(v) => setF({ ...f, automationEligible: v })} label="Include in “all enabled accounts”" />
              <Checkbox checked={!!f.blocked} onChange={(v) => setF({ ...f, blocked: v })} label="Risk block" description="Blocks all copies until cleared." />
              {f.blocked && <Field label="Block reason"><Input value={String(f.blockedReason ?? '')} onChange={(e) => setF({ ...f, blockedReason: e.target.value })} /></Field>}
            </div>
            <fieldset>
              <legend className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">Account quantity override</legend>
              <p className="mb-2 text-xs text-slate-500">Overrides the group default in every group. A group-member override still takes precedence.</p>
              <div className="grid gap-3 sm:grid-cols-3">
                <Field label="Rule">
                  <Select value={String(f.mode ?? '')} onChange={(e) => setF({ ...f, mode: e.target.value })}>
                    <option value="">No override</option>
                    <option value="MULTIPLIER">Multiplier</option>
                    <option value="FIXED">Fixed lots</option>
                  </Select>
                </Field>
                {f.mode === 'MULTIPLIER' && <Field label="Multiplier"><Input type="number" step="0.01" min={0.01} value={String(f.multiplierOverride)} onChange={(e) => setF({ ...f, multiplierOverride: e.target.value })} /></Field>}
                {f.mode === 'FIXED' && <Field label="Lots"><Input type="number" min={1} value={String(f.fixedQuantityOverride)} onChange={(e) => setF({ ...f, fixedQuantityOverride: e.target.value })} /></Field>}
              </div>
            </fieldset>
            <fieldset>
              <legend className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">Account risk limits</legend>
              <div className="grid gap-3 sm:grid-cols-3">
                <Field label="Max qty per order"><Input type="number" min={1} value={String(f.maxOrderQuantity)} onChange={(e) => setF({ ...f, maxOrderQuantity: e.target.value })} placeholder="No cap" /></Field>
                <Field label="Max open exposure (₹)"><Input type="number" min={0} value={String(f.maxOpenExposure)} onChange={(e) => setF({ ...f, maxOpenExposure: e.target.value })} placeholder="No cap" /></Field>
                <Field label="Max daily loss (₹)"><Input type="number" min={0} value={String(f.maxDailyLoss)} onChange={(e) => setF({ ...f, maxDailyLoss: e.target.value })} placeholder="No cap" /></Field>
              </div>
            </fieldset>
          </>
        )}
        {account.broker === 'ANGEL_ONE' && (
          <fieldset>
            <legend className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">Replace SmartAPI credentials</legend>
            <p className="mb-2 text-xs text-slate-500">Stored: {account.hasCredentials ? 'yes (encrypted)' : 'no'}. Leave blank to keep the current credentials.</p>
            <CredentialsFields value={creds} onChange={setCreds} optional />
          </fieldset>
        )}
        {confirmDelete && <Callout tone="danger">Deleting wipes stored credentials and sessions. Order and copy history is kept. The server refuses if the account is the master of a configuration or selected in an active one.</Callout>}
        <ErrorBanner error={save.error ?? del.error} />
      </div>
    </Modal>
  );
}

function ConnectionModal({ account, onClose, onChanged }: { account: Account | null; onClose: () => void; onChanged: () => void }) {
  const toast = useToast();
  const [totp, setTotp] = useState('');
  const [error, setError] = useState<ApiError | null>(null);
  const [needTotp, setNeedTotp] = useState(false);
  useEffect(() => { setTotp(''); setError(null); setNeedTotp(false); }, [account]);
  const connect = useAction(async () => {
    try {
      const r = await api.post<Account>(`/accounts/${account!.id}/${account!.connectionStatus === 'NOT_VERIFIED' ? 'verify' : 'reconnect'}`, totp ? { totp } : {});
      setError(null);
      return r;
    } catch (e) {
      const err = e as ApiError;
      if (err.code === 'TOTP_REQUIRED') setNeedTotp(true);
      setError(err);
      onChanged();
      throw e;
    }
  });
  const disconnect = useAction(() => api.post<Account>(`/accounts/${account!.id}/disconnect`));
  if (!account) return null;
  return (
    <Modal open={!!account} onClose={onClose} size="sm" title={`${account.displayName} — connection`}
      footer={
        <>
          {account.connectionStatus === 'CONNECTED' && (
            <Button variant="ghost" className="mr-auto" loading={disconnect.pending} onClick={async () => { if (await disconnect.run()) { toast('info', 'Disconnected'); onChanged(); onClose(); } }}>Disconnect</Button>
          )}
          <Button variant="ghost" onClick={onClose}>Close</Button>
          <Button variant="primary" loading={connect.pending} disabled={needTotp && !/^\d{6}$/.test(totp)} onClick={async () => { const r = await connect.run(); if (r) { toast('ok', `${r.displayName} connected`); onChanged(); onClose(); } }}>
            {account.connectionStatus === 'CONNECTED' ? 'Reconnect' : 'Connect & verify'}
          </Button>
        </>
      }>
      <div className="space-y-3">
        <div className="flex items-center gap-2 text-sm">Status: <ConnectionBadge status={account.connectionStatus} /></div>
        {account.connectionMessage && <p className="text-xs text-slate-400">{account.connectionMessage}</p>}
        {account.broker === 'ANGEL_ONE' ? (
          <Field label="TOTP code (6 digits)" hint="Required unless a TOTP secret is stored for this account.">
            <Input inputMode="numeric" maxLength={6} value={totp} onChange={(e) => setTotp(e.target.value.replace(/\D/g, ''))} autoComplete="one-time-code" />
          </Field>
        ) : (
          <p className="text-sm text-slate-400">Paper accounts connect instantly and trade against the internal simulator.</p>
        )}
        <ErrorBanner error={error ?? disconnect.error} />
      </div>
    </Modal>
  );
}
