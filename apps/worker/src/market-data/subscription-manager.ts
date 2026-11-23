/**
 * MarketDataSubscriptionManager — the ONE registry of broker market-data subscriptions.
 *
 * Lives in the market-data worker, the single owner of the broker WebSocket. Every consumer —
 * browser views (via market_subscriptions rows written by the API), open paper positions, active
 * alerts, dashboard index cards — is registered here; nothing else may subscribe to the broker.
 *
 *  - Registry entry per provider + exchange + token. Its `mode` is the highest mode any consumer
 *    needs (SNAP > QUOTE > LTP), so one broker subscription serves every consumer of that token
 *    (SmartAPI counts each token+mode pair against the 1000/session quota).
 *  - Reference counted by consumer id. When the last consumer releases, the entry enters GRACE
 *    and is unsubscribed only after `graceMs` (scrolling back and forth does not churn).
 *  - Over capacity, entries are ranked by their most important consumer kind
 *    (default POSITION > ALERT > INDEX > DETAIL > VISIBLE > WATCHLIST > UNIVERSE, configurable);
 *    the rest are DEFERRED and reported as "live slot unavailable" — never shown as live.
 *  - An entry with a POSITION or ALERT consumer is never put into GRACE or dropped while that
 *    consumer exists, whatever the browser does.
 */
import type { InstrumentRef, StreamMode } from '@ct/market-data';

export type ConsumerKind = 'POSITION' | 'ALERT' | 'INDEX' | 'DETAIL' | 'VISIBLE' | 'WATCHLIST' | 'UNIVERSE';
export const CONSUMER_KINDS: ConsumerKind[] = ['POSITION', 'ALERT', 'INDEX', 'DETAIL', 'VISIBLE', 'WATCHLIST', 'UNIVERSE'];
const BACKEND: ReadonlySet<ConsumerKind> = new Set(['POSITION', 'ALERT', 'INDEX']);
const MODE_RANK: Record<StreamMode, number> = { LTP: 0, QUOTE: 1, SNAP: 2 };

export interface ConsumerItem {
  consumerId: string;
  kind: ConsumerKind;
  ref: InstrumentRef;
  mode: StreamMode;
}

export type EntryState = 'ACTIVE' | 'GRACE' | 'DEFERRED';

export interface SubscriptionEntry {
  /** provider|exchange|token */
  id: string;
  provider: string;
  key: string;
  ref: InstrumentRef;
  mode: StreamMode;
  consumers: Map<string, { kind: ConsumerKind; mode: StreamMode }>;
  state: EntryState;
  releasedAt: number | null;
  createdAt: number;
  lastAccessAt: number;
}

export interface ManagerOptions {
  provider: string;
  capacity: number;
  graceMs: number;
  priority?: ConsumerKind[];
}

export function parsePriority(s: string | undefined): ConsumerKind[] {
  const list = (s ?? '')
    .split(',')
    .map((x) => x.trim().toUpperCase())
    .filter((x): x is ConsumerKind => (CONSUMER_KINDS as string[]).includes(x));
  // Anything not listed keeps the default relative order after the listed kinds.
  for (const k of CONSUMER_KINDS) if (!list.includes(k)) list.push(k);
  return list;
}

export class MarketDataSubscriptionManager {
  private entries = new Map<string, SubscriptionEntry>();
  /** source → pairs (consumerId|key) it currently holds, for diff-based sync. */
  private sources = new Map<string, Map<string, ConsumerItem>>();
  private rank: Map<ConsumerKind, number>;
  readonly stats = { subscribes: 0, unsubscribes: 0, deferred: 0, acquires: 0, releases: 0 };
  private lastDesired = new Set<string>();

  constructor(private readonly opts: ManagerOptions) {
    this.rank = new Map(parsePriority(opts.priority?.join(',')).map((k, i) => [k, i]));
  }

  get capacity() {
    return this.opts.capacity;
  }

  private entryId(ref: InstrumentRef) {
    return `${this.opts.provider}|${ref.exchange}|${ref.token}`;
  }

  acquire(item: ConsumerItem, now = Date.now()) {
    const id = this.entryId(item.ref);
    let e = this.entries.get(id);
    if (!e) {
      e = { id, provider: this.opts.provider, key: `${item.ref.exchange}:${item.ref.token}`, ref: item.ref, mode: item.mode, consumers: new Map(), state: 'ACTIVE', releasedAt: null, createdAt: now, lastAccessAt: now };
      this.entries.set(id, e);
    }
    e.consumers.set(item.consumerId, { kind: item.kind, mode: item.mode });
    e.releasedAt = null;
    if (e.state === 'GRACE') e.state = 'ACTIVE';
    e.lastAccessAt = now;
    this.recomputeMode(e);
    this.stats.acquires++;
  }

  release(consumerId: string, ref: InstrumentRef, now = Date.now()) {
    const e = this.entries.get(this.entryId(ref));
    if (!e || !e.consumers.delete(consumerId)) return;
    this.stats.releases++;
    this.recomputeMode(e);
    if (!e.consumers.size) {
      e.state = 'GRACE';
      e.releasedAt = now;
    }
  }

