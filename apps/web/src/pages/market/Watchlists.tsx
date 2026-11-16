import { useEffect, useMemo, useState } from 'react';
import type { MarketQuote } from '@ct/shared';
import { api } from '../../lib/api';
import { useAction, useResource } from '../../lib/hooks';
import { useLiveQuotes, type MarketMeta, type StockRow } from '../../lib/market';
import { Button, EmptyState, ErrorBanner, Field, Input, Loading, Modal, PageHeader, Panel, useToast } from '../../components/ui';
import { FeedBanner, MarketHeaderBadges, SymbolSearch } from '../../components/market/MarketUI';
import { QuoteTable } from '../../components/market/Blocks';

export interface WatchlistDto {
  id: string;
  name: string;
  position: number;
  stocks: Array<{ id: string; symbol: string; name: string; exchange: string; token: string; addedAt: string; quote: MarketQuote | null }>;
}

export function WatchlistsPage() {
  const r = useResource(() => api.list<WatchlistDto>('/watchlists') as unknown as Promise<{ data: WatchlistDto[]; meta: { market: MarketMeta['market'] } }>, [], { intervalMs: 60_000 });
  const feed = useResource(() => api.get<{ feed: MarketMeta['feed'] }>('/market/status'), [], { intervalMs: 30_000 });
  const lists = r.data?.data ?? [];
  const [activeId, setActiveId] = useState<string | null>(null);
  const active = lists.find((l) => l.id === activeId) ?? lists[0];
  const [filter, setFilter] = useState('');
  const [modal, setModal] = useState<null | { mode: 'create' } | { mode: 'rename'; id: string; name: string }>(null);
  const [confirmDelete, setConfirmDelete] = useState<WatchlistDto | null>(null);
  const toast = useToast();

  useEffect(() => {
    if (!activeId && lists[0]) setActiveId(lists[0].id);
  }, [lists, activeId]);

  const rows: StockRow[] = useMemo(
    () => (active?.stocks ?? []).filter((s) => !filter || s.symbol.includes(filter.toUpperCase()) || s.name.toLowerCase().includes(filter.toLowerCase())).map((s) => ({ symbol: s.symbol, name: s.name, exchange: s.exchange, token: s.token, sector: null, quote: s.quote, _id: s.id }) as StockRow & { _id: string }),
    [active, filter],
  );
  const market = r.data?.meta.market;
  const live = useLiveQuotes(rows.map((x) => x.quote), market);
  const liveRows = rows.map((x, i) => ({ ...x, quote: live[i] ?? null }));

  const add = useAction(async (symbol: string) => {
    if (!active) return;
    await api.post(`/watchlists/${active.id}/stocks`, { symbol });
    toast('ok', `${symbol} added to ${active.name}`);
    void r.refresh();
  });
  const remove = useAction(async (stockId: string, symbol: string) => {
    if (!active) return;
    await api.del(`/watchlists/${active.id}/stocks/${stockId}`);
    toast('info', `${symbol} removed`);
    void r.refresh();
  });
  const del = useAction(async (w: WatchlistDto) => {
    await api.del(`/watchlists/${w.id}`);
    setConfirmDelete(null);
    setActiveId(null);
    void r.refresh();
  });

  if (r.loading && !r.data) return <Loading />;
  return (
    <>
      <PageHeader title="Watchlists" subtitle="Your saved lists, with live prices while this page is open." actions={<div className="flex items-center gap-2"><MarketHeaderBadges meta={market && feed.data ? { market, feed: feed.data.feed } : undefined} /><Button variant="primary" size="sm" onClick={() => setModal({ mode: 'create' })}>New watchlist</Button></div>} />
      <FeedBanner feed={feed.data?.feed} status={market} className="mb-4" />
      <ErrorBanner error={r.error ?? add.error ?? remove.error ?? del.error} className="mb-3" />
      {lists.length === 0 ? (
        <EmptyState title="No watchlists yet" action={<Button variant="primary" onClick={() => setModal({ mode: 'create' })}>Create watchlist</Button>}>Create a watchlist to track stocks and indices with live prices.</EmptyState>
      ) : (
        <div className="grid gap-4 lg:grid-cols-4">
          <Panel title="Lists" bodyClass="p-1.5">
            <ul className="space-y-0.5">
              {lists.map((l) => (
                <li key={l.id}>
                  <button type="button" onClick={() => setActiveId(l.id)} className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-sm ${l.id === active?.id ? 'bg-ink-700 text-white' : 'text-slate-300 hover:bg-ink-800'}`}>
                    <span className="truncate">{l.name}</span>
                    <span className="text-[11px] text-slate-500">{l.stocks.length}</span>
                  </button>
                </li>
              ))}
            </ul>
          </Panel>
          {active && (
            <Panel
              className="lg:col-span-3"
              title={active.name}
              actions={
                <div className="flex items-center gap-1">
                  <Button size="sm" variant="ghost" onClick={() => setModal({ mode: 'rename', id: active.id, name: active.name })}>
                    Rename
                  </Button>
                  <Button size="sm" variant="ghost" className="text-rose-300" onClick={() => setConfirmDelete(active)}>
                    Delete
                  </Button>
                </div>
              }
              bodyClass="p-0"
            >
              <div className="flex flex-wrap items-center gap-2 border-b border-ink-800 p-3">
                <SymbolSearch className="w-72" placeholder="Add a stock or index…" onPick={(h) => void add.run(h.symbol)} />
                <Input className="w-48" placeholder="Filter this list…" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter watchlist" />
                <span className="ml-auto text-xs text-slate-500">{active.stocks.length} / 100</span>
              </div>
              <QuoteTable
                rows={liveRows}
                status={market}
                cols={['ltp', 'change', 'changePct', 'open', 'high', 'low', 'volume', 'updated']}
                empty="This watchlist is empty — use the search box to add instruments."
                actions={(row) => (
                  <Button size="sm" variant="ghost" aria-label={`Remove ${row.symbol}`} onClick={() => void remove.run((row as StockRow & { _id: string })._id, row.symbol)}>
                    ✕
                  </Button>
                )}
              />
            </Panel>
          )}
        </div>
      )}
      <NameModal
        state={modal}
        onClose={() => setModal(null)}
        onSaved={(id) => {
          setModal(null);
          if (id) setActiveId(id);
          void r.refresh();
        }}
      />
      <Modal
        open={!!confirmDelete}
        onClose={() => setConfirmDelete(null)}
        title="Delete watchlist?"
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmDelete(null)}>
              Cancel
            </Button>
            <Button variant="danger" loading={del.pending} onClick={() => confirmDelete && void del.run(confirmDelete)}>
              Delete
            </Button>
          </>
        }
      >
        <p className="text-sm text-slate-300">“{confirmDelete?.name}” and its {confirmDelete?.stocks.length} instruments will be removed. Alerts are not affected.</p>
      </Modal>
    </>
  );
}

function NameModal({ state, onClose, onSaved }: { state: null | { mode: 'create' } | { mode: 'rename'; id: string; name: string }; onClose: () => void; onSaved: (id?: string) => void }) {
  const [name, setName] = useState('');
  useEffect(() => setName(state?.mode === 'rename' ? state.name : ''), [state]);
  const save = useAction(async () => {
    if (!state) return;
    if (state.mode === 'create') {
      const w = await api.post<{ id: string }>('/watchlists', { name });
      onSaved(w.id);
    } else {
      await api.patch(`/watchlists/${state.id}`, { name });
      onSaved();
    }
  });
  return (
    <Modal
      open={!!state}
      onClose={onClose}
      title={state?.mode === 'rename' ? 'Rename watchlist' : 'New watchlist'}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={save.pending} disabled={!name.trim()} onClick={() => void save.run()}>
            Save
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) void save.run();
        }}
      >
        <Field label="Name">
          <Input autoFocus value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        </Field>
      </form>
      <ErrorBanner error={save.error} className="mt-3" />
    </Modal>
  );
}
