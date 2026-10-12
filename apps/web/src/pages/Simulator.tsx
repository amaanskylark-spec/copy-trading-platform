import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { useAction, useResource } from '../lib/hooks';
import type { Account, PaperOrder } from '../lib/types';
import { fmtPrice, fmtTime, humanize } from '../lib/format';
import { Button, Callout, ErrorBanner, Field, Input, Loading, PageHeader, Panel, Select, SideBadge, Table, Td, Th, useToast } from '../components/ui';

const OPEN = ['OPEN', 'PENDING', 'TRIGGER_PENDING', 'PARTIALLY_FILLED'];

/**
 * Places orders in a PAPER master account so you can watch the real worker copy them.
 * This is the exact path a live master order takes, minus the real broker.
 */
export function SimulatorPage() {
  const toast = useToast();
  const masters = useResource(() => api.get<Account[]>('/accounts').then((a) => a.filter((x) => x.accountRole === 'MASTER' && x.broker === 'PAPER')), []);
  const [masterId, setMasterId] = useState('');
  useEffect(() => { if (!masterId && masters.data?.[0]) setMasterId(masters.data[0].id); }, [masters.data, masterId]);
  const orders = useResource(() => api.get<PaperOrder[]>('/simulator/master-orders', { masterAccountId: masterId }), [masterId], { enabled: !!masterId, topics: ['master.order', 'copy_task'], intervalMs: 3000 });

  const [f, setF] = useState({ symbol: 'SBIN-EQ', exchange: 'NSE', side: 'BUY' as 'BUY' | 'SELL', orderType: 'LIMIT', productType: 'INTRADAY', quantity: '10', lotSize: '1', price: '800', triggerPrice: '' });
  const place = useAction(() =>
    api.post<{ brokerOrderId: string }>('/simulator/master-orders', {
      masterAccountId: masterId,
      action: 'NEW',
      symbol: f.symbol,
      exchange: f.exchange,
      side: f.side,
      orderType: f.orderType,
      productType: f.productType,
      quantity: Number(f.quantity),
      lotSize: Number(f.lotSize),
      ...(f.orderType !== 'MARKET' && f.orderType !== 'STOPLOSS_MARKET' && f.price ? { price: Number(f.price) } : {}),
      ...(f.orderType.startsWith('STOPLOSS') && f.triggerPrice ? { triggerPrice: Number(f.triggerPrice) } : {}),
    }),
  );
  const act = useAction((o: PaperOrder, action: 'MODIFY' | 'CANCEL' | 'FILL', extra: Record<string, unknown> = {}) =>
    api.post('/simulator/master-orders', { masterAccountId: masterId, action, brokerOrderId: o.brokerOrderId, symbol: o.symbol, exchange: o.exchange, side: o.side, orderType: o.orderType, quantity: o.quantity, ...extra }),
  );

  if (masters.loading && !masters.data) return <Loading />;
  return (
    <>
      <PageHeader title="Paper simulator" subtitle="Place, modify, fill and cancel orders in a paper master account and watch the always-on worker copy them to child accounts." />
      {masters.data && masters.data.length === 0 ? (
        <Callout tone="warn">No paper master account. <Link to="/accounts" className="underline">Add one</Link> (Broker: Paper, Role: Master).</Callout>
      ) : (
        <>
          <Callout tone="info" className="mb-5">
            Only configurations that are <b>active</b> and use this master will copy. Check <Link to="/configurations" className="underline">Copy configurations</Link> first, then watch results under <Link to="/activity" className="underline">Orders &amp; copy log</Link>. Closing this tab does not stop copying.
          </Callout>
          <div className="grid gap-5 xl:grid-cols-3">
            <Panel title="New master order">
              <div className="space-y-3">
                <Field label="Master account">
                  <Select value={masterId} onChange={(e) => setMasterId(e.target.value)}>
                    {(masters.data ?? []).map((m) => <option key={m.id} value={m.id}>{m.displayName}</option>)}
                  </Select>
                </Field>
                <div className="grid grid-cols-2 gap-2">
                  <Field label="Symbol"><Input value={f.symbol} onChange={(e) => setF({ ...f, symbol: e.target.value.toUpperCase() })} /></Field>
                  <Field label="Exchange">
                    <Select value={f.exchange} onChange={(e) => setF({ ...f, exchange: e.target.value })}>{['NSE', 'BSE', 'NFO', 'BFO', 'MCX', 'CDS'].map((x) => <option key={x}>{x}</option>)}</Select>
                  </Field>
                  <Field label="Side">
                    <div className="grid grid-cols-2 gap-1">
                      {(['BUY', 'SELL'] as const).map((s) => (
                        <button key={s} type="button" onClick={() => setF({ ...f, side: s })} className={`h-10 rounded-lg text-sm font-semibold ${f.side === s ? (s === 'BUY' ? 'bg-emerald-500 text-ink-950' : 'bg-rose-600 text-white') : 'bg-ink-850 text-slate-400 ring-1 ring-inset ring-ink-600'}`}>{s}</button>
                      ))}
                    </div>
                  </Field>
                  <Field label="Order type">
                    <Select value={f.orderType} onChange={(e) => setF({ ...f, orderType: e.target.value })}>{['LIMIT', 'MARKET', 'STOPLOSS_LIMIT', 'STOPLOSS_MARKET'].map((x) => <option key={x}>{x}</option>)}</Select>
                  </Field>
                  <Field label="Quantity"><Input type="number" min={1} value={f.quantity} onChange={(e) => setF({ ...f, quantity: e.target.value })} /></Field>
                  <Field label="Lot size"><Input type="number" min={1} value={f.lotSize} onChange={(e) => setF({ ...f, lotSize: e.target.value })} /></Field>
                  <Field label={f.orderType === 'MARKET' ? 'Reference price' : 'Price'} hint={f.orderType === 'MARKET' ? 'Used for MARKET→LIMIT conversion' : undefined}><Input type="number" min={0} step="0.05" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} /></Field>
                  {f.orderType.startsWith('STOPLOSS') && <Field label="Trigger price"><Input type="number" min={0} step="0.05" value={f.triggerPrice} onChange={(e) => setF({ ...f, triggerPrice: e.target.value })} /></Field>}
                  <Field label="Product">
                    <Select value={f.productType} onChange={(e) => setF({ ...f, productType: e.target.value })}>{['INTRADAY', 'DELIVERY', 'CARRYFORWARD', 'MARGIN'].map((x) => <option key={x}>{x}</option>)}</Select>
                  </Field>
                </div>
                <Button variant={f.side === 'BUY' ? 'primary' : 'danger'} className="w-full" loading={place.pending} disabled={!masterId}
                  onClick={async () => { const r = await place.run(); if (r) { toast('ok', `Master order ${r.brokerOrderId} placed`); void orders.refresh(); } }}>
                  Place paper master {f.side}
                </Button>
                <ErrorBanner error={place.error} />
              </div>
            </Panel>

            <Panel title="Master order book (paper)" className="xl:col-span-2" bodyClass="p-0" actions={<Button size="sm" variant="ghost" onClick={() => void orders.refresh()}>Refresh</Button>}>
              <ErrorBanner error={orders.error ?? act.error} className="m-3" />
              {orders.loading && !orders.data ? <div className="px-4"><Loading /></div> : (orders.data ?? []).length === 0 ? <p className="p-6 text-center text-sm text-slate-500">No master orders yet.</p> : (
                <Table>
                  <thead><tr><Th>Time</Th><Th>Order</Th><Th className="text-right">Qty</Th><Th className="text-right">Price</Th><Th className="text-right">Filled</Th><Th>Status</Th><Th className="text-right">Actions</Th></tr></thead>
                  <tbody>
                    {orders.data!.map((o) => <OrderRow key={o.brokerOrderId} o={o} busy={act.pending} onAct={async (a, extra) => { if (await act.run(o, a, extra)) void orders.refresh(); }} />)}
                  </tbody>
                </Table>
              )}
            </Panel>
          </div>
        </>
      )}
    </>
  );
}

