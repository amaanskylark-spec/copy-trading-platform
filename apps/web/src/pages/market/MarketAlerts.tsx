import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { MARKET_ALERT_LABEL, MARKET_ALERT_TYPES, type MarketAlertType, type MarketQuote } from '@ct/shared';
import { api } from '../../lib/api';
import { useAction, useResource } from '../../lib/hooks';
import { useLiveQuotes, type MarketMeta } from '../../lib/market';
import { fmtCompact, fmtDateTime, fmtPx } from '../../lib/format';
import { Badge, Button, Callout, EmptyState, ErrorBanner, Field, Input, Loading, Modal, PageHeader, Pager, Panel, Select, ServerSwitch, Table, Tabs, Td, Th, useToast } from '../../components/ui';
import { FeedBanner, MarketHeaderBadges, SymbolSearch, type SearchHit } from '../../components/market/MarketUI';

interface AlertDto {
  id: string;
  symbol: string;
  exchange: string;
  token: string;
  kind: 'STOCK' | 'INDEX';
  type: MarketAlertType;
  threshold: number;
  direction: 'UP' | 'DOWN' | 'EITHER';
  repeat: 'ONCE' | 'DAILY';
  enabled: boolean;
  status: 'ACTIVE' | 'TRIGGERED' | 'EXPIRED';
  note: string | null;
  expiresAt: string | null;
  referenceLevel: number | null;
  lastTriggeredAt: string | null;
  createdAt: string;
  quote: MarketQuote | null;
}

interface HistoryDto {
  id: string;
  alertId: string | null;
  symbol: string;
  type: MarketAlertType;
  threshold: number;
  observedValue: number;
  message: string;
  sessionDate: string;
  triggeredAt: string;
  readAt: string | null;
}

export function describeAlert(a: { type: MarketAlertType; threshold: number; direction: string }) {
  switch (a.type) {
    case 'PRICE_ABOVE':
      return `Price ≥ ${fmtPx(a.threshold)}`;
    case 'PRICE_BELOW':
      return `Price ≤ ${fmtPx(a.threshold)}`;
    case 'PERCENT_CHANGE':
      return `${a.direction === 'UP' ? 'Up' : a.direction === 'DOWN' ? 'Down' : 'Moves'} ≥ ${a.threshold}% vs prev close`;
    case 'DAY_HIGH_BREAKOUT':
      return `Breaks day high${a.threshold ? ` by ${a.threshold}%` : ''}`;
    case 'DAY_LOW_BREAKDOWN':
      return `Breaks day low${a.threshold ? ` by ${a.threshold}%` : ''}`;
    case 'INDEX_LEVEL_CROSS':
      return `Crosses ${fmtPx(a.threshold)}${a.direction === 'UP' ? ' upward' : a.direction === 'DOWN' ? ' downward' : ''}`;
    case 'VOLUME_ABOVE':
      return `Volume ≥ ${fmtCompact(a.threshold)}`;
  }
}

const STATUS_TONE = { ACTIVE: 'green', TRIGGERED: 'amber', EXPIRED: 'slate' } as const;

