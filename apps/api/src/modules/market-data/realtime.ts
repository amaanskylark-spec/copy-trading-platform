/**
 * Market realtime bridge (Socket.IO) — the browser side of the central subscription manager.
 *
 *  browser ── market:subscribe {keys, snap, universe} ──▶ API
 *      API: joins market:<EXCHANGE>:<SYMBOL> rooms, writes ONE demand row set per socket
 *           (market_subscriptions, TTL) and NOTIFYs ct_market_demand so the worker re-syncs now
 *  market worker ── NOTIFY ct_market {t: CompactTick[]} ──▶ API
 *      API: updates its QuoteCacheService, then emits one coalesced `market:quotes` batch per socket
 *           every BATCH_MS, containing only instruments whose rooms that socket is in
 *
 * The browser keeps ONE socket and declares the union of what is visible (no per-row requests);
 * this module never talks to the broker. Purely informational — nothing here is on the order path.
 */
import type { Server, Socket } from 'socket.io';
import type { PrismaClient } from '@ct/database';
import type { Logger } from '@ct/engine';
import { MARKET_DEMAND_CHANNEL, MARKET_REALTIME_CHANNEL, type CompactTick } from '@ct/shared';
import type { RealtimeChannel } from '../../realtime/socket.js';
import type { MarketService } from './service.js';

const KEY_RE = /^(NSE|BSE):\d{1,12}$/;
export const MAX_SOCKET_KEYS = 400;
export const MAX_SOCKET_SNAP = 5;
const TTL_MS = 120_000;
const BATCH_MS = 250;

interface SubState {
  keys: Set<string>;
  snap: Set<string>;
  universe: boolean;
  rooms: Map<string, string>; // key → room
}

export interface MarketRealtime extends RealtimeChannel {
  subscriptionCount: () => number;
  stats: () => { sockets: number; keys: number; batches: number };
}