function OrderRow({ o, busy, onAct }: { o: PaperOrder; busy: boolean; onAct: (a: 'MODIFY' | 'CANCEL' | 'FILL', extra?: Record<string, unknown>) => void }) {
  const [editing, setEditing] = useState(false);
  const [qty, setQty] = useState(String(o.quantity));
  const [price, setPrice] = useState(String(o.price ?? ''));
  const open = OPEN.includes(o.status);
  return (
    <tr>
      <Td className="whitespace-nowrap font-mono text-xs text-slate-400">{fmtTime(o.updatedAt)}</Td>
      <Td className="whitespace-nowrap"><SideBadge side={o.side} /> {o.symbol} <span className="text-[11px] text-slate-500">{o.orderType}</span><div className="font-mono text-[10px] text-slate-600">{o.brokerOrderId}</div></Td>
      <Td className="text-right tabular-nums">{editing ? <Input className="h-8 w-20 py-1 text-right" type="number" value={qty} onChange={(e) => setQty(e.target.value)} /> : o.quantity}</Td>
      <Td className="text-right tabular-nums">{editing ? <Input className="h-8 w-24 py-1 text-right" type="number" step="0.05" value={price} onChange={(e) => setPrice(e.target.value)} /> : fmtPrice(o.price)}</Td>
      <Td className="text-right tabular-nums">{o.filledQuantity}</Td>
      <Td className="text-xs">{humanize(o.status)}</Td>
      <Td className="whitespace-nowrap text-right">
        {open && (editing ? (
          <>
            <Button size="sm" variant="primary" disabled={busy} onClick={() => { onAct('MODIFY', { quantity: Number(qty), price: price ? Number(price) : undefined }); setEditing(false); }}>Save</Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>×</Button>
          </>
        ) : (
          <>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(true)}>Modify</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAct('FILL')}>Fill</Button>
            <Button size="sm" variant="ghost" disabled={busy} className="text-rose-300" onClick={() => onAct('CANCEL')}>Cancel</Button>
          </>
        ))}
      </Td>
    </tr>
  );
}
