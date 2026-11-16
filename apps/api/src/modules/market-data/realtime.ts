/**
 * Market realtime bridge (Socket.IO).
 *
 *  browser ── market:subscribe {keys, snap, universe} ──▶ API ──▶ market_subscriptions (TTL rows)
 *  market worker ── NOTIFY ct_market {t: CompactTick[]} ──▶ API ── market:quotes (filtered per socket)
 *
 * Each socket receives only the instruments it asked for. Subscription rows expire automatically
 * (TTL refreshed while the socket is connected), so the worker stops streaming instruments nobody
 * is looking at. Purely informational — nothing here is on the order path.
 */
import type { Server, Socket } from 'socket.io';
import type { PrismaClient } from '@ct/database';
import type { Logger } from '@ct/engine';
import type { CompactTick } from '@ct/shared';

const KEY_RE = /^(NSE|BSE):\d{1,12}$/;
export const MAX_SOCKET_KEYS = 400;
export const MAX_SOCKET_SNAP = 5;
const TTL_MS = 120_000;

interface SubState {
  keys: Set<string>;
  snap: Set<string>;
  universe: boolean;
}

export function attachMarketRealtime(io: Server, db: PrismaClient, log: Logger) {
  const subs = new Map<string, SubState>();
  const pendingWrites = new Map<string, NodeJS.Timeout>();

  const ownerKey = (s: Socket) => `sock:${s.id}`;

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
      }, 400),
    );
  };

  io.on('connection', (socket) => {
    socket.on('market:subscribe', (msg: unknown) => {
      const m = (msg ?? {}) as { keys?: unknown; snap?: unknown; universe?: unknown };
      const clean = (v: unknown, max: number) => (Array.isArray(v) ? [...new Set(v.filter((k): k is string => typeof k === 'string' && KEY_RE.test(k)))].slice(0, max) : []);
      const snap = clean(m.snap, MAX_SOCKET_SNAP);
      const keys = clean(m.keys, MAX_SOCKET_KEYS);
      const st: SubState = { keys: new Set([...keys, ...snap]), snap: new Set(snap), universe: m.universe === true };
      if (!st.keys.size && !st.universe) subs.delete(socket.id);
      else subs.set(socket.id, st);
      schedule(socket.id);
    });
    socket.on('disconnect', () => {
      subs.delete(socket.id);
      const t = pendingWrites.get(socket.id);
      if (t) clearTimeout(t);
      pendingWrites.delete(socket.id);
      void db.marketSubscription.deleteMany({ where: { ownerKey: ownerKey(socket) } }).catch(() => undefined);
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
    /** Fan out a NOTIFY payload from the market-data worker. */
    onNotify(payload: string) {
      if (!subs.size) return;
      let ticks: CompactTick[];
      try {
        ticks = (JSON.parse(payload) as { t: CompactTick[] }).t;
      } catch {
        return;
      }
      if (!Array.isArray(ticks) || !ticks.length) return;
      for (const [id, st] of subs) {
        const sock = io.sockets.sockets.get(id);
        if (!sock) continue;
        const mine = ticks.filter((t) => st.keys.has(`${t[0]}:${t[1]}`));
        if (mine.length) sock.emit('market:quotes', mine);
      }
    },
    subscriptionCount: () => subs.size,
    close() {
      clearInterval(refresher);
      for (const t of pendingWrites.values()) clearTimeout(t);
    },
  };
}
