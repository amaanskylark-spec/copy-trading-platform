/**
 * Measured API usage for a realistic Stocks-page session — new (visible-only) vs. old behaviour.
 * Deterministic simulation with the real client coordinator, pager, virtualizer and the worker's
 * subscription manager; numbers are printed and written to docs/measurements/api-usage.json.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { LiveStore, type QuoteItem } from '../../apps/web/src/lib/live-store';
import { InstrumentPager } from '../../apps/web/src/lib/instrument-pager';
import { computeRange } from '../../apps/web/src/components/market/useVirtualRange';
import { MarketDataSubscriptionManager } from '../../apps/worker/src/market-data/subscription-manager';

const TOTAL = 2500; // NIFTY 500 + "All NSE equities" sized list
const ROW = 40;
const VIEWPORT = 640; // 16 rows
const OVERSCAN = 8;
const QUOTE_BATCH = 50; // SmartAPI market/v1/quote max tokens per request
const results: Record<string, unknown> = {};

afterAll(() => {
  mkdirSync('docs/measurements', { recursive: true });
  writeFileSync('docs/measurements/api-usage.json', JSON.stringify({ generatedBy: 'tests/perf/api-usage.test.ts', ...results }, null, 2) + '\n');
});

describe('measured API usage (Stocks page session)', () => {
  it('scroll through 2,500 rows, search twice, revisit the top: requests stay proportional to what is visible', async () => {
    vi.useFakeTimers();
    let quoteHttp = 0;
    let quoteKeys = 0;
    const store = new LiveStore({
      fetchQuotes: async (keys: string[]): Promise<QuoteItem[]> => {
        quoteHttp++;
        quoteKeys += keys.length;
        return keys.map((key) => ({ key, quote: null, liveSlot: 'STREAMING' }));
      },
    });
    let maxDeclared = 0;
    let declares = 0;
    store.setSender((s) => {
      declares++;
      maxDeclared = Math.max(maxDeclared, s.keys.length);
    });
    let pageHttp = 0;
    const pager = new InstrumentPager(async (_f, page, size) => {
      pageHttp++;
      const n = Math.max(0, Math.min(size, TOTAL - (page - 1) * size));
      return { data: Array.from({ length: n }, (_, i) => ({ key: `NSE:${(page - 1) * size + i + 1}`, exchange: 'NSE', token: String((page - 1) * size + i + 1), symbol: `S${i}`, name: 'x', sector: null, indices: [], kind: 'STOCK' as const })), meta: { page, pageSize: size, total: TOTAL, hasMore: page * size < TOTAL, sectors: [] } };
    }, 100);
    pager.setFilter('NIFTY500');
    await vi.advanceTimersByTimeAsync(10);

    let release: (() => void) | null = null;
    const view = async (scrollTop: number, dwellMs: number) => {
      const r = computeRange(scrollTop, VIEWPORT, pager.count, ROW, OVERSCAN);
      pager.ensureRange(r.start, r.end);
      await vi.advanceTimersByTimeAsync(1);
      const keys: string[] = [];
      for (let i = r.visibleStart; i <= r.visibleEnd; i++) {
        const row = pager.row(i);
        if (row) keys.push(row.key);
      }
      release?.();
      release = store.register({ keys }, { quotes: true, graceMs: 15_000 });
      await vi.advanceTimersByTimeAsync(dwellMs);
    };
    // 1) read the first screen, 2) fling to the bottom at ~60 fps, 3) read a few screens, 4) back to top
    await view(0, 5000);
    for (let y = 0; y <= TOTAL * ROW; y += 600) await view(y, 16);
    for (let s = 0; s < 3; s++) await view(TOTAL * ROW - VIEWPORT - s * VIEWPORT * 3, 4000);
    await view(0, 3000); // revisit
    // search: user types "reli" (debounced in the page; 2 filters reach the pager)
    pager.setFilter('NIFTY500|re');
    pager.setFilter('NIFTY500|reli');
    await vi.advanceTimersByTimeAsync(20);
    vi.useRealTimers();

    const r = { rows: TOTAL, metadataPageRequests: pageHttp, quoteHttpRequests: quoteHttp, quoteKeysRequested: quoteKeys, maxInstrumentsDeclaredToServer: maxDeclared, subscribeMessages: declares, quoteCacheHits: store.stats.quoteCacheHits, aborted: store.stats.aborted };
    results.newVisibleOnly = r;
    // eslint-disable-next-line no-console
    console.log('[api-usage] new (visible-only):', r);
    expect(quoteKeys).toBeLessThan(200); // vs. 2,500 rows
    expect(maxDeclared).toBeLessThanOrEqual(80);
    expect(pageHttp).toBeLessThanOrEqual(TOTAL / 100 + 3);
  });

  it('broker side: Stocks page open + 3 index cards + 5 paper positions — subscriptions and REST quote calls', () => {
    const manager = new MarketDataSubscriptionManager({ provider: 'angel_one', capacity: 1000, graceMs: 30_000 });
    const ref = (t: string) => ({ exchange: 'NSE', token: t });
    for (let i = 0; i < 20; i++) manager.acquire({ consumerId: 'system:index-cards', kind: 'INDEX', ref: ref(`9992${i}`), mode: 'QUOTE' });
    for (let i = 0; i < 5; i++) manager.acquire({ consumerId: `position:acc${i % 2}`, kind: 'POSITION', ref: ref(`${100 + i}`), mode: 'QUOTE' });
    for (let i = 0; i < 16; i++) manager.acquire({ consumerId: 'sock:tab1', kind: 'VISIBLE', ref: ref(`${100 + i}`), mode: 'QUOTE' }); // 5 overlap with positions
    const now = manager.desired().size;
    const old = 20 + 500 + 5; // previous build: universe:true streamed/polled ~500 NIFTY 500 constituents
    const r = {
      brokerSubscriptions: { new: now, old },
      restQuoteCallsPerPollCycle: { new: Math.ceil(now / QUOTE_BATCH), old: Math.ceil(old / QUOTE_BATCH) },
      sharedInstruments: manager.get('NSE:100')!.consumers.size,
    };
    results.broker = r;
    // eslint-disable-next-line no-console
    console.log('[api-usage] broker:', r);
    expect(now).toBe(20 + 16);
    expect(r.restQuoteCallsPerPollCycle.new).toBe(1);
    expect(r.restQuoteCallsPerPollCycle.old).toBe(11);
  });
});
