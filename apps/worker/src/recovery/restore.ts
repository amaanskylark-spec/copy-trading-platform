/**
 * Restart recovery for the market-data worker. Nothing here depends on a browser:
 *   1. last known quotes are reloaded from market_data_snapshots (QuoteStore.load, done by the caller),
 *   2. open paper positions are rebuilt from fills (orders) → POSITION subscriptions,
 *   3. active market alerts → ALERT subscriptions, index cards → INDEX subscriptions,
 *   4. still-valid browser demand rows (market_subscriptions, TTL) → VISIBLE / DETAIL subscriptions.
 * All of it is registered with the subscription manager BEFORE the stream connects, so the first
 * subscribe request already contains everything positions and alerts need.
 */
import type { Db } from '@ct/database';
import type { InstrumentRef } from '@ct/market-data';
import { collectConsumers } from '../market/demand.js';
import type { MarketDataSubscriptionManager } from '../market-data/subscription-manager.js';
import type { PaperPnLService } from '../paper-pnl/service.js';

export async function restoreSubscriptions(db: Db, manager: MarketDataSubscriptionManager, pnl: PaperPnLService | null, universe: InstrumentRef[], now = new Date()) {
  if (pnl) await pnl.reload();
  const c = await collectConsumers(db, universe, now);
  const positions = pnl?.consumers() ?? [];
  manager.syncSource('indices', c.indices, now.getTime());
  manager.syncSource('alerts', c.alerts, now.getTime());
  manager.syncSource('positions', positions, now.getTime());
  manager.syncSource('frontend', c.frontend, now.getTime());
  return { positions: positions.length, alerts: c.alerts.length, indices: c.indices.length, frontend: c.frontend.length, universeActive: c.universeActive };
}
