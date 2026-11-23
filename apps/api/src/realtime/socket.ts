import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import pg from 'pg';
import { REALTIME_CHANNEL, type Logger } from '@ct/engine';
import { verifyAccessToken } from '../middleware/auth.js';

/** An extra NOTIFY channel bridged to Socket.IO (market ticks, P&L …). */
export interface RealtimeChannel {
  channel: string;
  onNotify: (payload: string) => void;
  /** LISTEN connection state (used to decide cache TTLs and to mark data stale on the server). */
  onListener?: (connected: boolean) => void;
  close?: () => void;
}

/**
 * Socket.IO bridge. The worker and API publish hints through Postgres NOTIFY; this LISTENs and
 * forwards them to the owning user's room. Trading never depends on a connected browser — this
 * is purely a dashboard refresh signal; clients reload authoritative state over REST.
 */
export function attachRealtime(
  http: HttpServer,
  opts: { databaseUrl: string; jwtSecret: string; corsOrigins: string[]; log: Logger; onIo?: (io: Server) => RealtimeChannel[] },
) {
  const io = new Server(http, { path: '/socket.io', cors: { origin: opts.corsOrigins, credentials: true } });
  let channels: RealtimeChannel[] = [];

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
  // Market-data / P&L fan-out (separate channels; registered after auth middleware so sockets are authenticated).
  channels = opts.onIo?.(io) ?? [];
  const byChannel = new Map(channels.map((c) => [c.channel, c]));
  const setListener = (up: boolean) => channels.forEach((c) => c.onListener?.(up));

  let client: pg.Client | null = null;
  let stopped = false;
  const connect = async () => {
    if (stopped) return;
    client = new pg.Client({ connectionString: opts.databaseUrl.replace(/\?schema=[^&]+/, '') });
    client.on('notification', (msg) => {
      if (!msg.payload) return;
      const ch = byChannel.get(msg.channel);
      if (ch) {
        ch.onNotify(msg.payload);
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
      setListener(false);
      if (!stopped) setTimeout(() => void connect().catch(() => undefined), 2000);
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${REALTIME_CHANNEL}`);
      for (const c of channels) await client.query(`LISTEN ${c.channel}`);
      setListener(true);
      opts.log.info('realtime listener connected', { channels: [REALTIME_CHANNEL, ...channels.map((c) => c.channel)] });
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
      channels.forEach((c) => c.close?.());
      io.close();
      await client?.end().catch(() => undefined);
    },
  };
}