  /** Release everything a consumer holds (e.g. a browser tab closed). */
  releaseConsumer(consumerId: string, now = Date.now()) {
    for (const e of this.entries.values()) if (e.consumers.has(consumerId)) this.release(consumerId, e.ref, now);
    for (const m of this.sources.values()) for (const [pair, it] of m) if (it.consumerId === consumerId) m.delete(pair);
  }

  /**
   * Replace everything one producer holds with `items` (diff-based: only changes are applied, so
   * re-syncing an unchanged set every few seconds costs nothing and causes no churn).
   */
  syncSource(source: string, items: ConsumerItem[], now = Date.now()) {
    const prev = this.sources.get(source) ?? new Map<string, ConsumerItem>();
    const next = new Map<string, ConsumerItem>();
    for (const it of items) next.set(`${it.consumerId}|${it.ref.exchange}:${it.ref.token}`, it);
    for (const [pair, it] of prev) if (!next.has(pair)) this.release(it.consumerId, it.ref, now);
    for (const [pair, it] of next) {
      const old = prev.get(pair);
      if (!old || old.mode !== it.mode || old.kind !== it.kind) this.acquire(it, now);
      else {
        const e = this.entries.get(this.entryId(it.ref));
        if (e) e.lastAccessAt = now;
      }
    }
    this.sources.set(source, next);
  }

  private recomputeMode(e: SubscriptionEntry) {
    let m: StreamMode = 'LTP';
    for (const c of e.consumers.values()) if (MODE_RANK[c.mode] > MODE_RANK[m]) m = c.mode;
    if (e.consumers.size) e.mode = m;
  }

  private bestRank(e: SubscriptionEntry) {
    let r = Number.MAX_SAFE_INTEGER;
    for (const c of e.consumers.values()) r = Math.min(r, this.rank.get(c.kind) ?? 99);
    return r;
  }

  /**
   * The broker subscription set right now: expires GRACE entries, ranks the rest and caps at
   * capacity. Entries that do not fit are DEFERRED (kept in the registry, not streamed).
   */
  desired(now = Date.now()): Map<string, { ref: InstrumentRef; mode: StreamMode }> {
    for (const [id, e] of this.entries) {
      if (!e.consumers.size && e.releasedAt != null && now - e.releasedAt >= this.opts.graceMs) this.entries.delete(id);
    }
    const ranked = [...this.entries.values()].sort((a, b) => {
      const ga = a.consumers.size ? 0 : 1;
      const gb = b.consumers.size ? 0 : 1;
      return ga - gb || this.bestRank(a) - this.bestRank(b) || b.lastAccessAt - a.lastAccessAt || a.createdAt - b.createdAt;
    });
    const out = new Map<string, { ref: InstrumentRef; mode: StreamMode }>();
    let deferred = 0;
    for (const e of ranked) {
      if (out.size < this.opts.capacity) {
        out.set(e.key, { ref: e.ref, mode: e.mode });
        e.state = e.consumers.size ? 'ACTIVE' : 'GRACE';
      } else {
        e.state = 'DEFERRED';
        deferred++;
      }
    }
    for (const k of out.keys()) if (!this.lastDesired.has(k)) this.stats.subscribes++;
    for (const k of this.lastDesired) if (!out.has(k)) this.stats.unsubscribes++;
    this.lastDesired = new Set(out.keys());
    this.stats.deferred = deferred;
    return out;
  }

  get(key: string): SubscriptionEntry | undefined {
    const [exchange, token] = key.split(':') as [string, string];
    return this.entries.get(this.entryId({ exchange, token }));
  }

  has(key: string) {
    return !!this.get(key);
  }

  isDeferred(key: string) {
    return this.get(key)?.state === 'DEFERRED';
  }

  size() {
    return this.entries.size;
  }

  /** Compact status for market_feed_status.info (read by the API's subscription-status endpoint). */
  status() {
    const byKind: Record<string, number> = {};
    let active = 0;
    let grace = 0;
    let deferred = 0;
    let frontend = 0;
    let backend = 0;
    const deferredKeys: string[] = [];
    const deferredNeeded: string[] = [];
    for (const e of this.entries.values()) {
      if (e.state === 'ACTIVE') active++;
      else if (e.state === 'GRACE') grace++;
      else {
        deferred++;
        if (deferredKeys.length < 1000) deferredKeys.push(e.key);
      }
      const kinds = new Set<ConsumerKind>();
      for (const c of e.consumers.values()) {
        kinds.add(c.kind);
        if (BACKEND.has(c.kind)) backend++;
        else frontend++;
      }
      for (const k of kinds) byKind[k] = (byKind[k] ?? 0) + 1;
      if (e.state === 'DEFERRED' && (kinds.has('POSITION') || kinds.has('ALERT')) && deferredNeeded.length < 50) deferredNeeded.push(e.key);
    }
    return {
      provider: this.opts.provider,
      capacity: this.opts.capacity,
      graceMs: this.opts.graceMs,
      priority: [...this.rank.entries()].sort((a, b) => a[1] - b[1]).map(([k]) => k),
      entries: this.entries.size,
      active,
      grace,
      deferred,
      instrumentsByKind: byKind,
      consumers: { frontend, backend },
      deferredKeys,
      /** Non-empty only if positions/alerts alone exceed capacity — surfaced as an error. */
      deferredNeeded,
      stats: { ...this.stats },
    };
  }
}