export function MarketAlertsPage() {
  const [tab, setTab] = useState<'alerts' | 'history'>('alerts');
  const r = useResource(() => api.list<AlertDto>('/market-alerts') as unknown as Promise<{ data: AlertDto[]; meta: MarketMeta }>, [], { topics: ['market.alert'], intervalMs: 30_000 });
  const [hPage, setHPage] = useState(1);
  const h = useResource(() => api.list<HistoryDto>('/market-alerts/history', { page: hPage, pageSize: 30 }) as unknown as Promise<{ data: HistoryDto[]; meta: { total: number; unread: number; page: number; pageSize: number } }>, [hPage], { topics: ['market.alert'] });
  const [createOpen, setCreateOpen] = useState(false);
  const [edit, setEdit] = useState<AlertDto | null>(null);
  const toast = useToast();
  const meta = r.data?.meta;
  const alerts = r.data?.data ?? [];
  const live = useLiveQuotes(alerts.map((a) => a.quote), meta?.market);

  const patch = useAction(async (id: string, body: Record<string, unknown>) => {
    await api.patch(`/market-alerts/${id}`, body);
    void r.refresh();
  });
  const remove = useAction(async (a: AlertDto) => {
    await api.del(`/market-alerts/${a.id}`);
    toast('info', 'Alert deleted');
    void r.refresh();
  });
  const markRead = useAction(async () => {
    await api.post('/market-alerts/history/read', {});
    void h.refresh();
  });

  return (
    <>
      <PageHeader
        title="Market Alerts"
        subtitle="Evaluated by the market-data worker on the server, so alerts fire even when this browser is closed. Delivered in-app; alerts never place orders."
        actions={
          <div className="flex items-center gap-2">
            <MarketHeaderBadges meta={meta} />
            <Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
              New alert
            </Button>
          </div>
        }
      />
      <FeedBanner feed={meta?.feed} status={meta?.market} className="mb-4" />
      <div className="mb-3">
        <Tabs
          value={tab}
          onChange={setTab}
          items={[
            { value: 'alerts', label: `Alerts (${alerts.length})` },
            { value: 'history', label: <>History{h.data?.meta.unread ? <Badge tone="amber" className="ml-1.5">{h.data.meta.unread} new</Badge> : null}</> },
          ]}
        />
      </div>
      <ErrorBanner error={r.error ?? patch.error ?? remove.error} className="mb-3" />
      {tab === 'alerts' ? (
        r.loading && !r.data ? (
          <Loading />
        ) : alerts.length === 0 ? (
          <EmptyState title="No market alerts" action={<Button variant="primary" onClick={() => setCreateOpen(true)}>Create an alert</Button>}>
            Get notified when a stock or index crosses a level, breaks its day high/low, moves by a percentage, or trades above a volume.
          </EmptyState>
        ) : (
          <Panel bodyClass="p-0">
            <Table>
              <thead>
                <tr>
                  <Th>Instrument</Th>
                  <Th>Condition</Th>
                  <Th className="text-right">Current</Th>
                  <Th>Repeat</Th>
                  <Th>Status</Th>
                  <Th>Expires</Th>
                  <Th>Last triggered</Th>
                  <Th>Enabled</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>
                {alerts.map((a, i) => {
                  const q = live[i];
                  return (
                    <tr key={a.id}>
                      <Td>
                        <Link to={a.kind === 'INDEX' ? `/market/indices/${a.symbol}` : `/market/stocks/${a.symbol}`} className="font-mono text-xs font-semibold text-white hover:underline">
                          {a.symbol}
                        </Link>
                        {a.note && <div className="max-w-[12rem] truncate text-[11px] text-slate-500">{a.note}</div>}
                      </Td>
                      <Td className="text-sm">
                        <div className="text-slate-200">{describeAlert(a)}</div>
                        <div className="text-[11px] text-slate-500">
                          {MARKET_ALERT_LABEL[a.type]}
                          {a.referenceLevel != null && (a.type === 'DAY_HIGH_BREAKOUT' || a.type === 'DAY_LOW_BREAKDOWN') && ` · armed at ${fmtPx(a.referenceLevel)}`}
                        </div>
                      </Td>
                      <Td className="text-right tabular-nums text-slate-300">{a.type === 'VOLUME_ABOVE' ? fmtCompact(q?.volume) : a.type === 'PERCENT_CHANGE' ? (q?.changePct != null ? `${q.changePct.toFixed(2)}%` : '—') : fmtPx(q?.ltp)}</Td>
                      <Td className="text-xs text-slate-400">{a.repeat === 'DAILY' ? 'Once per session' : 'Once'}</Td>
                      <Td>
                        <Badge tone={STATUS_TONE[a.status]}>{a.status.toLowerCase()}</Badge>
                      </Td>
                      <Td className="text-xs text-slate-400">{a.expiresAt ? fmtDateTime(a.expiresAt) : 'Never'}</Td>
                      <Td className="text-xs text-slate-400">{a.lastTriggeredAt ? fmtDateTime(a.lastTriggeredAt) : '—'}</Td>
                      <Td>
                        <ServerSwitch on={a.enabled} pending={patch.pending} label={`Enable alert ${a.symbol}`} onToggle={() => void patch.run(a.id, { enabled: !a.enabled })} />
                      </Td>
                      <Td className="whitespace-nowrap text-right">
                        {a.status !== 'ACTIVE' && (
                          <Button size="sm" variant="ghost" onClick={() => void patch.run(a.id, { rearm: true, ...(a.status === 'EXPIRED' ? { expiresAt: null } : {}) })}>
                            Re-arm
                          </Button>
                        )}
                        <Button size="sm" variant="ghost" onClick={() => setEdit(a)}>
                          Edit
                        </Button>
                        <Button size="sm" variant="ghost" className="text-rose-300" onClick={() => void remove.run(a)}>
                          Delete
                        </Button>
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          </Panel>
        )
      ) : (
        <Panel
          bodyClass="p-0"
          actions={
            h.data?.meta.unread ? (
              <Button size="sm" variant="ghost" loading={markRead.pending} onClick={() => void markRead.run()}>
                Mark all read
              </Button>
            ) : undefined
          }
          title="Trigger history"
          subtitle="Each alert fires at most once per trading session per arming."
        >
          {h.loading && !h.data ? (
            <Loading />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Triggered</Th>
                  <Th>Instrument</Th>
                  <Th>Message</Th>
                  <Th className="text-right">Observed</Th>
                  <Th>Session</Th>
                </tr>
              </thead>
              <tbody>
                {(h.data?.data ?? []).length === 0 && (
                  <tr>
                    <Td colSpan={5} className="py-8 text-center text-slate-500">
                      No alerts have triggered yet.
                    </Td>
                  </tr>
                )}
                {(h.data?.data ?? []).map((x) => (
                  <tr key={x.id} className={x.readAt ? '' : 'bg-amber-500/5'}>
                    <Td className="whitespace-nowrap text-xs text-slate-300">
                      {!x.readAt && <span className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-amber-400" />}
                      {fmtDateTime(x.triggeredAt)}
                    </Td>
                    <Td className="font-mono text-xs font-semibold text-white">{x.symbol}</Td>
                    <Td className="text-sm text-slate-200">
                      {x.message}
                      <div className="text-[11px] text-slate-500">{MARKET_ALERT_LABEL[x.type]}</div>
                    </Td>
                    <Td className="text-right tabular-nums text-slate-300">{x.type === 'VOLUME_ABOVE' ? fmtCompact(x.observedValue) : x.type === 'PERCENT_CHANGE' ? `${x.observedValue.toFixed(2)}%` : fmtPx(x.observedValue)}</Td>
                    <Td className="text-xs text-slate-500">{x.sessionDate}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          {h.data && h.data.meta.total > 30 && (
            <div className="p-3">
              <Pager page={hPage} pageSize={30} total={h.data.meta.total} onPage={setHPage} />
            </div>
          )}
        </Panel>
      )}
      <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="New market alert">
        <AlertForm
          onDone={() => {
            setCreateOpen(false);
            void r.refresh();
          }}
        />
      </Modal>
      <Modal open={!!edit} onClose={() => setEdit(null)} title={edit ? `Edit alert · ${edit.symbol}` : ''}>
        {edit && (
          <AlertForm
            existing={edit}
            onDone={() => {
              setEdit(null);
              void r.refresh();
            }}
          />
        )}
      </Modal>
    </>
  );
}

const THRESHOLD_LABEL: Record<MarketAlertType, string> = {
  PRICE_ABOVE: 'Price (₹)',
  PRICE_BELOW: 'Price (₹)',
  PERCENT_CHANGE: 'Move (%)',
  DAY_HIGH_BREAKOUT: 'Buffer above day high (%)',
  DAY_LOW_BREAKDOWN: 'Buffer below day low (%)',
  INDEX_LEVEL_CROSS: 'Index level',
  VOLUME_ABOVE: 'Volume (shares)',
};

const toLocalInput = (iso: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export function AlertForm({ initialSymbol, kind: initialKind, existing, onDone }: { initialSymbol?: string; kind?: 'STOCK' | 'INDEX'; existing?: AlertDto; onDone: () => void }) {
  const [symbol, setSymbol] = useState(existing?.symbol ?? initialSymbol ?? '');
  const [kind, setKind] = useState<'STOCK' | 'INDEX' | undefined>(existing?.kind ?? initialKind);
  const [type, setType] = useState<MarketAlertType>(existing?.type ?? 'PRICE_ABOVE');
  const [threshold, setThreshold] = useState(existing ? String(existing.threshold) : '');
  const [direction, setDirection] = useState<'UP' | 'DOWN' | 'EITHER'>(existing?.direction ?? 'EITHER');
  const [repeat, setRepeat] = useState<'ONCE' | 'DAILY'>(existing?.repeat ?? 'ONCE');
  const [note, setNote] = useState(existing?.note ?? '');
  const [expiresAt, setExpiresAt] = useState(toLocalInput(existing?.expiresAt ?? null));
  const [ltp, setLtp] = useState<number | null>(existing?.quote?.ltp ?? null);
  const toast = useToast();

  useEffect(() => {
    if (type === 'DAY_HIGH_BREAKOUT' || type === 'DAY_LOW_BREAKDOWN') setThreshold((t) => (t === '' ? '0' : t));
  }, [type]);
  useEffect(() => {
    if (!symbol || existing) return;
    let live = true;
    api
      .get<{ quote: MarketQuote | null; kind: 'STOCK' | 'INDEX' }>(`/market/stocks/${symbol}`)
      .then((d) => {
        if (!live) return;
        setLtp(d.quote?.ltp ?? null);
        setKind(d.kind);
      })
      .catch(() => live && setLtp(null));
    return () => {
      live = false;
    };
  }, [symbol, existing]);

  const allowed = MARKET_ALERT_TYPES.filter((t) => (kind === 'INDEX' ? t !== 'VOLUME_ABOVE' : kind === 'STOCK' ? t !== 'INDEX_LEVEL_CROSS' : true));
  useEffect(() => {
    if (!allowed.includes(type)) setType(allowed[0]!);
  }, [kind]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = useAction(async () => {
    const body = { threshold: Number(threshold), direction, repeat, note: note.trim() || (existing ? null : undefined), expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null };
    if (existing) await api.patch(`/market-alerts/${existing.id}`, body);
    else await api.post('/market-alerts', { ...body, symbol, type });
    toast('ok', existing ? 'Alert updated' : 'Alert created');
    onDone();
  });

  const showDirection = type === 'PERCENT_CHANGE' || type === 'INDEX_LEVEL_CROSS';
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        void save.run();
      }}
    >
      {!existing && !initialSymbol && (
        <Field label="Instrument">
          {symbol ? (
            <div className="flex items-center gap-2">
              <Badge tone="violet">{symbol}</Badge>
              <Button size="sm" variant="ghost" type="button" onClick={() => setSymbol('')}>
                Change
              </Button>
            </div>
          ) : (
            <SymbolSearch autoFocus placeholder="Search stock or index…" onPick={(h: SearchHit) => { setSymbol(h.symbol); setKind(h.kind); }} />
          )}
        </Field>
      )}
      <Field label="Condition">
        <Select value={type} onChange={(e) => setType(e.target.value as MarketAlertType)} disabled={!!existing}>
          {allowed.map((t) => (
            <option key={t} value={t}>
              {MARKET_ALERT_LABEL[t]}
            </option>
          ))}
        </Select>
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label={THRESHOLD_LABEL[type]} hint={ltp != null && type !== 'VOLUME_ABOVE' && type !== 'PERCENT_CHANGE' ? `Last price ₹${fmtPx(ltp)}` : undefined}>
          <Input type="number" step="any" min={0} required value={threshold} onChange={(e) => setThreshold(e.target.value)} />
        </Field>
        {showDirection ? (
          <Field label="Direction">
            <Select value={direction} onChange={(e) => setDirection(e.target.value as typeof direction)}>
              <option value="EITHER">Either</option>
              <option value="UP">Up</option>
              <option value="DOWN">Down</option>
            </Select>
          </Field>
        ) : (
          <div />
        )}
        <Field label="Repeat" hint="Never more than once per trading session">
          <Select value={repeat} onChange={(e) => setRepeat(e.target.value as typeof repeat)}>
            <option value="ONCE">Trigger once, then stop</option>
            <option value="DAILY">Once every session</option>
          </Select>
        </Field>
        <Field label="Expires (optional)">
          <Input type="datetime-local" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} />
        </Field>
      </div>
      <Field label="Note (optional)">
        <Input value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
      </Field>
      {type === 'DAY_HIGH_BREAKOUT' || type === 'DAY_LOW_BREAKDOWN' ? <Callout tone="info">The day’s {type === 'DAY_HIGH_BREAKOUT' ? 'high' : 'low'} is captured when the alert is first evaluated in a session; the alert fires when price moves beyond it (plus the buffer).</Callout> : null}
      <ErrorBanner error={save.error} />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" loading={save.pending} disabled={!symbol || threshold === ''}>
          {existing ? 'Save' : 'Create alert'}
        </Button>
      </div>
    </form>
  );
}
