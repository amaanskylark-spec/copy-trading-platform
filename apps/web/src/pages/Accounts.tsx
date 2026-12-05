import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type ApiError } from '../lib/api';
import { useAction, useResource } from '../lib/hooks';
import type { Account, BrokerAuthInfo } from '../lib/types';
import { BROKER_INFO, credentialProblems, type BrokerName, type CredentialField } from '@ct/shared';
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

  // Coming back from a broker login page: /accounts?broker_auth=ok|error&account=…&message=…
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const result = q.get('broker_auth');
    if (!result) return;
    if (result === 'ok') toast('ok', 'Broker login complete: account connected');
    else toast('error', q.get('message') || 'Broker login failed');
    window.history.replaceState(null, '', window.location.pathname);
    refresh();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <PageHeader
        title="Broker accounts"
        subtitle="Your master account and the child accounts that copy it. Credentials are encrypted on the server and never sent back to the browser."
        actions={<Button variant="primary" onClick={() => setAdding(true)}>Add account</Button>}
      />
      <div className="mb-4"><Tabs value={tab} onChange={setTab} items={[{ value: 'ALL', label: 'All' }, { value: 'MASTER', label: 'Master' }, { value: 'CHILD', label: 'Children' }]} /></div>
      {accounts.loading && !accounts.data ? <Loading /> : accounts.error ? <ErrorBanner error={accounts.error} /> : list.length === 0 ? (
        <EmptyState title="No accounts" action={<Button variant="primary" onClick={() => setAdding(true)}>Add account</Button>}>Add a paper account to try things out, or connect Angel One, Zerodha, Upstox, Fyers or Dhan with your own API app.</EmptyState>
      ) : (
        <div className="overflow-hidden rounded-xl border border-ink-700 bg-ink-900">
          <Table>
            <thead><tr><Th>Account</Th><Th>Role</Th><Th>Connection</Th><Th>Copying</Th><Th>Quantity override</Th><Th>Limits</Th><Th className="text-right">Actions</Th></tr></thead>
            <tbody>
              {list.map((a) => (
                <tr key={a.id} className="hover:bg-ink-850">
                  <Td>
                    <div className="font-medium">{a.displayName}</div>
                    <div className="font-mono text-[11px] text-slate-500">{a.clientCodeMasked} · {brokerLabel(a.broker)}</div>
                    {a.broker !== 'PAPER' && a.displayNameSource === 'BROKER' && (
                      <div className="text-[10px] text-slate-500" title="The name follows the broker profile. Rename it in Settings to pin your own.">{a.brokerProfileName ? 'name from broker' : 'name fills in on connect'}</div>
                    )}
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
      <Callout tone="info" className="mt-5" title="Broker API requirements">
        From April 2026, API orders at every broker must come from a static IP registered for each client in the broker’s API app (a static IP may be shared only within a family as defined by SEBI). Sessions expire daily: Angel One and Dhan reconnect with PIN + TOTP; Zerodha, Upstox and Fyers need a “Login with …” in the browser each trading day.
      </Callout>
      <AddAccountModal open={adding} onClose={() => setAdding(false)} onAdded={refresh} />
      <AccountSettingsModal account={editing} onClose={() => setEditing(null)} onSaved={refresh} />
      <ConnectionModal account={connecting} onClose={() => setConnecting(null)} onChanged={refresh} />
    </>
  );
}

type Creds = Partial<Record<CredentialField, string>>;

const BROKER_ORDER: BrokerName[] = ['PAPER', 'ANGEL_ONE', 'ZERODHA', 'UPSTOX', 'FYERS', 'DHAN'];

export function brokerLabel(b: BrokerName) {
  return BROKER_INFO[b].shortLabel;
}

/** Only send fields the user actually typed. */
function filledCreds(c: Creds): Creds {
  return Object.fromEntries(Object.entries(c).filter(([, v]) => v && v.trim() !== '').map(([k, v]) => [k, v!.trim()]));
}

function CredentialsFields({ broker, value, onChange, optional }: { broker: BrokerName; value: Creds; onChange: (v: Creds) => void; optional?: boolean }) {
  const info = BROKER_INFO[broker];
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {info.credentialFields.map((fs) => (
        <Field key={fs.key} label={fs.label} hint={fs.help}>
          <Input
            type={fs.secret && fs.key !== 'apiKey' ? 'password' : 'text'}
            autoComplete={fs.key === 'pin' ? 'new-password' : 'off'}
            value={value[fs.key] ?? ''}
            onChange={(e) => onChange({ ...value, [fs.key]: e.target.value })}
            placeholder={optional ? 'unchanged' : fs.required ? '' : 'optional'}
          />
        </Field>
      ))}
    </div>
  );
}

function useBrokerAuthInfo(enabled: boolean) {
  return useResource(() => (enabled ? api.get<BrokerAuthInfo>('/accounts/broker-auth-info') : Promise.resolve(null)), [enabled]);
}

/** The redirect URL the user must paste into the broker's developer console. */
function RedirectUriNote({ broker }: { broker: BrokerName }) {
  const info = useBrokerAuthInfo(BROKER_INFO[broker].authType === 'OAUTH');
  const uri = info.data?.redirectUris[broker];
  if (BROKER_INFO[broker].authType !== 'OAUTH') return null;
  return (
    <Callout tone="info" title={`${brokerLabel(broker)} app setup`}>
      <p>Create an app at <span className="font-mono">{BROKER_INFO[broker].developerConsole}</span> and set its redirect URL to exactly:</p>
      <p className="mt-1 break-all rounded bg-ink-950/60 px-2 py-1 font-mono text-xs">{uri ?? '…'}</p>
      {info.data && !info.data.publicBaseUrlConfigured && (
        <p className="mt-1 text-xs opacity-80">Derived from this page’s address. On a server, set PUBLIC_BASE_URL so the URL stays stable.</p>
      )}
      <p className="mt-1 text-xs opacity-80">{BROKER_INFO[broker].sessionNote}</p>
    </Callout>
  );
}

function AddAccountModal({ open, onClose, onAdded }: { open: boolean; onClose: () => void; onAdded: () => void }) {
  const toast = useToast();
  const empty = { broker: 'PAPER' as BrokerName, accountRole: 'CHILD' as 'CHILD' | 'MASTER', clientCode: '', displayName: '', automationEligible: false, creds: {} as Creds };
  const [f, setF] = useState(empty);
  useEffect(() => { if (open) setF(empty); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const info = BROKER_INFO[f.broker];
  const problems = f.broker === 'PAPER' ? [] : credentialProblems(f.broker, filledCreds(f.creds));
  const add = useAction(() =>
    api.post<Account>('/accounts', {
      broker: f.broker,
      accountRole: f.accountRole,
      clientCode: f.clientCode,
      ...(f.displayName.trim() ? { displayName: f.displayName.trim() } : {}),
      automationEligible: f.accountRole === 'CHILD' ? f.automationEligible : false,
      ...(f.broker !== 'PAPER' ? { credentials: filledCreds(f.creds) } : {}),
    }),
  );
  const next = (a: Account) =>
    a.broker === 'PAPER' ? '' : a.authType === 'OAUTH' ? `Next: Connect → Login with ${brokerLabel(a.broker)}.` : 'Next: Connect to verify the credentials.';
  return (
    <Modal open={open} onClose={onClose} size="lg" title="Add broker account"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={add.pending} disabled={!f.clientCode || problems.length > 0} onClick={async () => { const a = await add.run(); if (a) { toast('ok', `${a.displayName} added. ${next(a)}`); onAdded(); onClose(); } }}>Add account</Button></>}>
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Broker">
            <Select value={f.broker} onChange={(e) => setF({ ...f, broker: e.target.value as BrokerName, creds: {} })}>
              {BROKER_ORDER.map((b) => <option key={b} value={b}>{BROKER_INFO[b].label}</option>)}
            </Select>
          </Field>
          <Field label="Role">
            <Select value={f.accountRole} onChange={(e) => setF({ ...f, accountRole: e.target.value as typeof f.accountRole })}>
              <option value="CHILD">Child (receives copies)</option>
              <option value="MASTER">Master (source of orders)</option>
            </Select>
          </Field>
          <Field label={info.clientCodeLabel} hint={info.clientCodeHelp}><Input value={f.clientCode} onChange={(e) => setF({ ...f, clientCode: e.target.value.toUpperCase() })} autoComplete="off" /></Field>
          <Field label="Display name (optional)" hint={f.broker === 'PAPER' ? 'Leave empty for an automatic name.' : `Leave empty to use the account holder’s name from ${info.shortLabel} — filled in when you connect. You can rename it anytime.`}>
            <Input value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value })} placeholder={f.broker === 'PAPER' ? 'e.g. Spouse — equity' : `Use name from ${info.shortLabel}`} />
          </Field>
        </div>
        {f.broker !== 'PAPER' && (
          <>
            <CredentialsFields broker={f.broker} value={f.creds} onChange={(creds) => setF({ ...f, creds })} />
            {info.credentialAlternatives && <p className="text-xs text-slate-500">Either fill the PIN (+ TOTP secret, so daily reconnects are automatic) or paste an access token.</p>}
            <RedirectUriNote broker={f.broker} />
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
  const [creds, setCreds] = useState<Creds>({});
  const [useBrokerName, setUseBrokerName] = useState(false);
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
    setCreds({});
    setUseBrokerName(false);
    setConfirmDelete(false);
  }, [account]);
  const n = (k: string) => (String(f[k] ?? '').trim() === '' ? null : Number(f[k]));
  const save = useAction(() => {
    const isChild = account!.accountRole === 'CHILD';
    const body: Record<string, unknown> = {};
    const typed = String(f.displayName ?? '').trim();
    if (useBrokerName) body.useBrokerName = true;
    else if (typed && typed !== account!.displayName) body.displayName = typed;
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
    const c = filledCreds(creds);
    if (account!.broker !== 'PAPER' && Object.keys(c).length > 0) body.credentials = c;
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
        <div>
          <Field
            label="Display name"
            hint={
              account.broker === 'PAPER'
                ? undefined
                : useBrokerName
                  ? `Will follow the ${brokerLabel(account.broker)} profile name${account.brokerProfileName ? ` (“${account.brokerProfileName}”)` : ' (filled in on the next connect)'}.`
                  : account.displayNameSource === 'BROKER'
                    ? `Following the ${brokerLabel(account.broker)} profile name. Type a new name to pin your own; it will never be overwritten.`
                    : 'Your own name; connecting never overwrites it.'
            }
          >
            <Input value={useBrokerName ? account.brokerProfileName ?? account.displayName : String(f.displayName ?? '')} disabled={useBrokerName} onChange={(e) => setF({ ...f, displayName: e.target.value })} />
          </Field>
          {account.broker !== 'PAPER' && account.displayNameSource === 'USER' && (
            <Button size="sm" variant="ghost" className="mt-1" onClick={() => setUseBrokerName(!useBrokerName)}>
              {useBrokerName ? 'Keep my own name' : `Use name from ${brokerLabel(account.broker)}${account.brokerProfileName ? ` (${account.brokerProfileName})` : ''}`}
            </Button>
          )}
        </div>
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
        {account.broker !== 'PAPER' && (
          <fieldset>
            <legend className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">Replace {brokerLabel(account.broker)} API credentials</legend>
            <p className="mb-2 text-xs text-slate-500">Stored: {account.hasCredentials ? 'yes (encrypted)' : 'no'}. Leave blank to keep the current credentials. Replacing them ends the current session.</p>
            <CredentialsFields broker={account.broker} value={creds} onChange={setCreds} optional />
            <div className="mt-3"><RedirectUriNote broker={account.broker} /></div>
          </fieldset>
        )}
        {confirmDelete && <Callout tone="danger">Deleting wipes stored credentials and sessions. Order and copy history is kept. The server refuses if the account is the master of a configuration or selected in an active one.</Callout>}
        <ErrorBanner error={save.error ?? del.error} />
        {!save.error && <DeleteBlockers error={del.error} onNavigate={onClose} />}
      </div>
    </Modal>
  );
}

/** Lists the configurations that block an account delete, with links to them (from the 409 details). */
function DeleteBlockers({ error, onNavigate }: { error: ApiError | null; onNavigate: () => void }) {
  if (!error || (error.code !== 'ACCOUNT_IN_USE' && error.code !== 'PAUSE_REQUIRED')) return null;
  const configs = (error.details as { configurations?: { id: string; name: string; enabled: boolean }[] } | undefined)?.configurations ?? [];
  if (!configs.length) return null;
  const master = error.code === 'ACCOUNT_IN_USE';
  return (
    <Callout tone="info" title={master ? 'To delete this master account' : 'To delete this account'}>
      <ol className="ml-4 list-decimal space-y-1 text-sm">
        {master ? (
          <>
            <li>Open the configuration below. If it is active, <b>Pause</b> it (pausing never exits positions or cancels orders).</li>
            <li>Scroll to <b>Delete configuration</b> → <b>Delete…</b>. Its events, tasks, orders and audit history are kept.</li>
            <li>Come back here and delete the account.</li>
          </>
        ) : (
          <>
            <li>Open the configuration below and <b>Pause</b> it.</li>
            <li>Come back here and delete the account. It is then removed from that configuration's selection.</li>
          </>
        )}
      </ol>
      <div className="mt-2 flex flex-wrap gap-2">
        {configs.map((c) => (
          <Link key={c.id} to={`/configurations/${c.id}`} onClick={onNavigate} className="rounded-md border border-sky-500/40 px-2 py-1 text-xs text-sky-200 hover:bg-sky-500/10">
            {c.name} <span className="text-slate-400">· {c.enabled ? 'active' : 'paused'}</span> →
          </Link>
        ))}
      </div>
      {master && <p className="mt-2 text-xs text-slate-400">A configuration’s master account cannot be changed. To keep copying with a different master, create a new configuration for it.</p>}
    </Callout>
  );
}

function ConnectionModal({ account, onClose, onChanged }: { account: Account | null; onClose: () => void; onChanged: () => void }) {
  const toast = useToast();
  const [totp, setTotp] = useState('');
  const [error, setError] = useState<ApiError | null>(null);
  const [needTotp, setNeedTotp] = useState(false);
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  useEffect(() => { setTotp(''); setError(null); setNeedTotp(false); setLoginUrl(null); }, [account]);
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
  const oauth = useAction(async () => {
    // Open the tab synchronously (inside the click) so popup blockers allow it; navigate it once we have the URL.
    const tab = window.open('about:blank', '_blank');
    try {
      const r = await api.post<{ url: string; redirectUri: string }>(`/accounts/${account!.id}/oauth/start`);
      setLoginUrl(r.url);
      if (tab) {
        tab.opener = null;
        tab.location.href = r.url;
      }
      setError(null);
      return r;
    } catch (e) {
      tab?.close();
      setError(e as ApiError);
      throw e;
    }
  });
  const disconnect = useAction(() => api.post<Account>(`/accounts/${account!.id}/disconnect`));
  if (!account) return null;
  const info = BROKER_INFO[account.broker];
  const isOauth = account.authType === 'OAUTH';
  const canRenew = isOauth && account.broker === 'FYERS' && account.connectionStatus !== 'NOT_VERIFIED';
  return (
    <Modal open={!!account} onClose={onClose} size="sm" title={`${account.displayName} — connection`}
      footer={
        <>
          {account.connectionStatus === 'CONNECTED' && (
            <Button variant="ghost" className="mr-auto" loading={disconnect.pending} onClick={async () => { if (await disconnect.run()) { toast('info', 'Disconnected'); onChanged(); onClose(); } }}>Disconnect</Button>
          )}
          <Button variant="ghost" onClick={onClose}>Close</Button>
          {canRenew && (
            <Button variant="ghost" loading={connect.pending} onClick={async () => { const r = await connect.run(); if (r) { toast('ok', `${r.displayName} session renewed`); onChanged(); onClose(); } }}>Renew session</Button>
          )}
          {isOauth ? (
            <Button variant="primary" loading={oauth.pending} disabled={!account.hasCredentials} onClick={() => void oauth.run()}>Login with {info.shortLabel}</Button>
          ) : (
            <Button variant="primary" loading={connect.pending} disabled={needTotp && !/^\d{6}$/.test(totp)} onClick={async () => { const r = await connect.run(); if (r) { toast('ok', `${r.displayName} connected`); onChanged(); onClose(); } }}>
              {account.connectionStatus === 'CONNECTED' ? 'Reconnect' : 'Connect & verify'}
            </Button>
          )}
        </>
      }>
      <div className="space-y-3">
        <div className="flex items-center gap-2 text-sm">Status: <ConnectionBadge status={account.connectionStatus} /></div>
        {account.connectionMessage && <p className="text-xs text-slate-400">{account.connectionMessage}</p>}
        {account.brokerProfileName && <p className="text-xs text-slate-400">Name at {info.shortLabel}: <span className="text-slate-200">{account.brokerProfileName}</span></p>}
        {account.broker === 'PAPER' ? (
          <p className="text-sm text-slate-400">Paper accounts connect instantly and trade against the internal simulator.</p>
        ) : isOauth ? (
          <>
            <p className="text-sm text-slate-400">
              You log in on {info.shortLabel}’s own page; this app only receives a session token. {info.sessionNote}
            </p>
            {loginUrl && (
              <Callout tone="info">
                Finish the login in the new tab; this page updates automatically. Tab didn’t open?{' '}
                <a className="underline" href={loginUrl} target="_blank" rel="noreferrer noopener">Open the {info.shortLabel} login</a>.
              </Callout>
            )}
            {canRenew && <p className="text-xs text-slate-500">“Renew session” uses the stored refresh token and PIN (valid ~15 days) without a browser login.</p>}
          </>
        ) : (
          <Field label="TOTP code (6 digits)" hint={account.broker === 'DHAN' ? 'Not needed if a TOTP secret or a valid access token is stored.' : 'Required unless a TOTP secret is stored for this account.'}>
            <Input inputMode="numeric" maxLength={6} value={totp} onChange={(e) => setTotp(e.target.value.replace(/\D/g, ''))} autoComplete="one-time-code" />
          </Field>
        )}
        <ErrorBanner error={error ?? disconnect.error} />
      </div>
    </Modal>
  );
}
