/**
 * MarketDataHealthService — one view of everything that decides whether prices and P&L on screen
 * can be trusted: worker liveness, stream state, subscription capacity, rate-limit lanes (worker +
 * this API process), the NOTIFY bridge and the paper-valuation engine.
 */
import type { PrismaClient } from '@ct/database';
import { sharedRateLimits } from '@ct/broker-adapter';
import type { MarketRuntime } from './runtime.js';

interface WorkerInfo {
  streamState?: string;
  phase?: string;
  subscriptions?: { capacity: number; entries: number; active: number; grace: number; deferred: number; deferredNeeded: string[]; deferredKeys: string[]; consumers: { frontend: number; backend: number }; instrumentsByKind: Record<string, number>; stats: Record<string, number>; priority: string[]; graceMs: number };
  rateLimits?: { summary: Record<string, { requests: number; rateLimited: number; rejected: number; queueDepth: number; circuit: string }>; websocket: unknown; verifiedOn: string };
  restUsage?: Record<string, number>;
  pnl?: { accounts: number; openPositions: number; unresolved: string[]; seq: number; loadedAt: string | null; stats: Record<string, number> } | null;
}

export class MarketDataHealthService {
  constructor(
    private readonly db: PrismaClient,
    private readonly rt: MarketRuntime,
    private readonly ratesOverrides?: string,
  ) {}

  async workerInfo() {
    const row = await this.db.marketFeedStatus.findUnique({ where: { id: 1 } });
    const alive = !!row && Date.now() - row.heartbeatAt.getTime() < 20_000 && row.state !== 'STOPPED';
    return { row, alive, info: (row?.info ?? {}) as WorkerInfo };
  }

  async subscriptionStatus() {
    const { row, alive, info } = await this.workerInfo();
    return {
      workerAlive: alive,
      heartbeatAt: row?.heartbeatAt.toISOString() ?? null,
      owner: 'market-data worker (single owner of the broker market-data connection)',
      streamState: info.streamState ?? null,
      subscribedOnBroker: alive ? (row?.subscribedCount ?? 0) : 0,
      registry: info.subscriptions ?? null,
      api: this.rt.realtimeStats(),
    };
  }

  async health() {
    const { row, alive, info } = await this.workerInfo();
    const subs = info.subscriptions;
    const lanes = info.rateLimits?.summary ?? {};
    const apiLanes = sharedRateLimits(this.ratesOverrides).summary();
    const rt = this.rt.realtimeStats();
    const lastTickAgeMs = row?.lastTickAt ? Date.now() - row.lastTickAt.getTime() : null;
    const checks = [
      { name: 'market-worker', ok: alive, detail: alive ? `heartbeat ${row?.heartbeatAt.toISOString()}` : 'not running — prices and paper valuation are not updating' },
      { name: 'feed', ok: !!row && ['STREAMING', 'POLLING'].includes(row.state), detail: row ? `${row.state}${row.message ? ` — ${row.message}` : ''}` : 'no status yet' },
      { name: 'subscription-capacity', ok: !subs?.deferredNeeded?.length, detail: subs ? `${subs.entries}/${subs.capacity} instruments, ${subs.deferred} deferred` : 'unknown' },
      { name: 'rate-limits', ok: ![...Object.values(lanes), ...Object.values(apiLanes)].some((l) => l.circuit === 'OPEN'), detail: 'no circuit open' },
      { name: 'realtime-bridge', ok: rt ? rt.listenerConnected : true, detail: rt ? (rt.listenerConnected ? 'LISTEN connected' : 'LISTEN disconnected — REST falls back to DB reads') : 'not attached (tests)' },
      { name: 'paper-valuation', ok: alive && !!info.pnl, detail: info.pnl ? `${info.pnl.accounts} accounts, ${info.pnl.openPositions} open positions` : 'engine not running' },
    ];
    return {
      ok: checks.every((c) => c.ok),
      checks,
      worker: { alive, state: row?.state ?? null, streamState: info.streamState ?? null, phase: info.phase ?? null, lastTickAt: row?.lastTickAt?.toISOString() ?? null, lastTickAgeMs, lastRestAt: row?.lastRestAt?.toISOString() ?? null, restUsage: info.restUsage ?? null },
      subscriptions: subs ?? null,
      rateLimits: { worker: lanes, api: apiLanes, websocket: info.rateLimits?.websocket ?? null, policyVerifiedOn: info.rateLimits?.verifiedOn ?? null },
      quoteCache: { size: this.rt.svc.quotes.size(), ageMs: this.rt.svc.quotes.ageMs(), listenerConnected: this.rt.svc.quotes.listenerConnected, stats: this.rt.svc.quotes.stats },
      search: this.rt.search.stats,
      paperValuation: info.pnl ?? null,
      realtime: rt,
    };
  }
}
