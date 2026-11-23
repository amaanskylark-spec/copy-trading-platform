/**
 * Paginated instrument METADATA loader for the virtualized Stocks table.
 *  - a page is requested at most once per filter (in-flight requests are shared, never duplicated);
 *  - changing the filter aborts every obsolete request and starts from page 1;
 *  - loaded pages are cached per filter so going back to a previous filter/scroll position is free.
 * Prices are NOT part of these pages — they come from the shared quote store for visible rows only.
 */
export interface InstrumentRow {
  key: string;
  exchange: string;
  token: string;
  symbol: string;
  name: string;
  sector: string | null;
  indices: string[];
  kind: 'STOCK' | 'INDEX';
}
export interface InstrumentPage {
  data: InstrumentRow[];
  meta: { page: number; pageSize: number; total: number; hasMore: boolean; sectors: string[] };
}
export type PageFetcher = (filterKey: string, page: number, pageSize: number, signal: AbortSignal) => Promise<InstrumentPage>;

interface FilterState {
  pages: Map<number, InstrumentRow[]>;
  total: number | null;
  sectors: string[];
  inFlight: Map<number, AbortController>;
  error: string | null;
}

export class InstrumentPager {
  readonly stats = { pageRequests: 0, aborted: 0, cacheHits: 0 };
  private states = new Map<string, FilterState>();
  private current = '';
  private listeners = new Set<() => void>();
  private version = 0;

  constructor(
    private readonly fetchPage: PageFetcher,
    readonly pageSize = 100,
    private readonly maxCachedFilters = 8,
  ) {}

  private state(key = this.current): FilterState {
    let s = this.states.get(key);
    if (!s) {
      s = { pages: new Map(), total: null, sectors: [], inFlight: new Map(), error: null };
      this.states.set(key, s);
      if (this.states.size > this.maxCachedFilters) {
        const oldest = [...this.states.keys()].find((k) => k !== key);
        if (oldest) this.states.delete(oldest);
      }
    }
    return s;
  }

  /** Switch filter; aborts in-flight requests that belong to any other filter. */
  setFilter(key: string) {
    if (key === this.current) return;
    for (const [k, s] of this.states) {
      if (k === key) continue;
      for (const ctl of s.inFlight.values()) {
        ctl.abort();
        this.stats.aborted++;
      }
      s.inFlight.clear();
    }
    this.current = key;
    const s = this.state();
    if (s.pages.size) this.stats.cacheHits++;
    this.bump();
    this.ensure(0);
  }

  get filter() {
    return this.current;
  }

  /** Ensure the page containing row `index` is loaded (no-op if loaded or loading). */
  ensure(index: number) {
    const s = this.state();
    if (s.total != null && index >= s.total) return;
    const page = Math.floor(Math.max(0, index) / this.pageSize) + 1;
    if (s.pages.has(page) || s.inFlight.has(page)) return;
    const key = this.current;
    const ctl = new AbortController();
    s.inFlight.set(page, ctl);
    this.stats.pageRequests++;
    this.bump();
    this.fetchPage(key, page, this.pageSize, ctl.signal)
      .then((r) => {
        if (ctl.signal.aborted) return;
        s.pages.set(page, r.data);
        s.total = r.meta.total;
        s.sectors = r.meta.sectors;
        s.error = null;
      })
      .catch((e) => {
        if (!ctl.signal.aborted) s.error = (e as Error)?.message ?? 'Failed to load instruments';
      })
      .finally(() => {
        if (s.inFlight.get(page) === ctl) s.inFlight.delete(page);
        if (!ctl.signal.aborted) this.bump();
      });
  }

  /** Ensure every page touched by rows [from, to] is loaded. */
  ensureRange(from: number, to: number) {
    for (let p = Math.floor(Math.max(0, from) / this.pageSize); p <= Math.floor(Math.max(0, to) / this.pageSize); p++) this.ensure(p * this.pageSize);
  }

  row(index: number): InstrumentRow | null {
    const s = this.state();
    return s.pages.get(Math.floor(index / this.pageSize) + 1)?.[index % this.pageSize] ?? null;
  }

  /** Rows known so far: the full total once page 1 arrived (unloaded rows render as skeletons). */
  get count() {
    return this.state().total ?? 0;
  }
  get total() {
    return this.state().total;
  }
  get loadedCount() {
    let n = 0;
    for (const p of this.state().pages.values()) n += p.length;
    return n;
  }
  get loading() {
    return this.state().inFlight.size > 0;
  }
  get error() {
    return this.state().error;
  }
  get sectors() {
    return this.state().sectors;
  }

  /** Reload the current filter from scratch (e.g. manual refresh). */
  reset() {
    const s = this.state();
    for (const ctl of s.inFlight.values()) ctl.abort();
    this.states.delete(this.current);
    this.bump();
    this.ensure(0);
  }

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }
  getVersion() {
    return this.version;
  }
  private bump() {
    this.version++;
    for (const l of this.listeners) l();
  }
}
