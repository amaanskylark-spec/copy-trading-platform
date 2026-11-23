/**
 * Which instruments to stream right now. Priority order (highest first) so the 1000-subscription
 * session cap always keeps what matters:
 *   1. tracked indices (dashboard / overview — small, always on)
 *   2. instruments with an open detail view (SNAP: depth, circuits, 52-week range)
 *   3. instruments with enabled market alerts (backend evaluation works with the browser closed)
 *   4. instruments on screen (watchlists, tables)
 *   5. the index-constituent universe — ONLY while a movers / heatmap / sectors / stocks view is open
 */
import type { Db } from '@ct/database';
import { INDICES } from '@ct/shared';
import type { InstrumentRef, StreamMode } from '@ct/market-data';
import type { ConsumerItem } from '../market-data/subscription-manager.js';

export const UNIVERSE_GROUP = 'UNIVERSE';

export interface Demand {
  desired: Map<string, { ref: InstrumentRef; mode: StreamMode }>;
  snapKeys: Set<string>;
  universeActive: boolean;
  counts: { indices: number; snap: number; alerts: number; views: number; universe: number };
}

export async function computeDemand(db: Db, universe: InstrumentRef[], max: number, now = new Date()): Promise<Demand> {
  await db.marketSubscription.deleteMany({ where: { expiresAt: { lt: now } } });
  const [subs, alerts] = await Promise.all([
    db.marketSubscription.findMany({ where: { expiresAt: { gte: now } }, select: { exchange: true, token: true, mode: true } }),
    db.marketAlert.findMany({ where: { enabled: true, status: 'ACTIVE' }, select: { exchange: true, token: true }, distinct: ['exchange', 'token'] }),
  ]);
  const desired = new Map<string, { ref: InstrumentRef; mode: StreamMode }>();
  const add = (ref: InstrumentRef, mode: StreamMode) => {
    const k = `${ref.exchange}:${ref.token}`;
    const cur = desired.get(k);
    if (!cur) desired.set(k, { ref, mode });
    else if (mode === 'SNAP' && cur.mode !== 'SNAP') cur.mode = 'SNAP';
  };
  for (const i of INDICES) add({ exchange: i.exchange, token: i.token }, 'QUOTE');
  const snapKeys = new Set<string>();
  for (const s of subs) if (s.mode === 'SNAP') {
    add({ exchange: s.exchange, token: s.token }, 'SNAP');
    snapKeys.add(`${s.exchange}:${s.token}`);
  }
  for (const a of alerts) add(a, 'QUOTE');
  let views = 0;
  let universeActive = false;
  for (const s of subs) {
    if (s.mode === 'GROUP' && s.token === UNIVERSE_GROUP) universeActive = true;
    else if (s.mode === 'QUOTE') {
      add({ exchange: s.exchange, token: s.token }, 'QUOTE');
      views++;
    }
  }
  const before = desired.size;
  if (universeActive) for (const r of universe) add(r, 'QUOTE');
  const capped = new Map([...desired.entries()].slice(0, max));
  return { desired: capped, snapKeys, universeActive, counts: { indices: INDICES.length, snap: snapKeys.size, alerts: alerts.length, views, universe: desired.size - before } };
}

/**
 * Consumers for the central MarketDataSubscriptionManager, grouped by the producer that owns them.
 * (Open paper positions are added separately by the PaperPnLService — it knows them in memory.)
 */
export async function collectConsumers(db: Db, universe: InstrumentRef[], now = new Date()): Promise<{ indices: ConsumerItem[]; alerts: ConsumerItem[]; frontend: ConsumerItem[]; universeActive: boolean }> {
  await db.marketSubscription.deleteMany({ where: { expiresAt: { lt: now } } });
  const [subs, alerts] = await Promise.all([
    db.marketSubscription.findMany({ where: { expiresAt: { gte: now } }, select: { ownerKey: true, exchange: true, token: true, mode: true } }),
    db.marketAlert.findMany({ where: { enabled: true, status: 'ACTIVE' }, select: { id: true, exchange: true, token: true } }),
  ]);
  const indices: ConsumerItem[] = INDICES.map((i) => ({ consumerId: 'system:index-cards', kind: 'INDEX', ref: { exchange: i.exchange, token: i.token }, mode: 'QUOTE' }));
  const alertItems: ConsumerItem[] = alerts.map((a) => ({ consumerId: `alert:${a.id}`, kind: 'ALERT', ref: { exchange: a.exchange, token: a.token }, mode: 'QUOTE' }));
  const frontend: ConsumerItem[] = [];
  let universeActive = false;
  for (const s of subs) {
    if (s.mode === 'GROUP' && s.token === UNIVERSE_GROUP) {
      universeActive = true;
      for (const r of universe) frontend.push({ consumerId: s.ownerKey, kind: 'UNIVERSE', ref: r, mode: 'QUOTE' });
    } else if (s.mode === 'SNAP') frontend.push({ consumerId: s.ownerKey, kind: 'DETAIL', ref: { exchange: s.exchange, token: s.token }, mode: 'SNAP' });
    else if (s.mode === 'QUOTE') frontend.push({ consumerId: s.ownerKey, kind: 'VISIBLE', ref: { exchange: s.exchange, token: s.token }, mode: 'QUOTE' });
  }
  return { indices, alerts: alertItems, frontend, universeActive };
}