export function attachMarketRealtime(io: Server, db: PrismaClient, log: Logger, svc?: MarketService): MarketRealtime {
  const subs = new Map<string, SubState>();
  const pendingWrites = new Map<string, NodeJS.Timeout>();
  const outbox = new Map<string, Map<string, CompactTick>>();
  let outboxTimer: NodeJS.Timeout | null = null;
  const epoch = Date.now();
  let seq = 0;
  let batches = 0;
  const versions = new Map<string, number>();

  const ownerKey = (s: Socket) => `sock:${s.id}`;

  const roomOf = async (key: string): Promise<string> => {
    const [ex, token] = key.split(':') as [string, string];
    const inst = svc ? (await svc.instruments()).byKey.get(key) : undefined;
    return `market:${ex}:${inst?.symbol ?? token}`;
  };

  const persist = async (socketId: string, st: SubState | null) => {
    const owner = `sock:${socketId}`;
    try {
      await db.$transaction(async (tx) => {
        await tx.marketSubscription.deleteMany({ where: { ownerKey: owner } });
        if (!st) return;
        const expiresAt = new Date(Date.now() + TTL_MS);
        const rows = [
          ...[...st.keys].filter((k) => !st.snap.has(k)).map((k) => ({ k, mode: 'QUOTE' })),
          ...[...st.snap].map((k) => ({ k, mode: 'SNAP' })),
        ].map(({ k, mode }) => {
          const [exchange, token] = k.split(':') as [string, string];
          return { ownerKey: owner, exchange, token, mode, expiresAt };
        });
        if (st.universe) rows.push({ ownerKey: owner, exchange: '*', token: 'UNIVERSE', mode: 'GROUP', expiresAt });
        if (rows.length) await tx.marketSubscription.createMany({ data: rows, skipDuplicates: true });
      });
      // Wake the worker's subscription manager (payload-free hint; the table is the source of truth).
      await db.$executeRaw`SELECT pg_notify(${MARKET_DEMAND_CHANNEL}, '')`;
    } catch (e) {
      log.warn('market subscription persist failed', { err: (e as Error).message });
    }
  };

  const schedule = (socketId: string) => {
    const t = pendingWrites.get(socketId);
    if (t) clearTimeout(t);
    pendingWrites.set(
      socketId,
      setTimeout(() => {
        pendingWrites.delete(socketId);
        void persist(socketId, subs.get(socketId) ?? null);
      }, 300),
    );
  };

  const flushOutbox = () => {
    outboxTimer = null;
    seq++;
    for (const [id, m] of outbox) {
      const sock = io.sockets.sockets.get(id);
      if (sock && m.size) {
        sock.emit('market:quotes', { e: epoch, s: seq, t: [...m.values()] });
        batches++;
      }
    }
    outbox.clear();
  };

  io.on('connection', (socket) => {
    socket.on('market:subscribe', async (msg: unknown) => {
      const m = (msg ?? {}) as { keys?: unknown; snap?: unknown; universe?: unknown };
      const clean = (v: unknown, max: number) => (Array.isArray(v) ? [...new Set(v.filter((k): k is string => typeof k === 'string' && KEY_RE.test(k)))].slice(0, max) : []);
      const snap = clean(m.snap, MAX_SOCKET_SNAP);
      const keys = clean(m.keys, MAX_SOCKET_KEYS);
      const v = (versions.get(socket.id) ?? 0) + 1;
      versions.set(socket.id, v);
      const st: SubState = { keys: new Set([...keys, ...snap]), snap: new Set(snap), universe: m.universe === true, rooms: new Map() };
      const known = subs.get(socket.id)?.rooms;
      for (const k of st.keys) st.rooms.set(k, known?.get(k) ?? (await roomOf(k)));
      if (versions.get(socket.id) !== v || !socket.connected) return; // a newer declaration arrived meanwhile
      const prev = subs.get(socket.id);
      // Room membership diff (market data is public to every authenticated user).
      for (const [k, room] of prev?.rooms ?? []) if (!st.rooms.has(k)) void socket.leave(room);
      for (const [k, room] of st.rooms) if (!prev?.rooms.has(k)) void socket.join(room);
      if (!st.keys.size && !st.universe) subs.delete(socket.id);
      else subs.set(socket.id, st);
      schedule(socket.id);
    });
    socket.on('disconnect', () => {
      subs.delete(socket.id);
      versions.delete(socket.id);
      outbox.delete(socket.id);
      const t = pendingWrites.get(socket.id);
      if (t) clearTimeout(t);
      pendingWrites.delete(socket.id);
      void db.marketSubscription
        .deleteMany({ where: { ownerKey: ownerKey(socket) } })
        .then(() => db.$executeRaw`SELECT pg_notify(${MARKET_DEMAND_CHANNEL}, '')`)
        .catch(() => undefined);
    });
  });

  // Keep TTL rows alive while sockets stay connected.
  const refresher = setInterval(() => {
    if (!subs.size) return;
    void db.marketSubscription
      .updateMany({ where: { ownerKey: { in: [...subs.keys()].map((id) => `sock:${id}`) } }, data: { expiresAt: new Date(Date.now() + TTL_MS) } })
      .catch((e) => log.warn('market subscription refresh failed', { err: (e as Error).message }));
  }, 45_000);
  refresher.unref();

  // Startup: rows from a previous API process are orphaned.
  void db.marketSubscription.deleteMany({ where: { ownerKey: { startsWith: 'sock:' } } }).catch(() => undefined);

  return {
    channel: MARKET_REALTIME_CHANNEL,
    /** Fan out a NOTIFY payload from the market-data worker (coalesced per socket). */
    onNotify(payload: string) {
      let ticks: CompactTick[];
      try {
        ticks = (JSON.parse(payload) as { t: CompactTick[] }).t;
      } catch {
        return;
      }
      if (!Array.isArray(ticks) || !ticks.length) return;
      svc?.quotes.ingest(ticks);
      if (!subs.size) return;
      for (const [id, st] of subs) {
        let box: Map<string, CompactTick> | undefined;
        for (const t of ticks) {
          const k = `${t[0]}:${t[1]}`;
          if (!st.keys.has(k)) continue;
          if (!box) {
            box = outbox.get(id);
            if (!box) outbox.set(id, (box = new Map()));
          }
          const cur = box.get(k);
          if (!cur || cur[9] <= t[9]) box.set(k, t); // newest wins
        }
      }
      if (outbox.size && !outboxTimer) outboxTimer = setTimeout(flushOutbox, BATCH_MS);
    },
    onListener(up: boolean) {
      if (svc) svc.quotes.listenerConnected = up;
    },
    subscriptionCount: () => subs.size,
    stats: () => ({ sockets: subs.size, keys: new Set([...subs.values()].flatMap((s) => [...s.keys])).size, batches }),
    close() {
      clearInterval(refresher);
      if (outboxTimer) clearTimeout(outboxTimer);
      for (const t of pendingWrites.values()) clearTimeout(t);
    },
  };
}
