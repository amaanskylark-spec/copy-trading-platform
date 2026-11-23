/**
 * One set of market-data / P&L services per API process (shared by the HTTP routes and the
 * Socket.IO bridge, which must see the same in-memory caches).
 */
import type { ApiDeps } from '../../deps.js';
import { MarketService } from './service.js';
import { InstrumentSearchService } from './instrument-search.service.js';
import { PnlLiveCache } from '../paper-pnl/live-cache.js';
import { PaperPnlQueryService } from '../paper-pnl/service.js';

export interface RealtimeStats {
  sockets: number;
  marketSubscribers: number;
  marketKeys: number;
  pnlRooms: number;
  emitted: { marketBatches: number; pnlMessages: number };
  listenerConnected: boolean;
}

export interface MarketRuntime {
  svc: MarketService;
  search: InstrumentSearchService;
  pnlLive: PnlLiveCache;
  pnl: PaperPnlQueryService;
  /** Filled in by the Socket.IO bridge when it is attached (absent in tests). */
  realtimeStats: () => RealtimeStats | null;
}

const runtimes = new WeakMap<ApiDeps, MarketRuntime>();

export function marketRuntime(deps: ApiDeps): MarketRuntime {
  let rt = runtimes.get(deps);
  if (!rt) {
    const svc = new MarketService(deps.db, deps.ecfg, deps.market);
    const pnlLive = new PnlLiveCache();
    rt = { svc, search: new InstrumentSearchService(deps.db, svc), pnlLive, pnl: new PaperPnlQueryService(deps.db, pnlLive), realtimeStats: () => null };
    runtimes.set(deps, rt);
  }
  return rt;
}
