import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { io, type Socket } from 'socket.io-client';
import { getAccessToken, refreshAccessToken } from './api';

/**
 * Socket.IO is a *refresh hint* only. Every update triggers a REST refetch of authoritative state,
 * and every (re)connect triggers a full resync. Trading never depends on this connection.
 */
export type Topic = 'account.updated' | 'alert' | 'configuration.updated' | 'copy_event' | 'copy_task' | 'group.updated' | 'kill_switch' | 'master.order' | 'risk.updated' | 'resync';

type Listener = (topic: Topic) => void;

interface RealtimeState {
  connected: boolean;
  subscribe: (topics: Topic[], fn: Listener) => () => void;
}

const Ctx = createContext<RealtimeState>({ connected: false, subscribe: () => () => undefined });

export function RealtimeProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  const [connected, setConnected] = useState(false);
  const listeners = useRef(new Set<{ topics: Set<Topic>; fn: Listener }>());

  useEffect(() => {
    if (!enabled) return;
    const emit = (topic: Topic) => {
      for (const l of listeners.current) if (topic === 'resync' || l.topics.has(topic)) l.fn(topic);
    };
    const socket: Socket = io({
      path: '/socket.io',
      // Function form: a fresh in-memory access token is used on every (re)connect.
      auth: (cb) => cb({ token: getAccessToken() }),
      reconnectionDelay: 1000,
      reconnectionDelayMax: 10_000,
    });
    socket.on('connect', () => {
      setConnected(true);
      emit('resync');
    });
    socket.on('disconnect', () => setConnected(false));
    socket.on('connect_error', async (err) => {
      setConnected(false);
      if (err.message === 'unauthenticated') await refreshAccessToken();
    });
    socket.on('update', (msg: { kind: Topic }) => emit(msg.kind));
    return () => {
      socket.close();
      setConnected(false);
    };
  }, [enabled]);

  const subscribe = (topics: Topic[], fn: Listener) => {
    const entry = { topics: new Set(topics), fn };
    listeners.current.add(entry);
    return () => {
      listeners.current.delete(entry);
    };
  };

  return <Ctx.Provider value={{ connected, subscribe }}>{children}</Ctx.Provider>;
}

export const useRealtime = () => useContext(Ctx);
