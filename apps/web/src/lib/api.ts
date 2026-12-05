import axios, { AxiosError, type AxiosRequestConfig } from 'axios';

/**
 * REST client. The access token lives ONLY in memory (never localStorage). The refresh token is an
 * httpOnly cookie scoped to /api/v1/auth, so a page reload silently re-authenticates via /refresh.
 */
let accessToken: string | null = null;
let onUnauthenticated: (() => void) | null = null;

export const setAccessToken = (t: string | null) => {
  accessToken = t;
};
export const getAccessToken = () => accessToken;
export const setUnauthenticatedHandler = (fn: () => void) => {
  onUnauthenticated = fn;
};

export const http = axios.create({ baseURL: '/api/v1', withCredentials: true, timeout: 20_000 });

http.interceptors.request.use((cfg) => {
  if (accessToken) cfg.headers.Authorization = `Bearer ${accessToken}`;
  return cfg;
});

let refreshing: Promise<string | null> | null = null;
export async function refreshAccessToken(): Promise<string | null> {
  if (!refreshing) {
    refreshing = axios
      .post('/api/v1/auth/refresh', {}, { withCredentials: true })
      .then((r) => {
        setAccessToken(r.data.data.accessToken);
        return r.data.data.accessToken as string;
      })
      .catch(() => {
        setAccessToken(null);
        return null;
      })
      .finally(() => {
        refreshing = null;
      });
  }
  return refreshing;
}

http.interceptors.response.use(
  (r) => r,
  async (error: AxiosError) => {
    const cfg = error.config as (AxiosRequestConfig & { _retried?: boolean }) | undefined;
    const isAuthCall = cfg?.url?.startsWith('/auth/');
    if (error.response?.status === 401 && cfg && !cfg._retried && !isAuthCall) {
      const code = (error.response.data as ApiErrorBody | undefined)?.error?.code;
      // REAUTH_REQUIRED means "wrong/missing password for a sensitive action", not an expired session.
      if (code !== 'REAUTH_REQUIRED') {
        cfg._retried = true;
        const t = await refreshAccessToken();
        if (t) return http.request(cfg);
        onUnauthenticated?.();
      }
    }
    return Promise.reject(error);
  },
);

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown };
}

/** True for requests cancelled through an AbortController (obsolete page/search/quote requests). */
export const isAbort = (e: unknown) => (e as { code?: string; name?: string })?.code === 'ERR_CANCELED' || (e as { name?: string })?.name === 'CanceledError' || (e as { name?: string })?.name === 'AbortError' || (e as { code?: string })?.code === 'CANCELED';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

export function toApiError(e: unknown): ApiError {
  // Already normalised (api.* helpers throw ApiError; useAction normalises again) — keep code & details.
  if (e instanceof ApiError) return e;
  const ax = e as AxiosError<ApiErrorBody>;
  if (ax?.code === 'ERR_CANCELED') return new ApiError(0, 'CANCELED', 'Request cancelled');
  if (ax?.isAxiosError) {
    const body = ax.response?.data;
    if (body?.error) return new ApiError(ax.response!.status, body.error.code, body.error.message, body.error.details);
    if (!ax.response) return new ApiError(0, 'NETWORK', 'Cannot reach the server. Check your connection.');
    return new ApiError(ax.response.status, 'HTTP_' + ax.response.status, ax.message);
  }
  return new ApiError(0, 'UNKNOWN', (e as Error)?.message ?? 'Unexpected error');
}

/** Small typed helpers that unwrap `{ data }`. */
export const api = {
  async get<T>(url: string, params?: Record<string, unknown>, opts?: { signal?: AbortSignal }): Promise<T> {
    try {
      return (await http.get(url, { params, signal: opts?.signal })).data.data as T;
    } catch (e) {
      throw toApiError(e);
    }
  },
  async list<T>(url: string, params?: Record<string, unknown>, opts?: { signal?: AbortSignal }): Promise<{ data: T[]; meta?: { page: number; pageSize: number; total: number } }> {
    try {
      return (await http.get(url, { params, signal: opts?.signal })).data;
    } catch (e) {
      throw toApiError(e);
    }
  },
  async post<T>(url: string, body?: unknown): Promise<T> {
    try {
      return (await http.post(url, body ?? {})).data.data as T;
    } catch (e) {
      throw toApiError(e);
    }
  },
  async put<T>(url: string, body?: unknown): Promise<T> {
    try {
      return (await http.put(url, body ?? {})).data.data as T;
    } catch (e) {
      throw toApiError(e);
    }
  },
  async patch<T>(url: string, body?: unknown): Promise<T> {
    try {
      return (await http.patch(url, body ?? {})).data.data as T;
    } catch (e) {
      throw toApiError(e);
    }
  },
  async del<T>(url: string): Promise<T> {
    try {
      return (await http.delete(url)).data.data as T;
    } catch (e) {
      throw toApiError(e);
    }
  },
};
