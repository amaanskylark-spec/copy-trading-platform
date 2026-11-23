/**
 * P&L rooms (server-authorized):
 *   pnl:user:<id>      joined automatically for the authenticated user
 *   pnl:account:<id>   `pnl:join {scope:'account', id}` — only for the caller's own accounts
 *   pnl:group:<id>     `pnl:join {scope:'group', id}`   — only for the caller's own groups
 * Messages come from the market-data worker (NOTIFY ct_pnl), already coalesced; every message
 * carries (epoch, seq) so clients can drop out-of-order updates. Joining never changes valuation.
 */
import type { Server } from 'socket.io';
import type { PrismaClient } from '@ct/database';
import type { Logger } from '@ct/engine';
import { PNL_REALTIME_CHANNEL, type PnlAccountPositionsMessage, type PnlUserMessage } from '@ct/shared';
import type { RealtimeChannel } from './socket.js';
import type { PnlLiveCache } from '../modules/paper-pnl/live-cache.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function canJoinPnlRoom(db: PrismaClient, userId: string, scope: unknown, id: unknown): Promise<string | null> {
  if (scope === 'user') return id == null || id === userId ? `pnl:user:${userId}` : null;
  if (typeof id !== 'string' || !UUID_RE.test(id)) return null;
  if (scope === 'account') return (await db.brokerAccount.findFirst({ where: { id, userId, deletedAt: null }, select: { id: true } })) ? `pnl:account:${id}` : null;
  if (scope === 'group') return (await db.copyGroup.findFirst({ where: { id, userId, deletedAt: null }, select: { id: true } })) ? `pnl:group:${id}` : null;
  return null;
}

export function attachPnlRealtime(io: Server, db: PrismaClient, live: PnlLiveCache, log: Logger): RealtimeChannel & { stats: () => { rooms: number; messages: number } } {
  let messages = 0;
  io.on('connection', (socket) => {
    const userId = socket.data.userId as string;
    void socket.join(`pnl:user:${userId}`);
    socket.on('pnl:join', async (msg: { scope?: unknown; id?: unknown } | undefined, ack?: (r: { ok: boolean; room?: string; error?: string }) => void) => {
      try {
        const room = await canJoinPnlRoom(db, userId, msg?.scope, msg?.id);
        if (!room) return ack?.({ ok: false, error: 'forbidden' });
        await socket.join(room);
        ack?.({ ok: true, room });
      } catch (e) {
        log.warn('pnl:join failed', { err: (e as Error).message });
        ack?.({ ok: false, error: 'error' });
      }
    });
    socket.on('pnl:leave', (msg: { room?: unknown } | undefined) => {
      if (typeof msg?.room === 'string' && msg.room.startsWith('pnl:') && msg.room !== `pnl:user:${userId}`) void socket.leave(msg.room);
    });
  });

  return {
    channel: PNL_REALTIME_CHANNEL,
    onNotify(payload: string) {
      let m: PnlUserMessage | PnlAccountPositionsMessage;
      try {
        m = JSON.parse(payload);
      } catch {
        return;
      }
      if (!m || m.v !== 1 || typeof m.u !== 'string') return;
      if (!live.apply(m)) return; // older than what we already delivered
      messages++;
      if ('k' in m && m.k === 'p') {
        io.to(`pnl:account:${m.acc}`).emit('pnl:positions', m);
        return;
      }
      const u = m as PnlUserMessage;
      io.to(`pnl:user:${u.u}`).emit('pnl:update', u);
      for (const a of u.a) io.to(`pnl:account:${a[0]}`).emit('pnl:account', { e: u.e, s: u.s, at: u.at, a });
      for (const g of u.g) io.to(`pnl:group:${g[0]}`).emit('pnl:group', { e: u.e, s: u.s, at: u.at, g });
    },
    stats: () => ({ rooms: [...io.sockets.adapter.rooms.keys()].filter((r) => r.startsWith('pnl:')).length, messages }),
  };
}
