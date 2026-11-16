import { useEffect } from 'react';
import { api } from '../../lib/api';
import { useResource } from '../../lib/hooks';
import { useRealtime } from '../../lib/realtime';
import { useToast } from '../ui';

/** In-app delivery of server-evaluated market alerts: toast on trigger + unread count for the nav badge. */
export function useMarketAlertNotifications(): number {
  const toast = useToast();
  const { subscribe } = useRealtime();
  const unread = useResource(() => api.list<unknown>('/market-alerts/history', { unread: 'true', pageSize: 1 }) as unknown as Promise<{ meta: { unread: number } }>, [], { topics: ['market.alert'], intervalMs: 120_000 });
  useEffect(
    () =>
      subscribe(['market.alert'], (_topic, data) => {
        const d = data as { message?: string; symbol?: string } | undefined;
        if (d?.message) toast('info', `🔔 ${d.message}`);
      }),
    [], // eslint-disable-line react-hooks/exhaustive-deps -- listener registry is ref-backed
  );
  return unread.data?.meta.unread ?? 0;
}
