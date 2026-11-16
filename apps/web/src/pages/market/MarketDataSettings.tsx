import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api';
import { useAction, useResource } from '../../lib/hooks';
import type { MarketMeta } from '../../lib/market';
import { fmtDateTime } from '../../lib/format';
import { Badge, Button, Callout, ErrorBanner, Field, Loading, Panel, Select, useToast } from '../../components/ui';
import { FeedPill } from '../../components/market/MarketUI';

interface Settings {
  sourceAccountId: string | null;
  ownedByYou: boolean;
  candidates: Array<{ id: string; label: string; connectionStatus: string; role: string }>;
  feed: MarketMeta['feed'];
  enabled: boolean;
  newsEnabled: boolean;
}

/** Market-data source selection (rendered inside the Settings page). */
export function MarketDataSettingsPanel() {
  const r = useResource(() => api.get<Settings>('/market/settings'), [], { intervalMs: 15_000 });
  const [pick, setPick] = useState<string | null>(null);
  const toast = useToast();
  const save = useAction(async (id: string | null) => {
    await api.put('/market/settings', { sourceAccountId: id });
    toast('ok', id ? 'Market-data source saved — the worker will connect within a few seconds' : 'Market-data source cleared');
    setPick(null);
    void r.refresh();
  });
  const d = r.data;
  const value = pick ?? d?.sourceAccountId ?? '';
  return (
    <div id="market-data"><Panel title="Market data source" subtitle="Live quotes, charts and alerts use the SmartAPI market-data feed of one Angel One account. Market data runs in its own worker and never shares the trading pipeline.">
      {r.loading && !d ? (
        <Loading />
      ) : d ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-slate-400">Feed status:</span>
            <FeedPill feed={d.feed} />
            {d.feed.lastTickAt && <span className="text-xs text-slate-500">last tick {fmtDateTime(d.feed.lastTickAt)}</span>}
            {d.feed.lastRestAt && <span className="text-xs text-slate-500">last REST {fmtDateTime(d.feed.lastRestAt)}</span>}
            {d.feed.subscribedCount > 0 && <Badge tone="slate">{d.feed.subscribedCount} subscribed</Badge>}
          </div>
          {d.feed.message && <div className="text-xs text-slate-400">{d.feed.message}</div>}
          {!d.enabled && <Callout tone="warn">MARKET_DATA_ENABLED=false on the server — the worker will not connect.</Callout>}
          {d.candidates.length === 0 ? (
            <Callout tone="info" title="No Angel One account">
              Add an Angel One account on the <Link to="/accounts" className="underline">Accounts</Link> page and connect it. Any role works (master or child); market data only reads quotes and never places orders.
            </Callout>
          ) : (
            <div className="flex flex-wrap items-end gap-2">
              <Field label="Angel One account used for market data" className="w-80">
                <Select value={value} onChange={(e) => setPick(e.target.value)} disabled={!d.ownedByYou}>
                  <option value="">— none (market data off) —</option>
                  {d.candidates.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label} · {c.role.toLowerCase()} · {c.connectionStatus.toLowerCase()}
                    </option>
                  ))}
                </Select>
              </Field>
              <Button variant="primary" disabled={!d.ownedByYou || value === (d.sourceAccountId ?? '')} loading={save.pending} onClick={() => void save.run(value || null)}>
                Save
              </Button>
            </div>
          )}
          {!d.ownedByYou && <Callout tone="warn">The market-data source was configured by another user and can only be changed by them.</Callout>}
          <ErrorBanner error={save.error} />
          <ul className="list-disc space-y-0.5 pl-5 text-xs text-slate-500">
            <li>The account must have an active session (connect it on the Accounts page; sessions expire daily).</li>
            <li>SmartAPI provides quotes, depth, 52-week range and candles. It does not provide market cap, fundamentals or news — those are shown as “not available”.</li>
            <li>News headlines come from publisher/exchange RSS feeds{d.newsEnabled ? '' : ' (currently disabled)'}.</li>
          </ul>
        </div>
      ) : (
        <ErrorBanner error={r.error} />
      )}
    </Panel></div>
  );
}
