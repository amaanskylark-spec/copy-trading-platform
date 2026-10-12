import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, toApiError } from './api';
import { useRealtime, type Topic } from './realtime';

/**
 * Fetch server state. Re-fetches (debounced) when any of `topics` is announced over Socket.IO and
 * after every socket reconnect, so the UI always converges on the database's truth.
 */
export function useResource<T>(fetcher: () => Promise<T>, deps: unknown[], opts: { topics?: Topic[]; intervalMs?: number; enabled?: boolean } = {}) {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(true);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const seq = useRef(0);
  const enabled = opts.enabled ?? true;

  const refresh = useCallback(async () => {
    const my = ++seq.current;
    try {
      const v = await fetcherRef.current();
      if (my === seq.current) {
        setData(v);
        setError(null);
      }
    } catch (e) {
      if (my === seq.current) setError(toApiError(e));
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    setLoading(true);
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, enabled]);

  const { subscribe } = useRealtime();
  const topicsKey = (opts.topics ?? []).join(',');
  useEffect(() => {
    if (!enabled || !opts.topics?.length) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsub = subscribe(opts.topics, () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void refresh(), 300);
    });
    return () => {
      unsub();
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topicsKey, enabled]);

  useEffect(() => {
    if (!enabled || !opts.intervalMs) return;
    const t = setInterval(() => void refresh(), opts.intervalMs);
    return () => clearInterval(t);
  }, [opts.intervalMs, enabled, refresh]);

  return { data, error, loading, refresh, setData };
}

/** Run a mutation with pending + error state. */
export function useAction<A extends unknown[], R>(fn: (...args: A) => Promise<R>) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const run = useCallback(
    async (...args: A): Promise<R | undefined> => {
      setPending(true);
      setError(null);
      try {
        return await fn(...args);
      } catch (e) {
        setError(toApiError(e));
        return undefined;
      } finally {
        setPending(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fn],
  );
  return { run, pending, error, setError };
}

export function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}
