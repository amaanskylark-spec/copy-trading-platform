import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import pg from 'pg';
import { REALTIME_CHANNEL, type Logger } from '@ct/engine';
import { MARKET_REALTIME_CHANNEL } from '@ct/shared';
import { verifyAccessToken } from '../middleware/auth.js';

/**
 * Socket.IO bridge. The worker and API publish hints through Postgres NOTIFY; this LISTENs and
 * forwards them to the owning user's room. Trading never depends on a connected browser — this
 * is purely a dashboard refresh signal; clients reload authoritative state over REST.
 */
export function attachRealtime(
  http: HttpServer,
  opts: { databaseUrl: string; jwtSecret: string; corsOrigins: string[]; log: Logger; onIo?: (io: Server) => { onNotify: (payload: string) => void; close?: () => void } },
) {
  const io = new Server(http, { path: '/socket.io', cors: { origin: opts.corsOrigins, credentials: true } });
  let market: { onNotify: (payload: string) => void; close?: () => void } | null = null;

  io.use((socket, next) => {
    try {
      const token = (socket.handshake.auth as { token?: string })?.token;
      if (!token) return next(new Error('unauthenticated'));
      const user = verifyAccessToken(token, opts.jwtSecret);
      socket.data.userId = user.id;
      next();
    } catch {
      next(new Error('unauthenticated'));
    }
  });
  io.on('connection', (socket) => {
    socket.join(`user:${socket.data.userId}`);
    socket.emit('hello', { at: new Date().toISOString() });
  });
  // Market-data fan-out (separate channel; registered after auth middleware so sockets are authenticated).
  market = opts.onIo?.(io) ?? null;

  let client: pg.Client | null = null;
  let stopped = false;
  const connect = async () => {
    if (stopped) return;
    client = new pg.Client({ connectionString: opts.databaseUrl.replace(/\?schema=[^&]+/, '') });
    client.on('notification', (msg) => {
      if (!msg.payload) return;
      if (msg.channel === MARKET_REALTIME_CHANNEL) {
        market?.onNotify(msg.payload);
        return;
      }
      try {
        const p = JSON.parse(msg.payload) as { userId: string; kind: string; data: unknown; at: string };
        io.to(`user:${p.userId}`).emit('update', { kind: p.kind, data: p.data, at: p.at });
      } catch {
        /* ignore */
      }
    });
    client.on('error', (e) => {
      opts.log.warn('realtime listener error', { err: e.message });
    });
    client.on('end', () => {
      if (!stopped) setTimeout(() => void connect().catch(() => undefined), 2000);
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${REALTIME_CHANNEL}`);
      if (market) await client.query(`LISTEN ${MARKET_REALTIME_CHANNEL}`);
      opts.log.info('realtime listener connected');
    } catch (e) {
      opts.log.warn('realtime listener connect failed; retrying', { err: (e as Error).message });
      setTimeout(() => void connect().catch(() => undefined), 3000);
    }
  };
  void connect();

  return {
    io,
    async close() {
      stopped = true;
      market?.close?.();
      io.close();
      await client?.end().catch(() => undefined);
    },
  };
}
