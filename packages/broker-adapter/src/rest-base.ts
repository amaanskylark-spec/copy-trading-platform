/**
 * Shared plumbing for REST broker adapters: transport-error classification, a per-key order-rate
 * limiter and small parsing helpers. Broker-specific envelopes are interpreted by each adapter.
 */
import axios, { AxiosError, type AxiosInstance, type Method } from 'axios';
import type { OrderStatus } from '@ct/shared';
import { BrokerError } from './errors.js';
import { KeyedRateLimiter } from './rate-limiter.js';
import { Priority, type BrokerRateLimitManager } from './rate-limit-manager.js';
import type { ProviderId } from './rate-limit-policies.js';

export interface RestAdapterConfig {
  apiBase: string;
  timeoutMs: number;
  /** Local cap on order place/modify/cancel per API key. SEBI: >10/s needs exchange algo registration. */
  maxOrdersPerSecond: number;
  /** Central per-process rate-limit manager (order budget lane per API key). */
  rateLimits?: BrokerRateLimitManager;
}

export interface RawResponse {
  status: number;
  data: unknown;
  text: string;
}

export const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? n : 0;
};

export const str = (v: unknown): string => (v == null ? '' : String(v));

/** Classify an axios transport failure. `mutating` → ambiguous failures become UNKNOWN (reconcile). */
export function classifyTransport(e: unknown, mutating: boolean): BrokerError {
  if (e instanceof BrokerError) return e;
  const ax = e as AxiosError;
  const code = ax?.code ?? '';
  if (['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code)) {
    return new BrokerError('NETWORK_BEFORE_SEND', `Connection failed: ${code}`, { cause: e });
  }
  if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || code === 'ECONNRESET' || /timeout/i.test(ax?.message ?? '')) {
    return new BrokerError('TIMEOUT', `Broker request timed out (${code || 'timeout'})`, { cause: e });
  }
  return new BrokerError(mutating ? 'UNKNOWN' : 'SERVER_ERROR', ax?.message ?? String(e), { cause: e });
}

/** Status-code rules every broker shares. Returns null when the adapter must look at the body. */
export function commonHttpError(res: RawResponse, mutating: boolean): BrokerError | null {
  const { status, text } = res;
  if (status === 429 || /too many requests|rate limit/i.test(text)) return new BrokerError('RATE_LIMITED', 'Broker rate limit exceeded', { retryAfterMs: 1000 });
  if (status >= 500) return new BrokerError(mutating ? 'UNKNOWN' : 'SERVER_ERROR', `Broker HTTP ${status}`);
  return null;
}

/** Heuristic for "request IP is not the registered static IP" messages (wording differs by broker). */
export function looksLikeIpError(text: string): boolean {
  return /static ip|whitelist|white-list|not registered ip|ip address|invalid ip|ip not/i.test(text);
}

export abstract class RestBrokerBase {
  protected readonly http: AxiosInstance;
  private readonly limiter: KeyedRateLimiter;

  constructor(protected readonly rest: RestAdapterConfig) {
    this.http = axios.create({ baseURL: rest.apiBase, timeout: rest.timeoutMs, validateStatus: () => true });
    this.limiter = new KeyedRateLimiter(rest.maxOrdersPerSecond);
  }

  protected async send(
    opts: { method: Method; url: string; headers?: Record<string, string>; data?: unknown; params?: Record<string, unknown>; form?: boolean; baseURL?: string },
    mutating: boolean,
  ): Promise<RawResponse> {
    let data = opts.data;
    const headers: Record<string, string> = { Accept: 'application/json', ...(opts.headers ?? {}) };
    if (opts.form && data && typeof data === 'object') {
      const p = new URLSearchParams();
      for (const [k, v] of Object.entries(data as Record<string, unknown>)) if (v !== undefined && v !== null) p.append(k, String(v));
      data = p.toString();
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    } else if (data !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    try {
      const res = await this.http.request({ method: opts.method, url: opts.url, headers, data, params: opts.params, baseURL: opts.baseURL });
      const text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? '');
      return { status: res.status, data: res.data, text };
    } catch (e) {
      throw classifyTransport(e, mutating);
    }
  }

  protected async throttle(key: string) {
    const rl = this.rest.rateLimits;
    if (rl) {
      const provider = (this as unknown as { broker: ProviderId }).broker;
      try {
        // The permit is released immediately: the order lane is a pure rate budget (sliding windows).
        (await rl.acquire(provider, 'orders', key, { priority: Priority.CRITICAL, maxWaitMs: 3000 })).done({ ok: true });
      } catch (e) {
        throw new BrokerError('RATE_LIMITED', `Local order-rate limiter: ${(e as Error).message}`, { retryAfterMs: 1000 });
      }
      return;
    }
    const ok = await this.limiter.take(key, 3000);
    if (!ok) throw new BrokerError('RATE_LIMITED', 'Local order-rate limiter: budget exhausted', { retryAfterMs: 1000 });
  }
}

// ─── Time helpers (all brokers report IST wall-clock times) ───

const IST_MS = (5 * 60 + 30) * 60_000;

/** Next occurrence of hh:mm IST after `now`, minus a 1-minute safety margin. */
export function nextIstTime(hour: number, minute: number, now = Date.now()): Date {
  const ist = new Date(now + IST_MS);
  let t = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), hour, minute) - IST_MS;
  if (t <= now + 60_000) t += 24 * 3600_000;
  return new Date(t - 60_000);
}

/** "2026-10-12 09:15:03" / "2026-10-12T09:15:03" (IST, no zone) → ISO UTC. */
export function parseIstIso(s?: unknown): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(str(s).trim());
  if (!m) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - IST_MS).toISOString();
}

/** "12-Oct-2026 09:15:03" (IST) → ISO UTC. */
export function parseIstDmy(s?: unknown): string | null {
  const m = /^(\d{2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(str(s).trim());
  if (!m) return null;
  const mon = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(m[2].toLowerCase());
  if (mon < 0) return null;
  return new Date(Date.UTC(+m[3], mon, +m[1], +m[4], +m[5], +m[6]) - IST_MS).toISOString();
}

/** `exp` claim of a JWT access token (no signature check — only used to schedule re-login). */
export function jwtExpiry(token: string | undefined | null): Date | null {
  if (!token) return null;
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const payload = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as { exp?: number };
    return typeof payload.exp === 'number' ? new Date(payload.exp * 1000 - 60_000) : null;
  } catch {
    return null;
  }
}

/**
 * Text statuses used by Kite-style OMSes (Zerodha, Upstox, Angel): "COMPLETE", "OPEN",
 * "TRIGGER PENDING", "VALIDATION PENDING", "PUT ORDER REQ RECEIVED", "CANCELLED AMO", …
 */
export function mapTextStatus(raw: string | undefined | null, filled: number, qty: number): OrderStatus {
  const s = (raw ?? '').toLowerCase().trim().replace(/_/g, ' ');
  if (s === 'complete' || s === 'completed' || s === 'traded') return 'FILLED';
  if (s === 'rejected') return 'REJECTED';
  if (s === 'cancelled' || s === 'canceled' || s === 'cancelled amo') return 'CANCELLED';
  if (s === 'expired' || s === 'lapsed') return 'EXPIRED';
  if (s === 'trigger pending') return 'TRIGGER_PENDING';
  // "not modified" / "not cancelled" mean the request failed and the order is still live.
  if (s === 'open' || s === 'modified' || s === 'not modified' || s === 'not cancelled') return filled > 0 && filled < qty ? 'PARTIALLY_FILLED' : 'OPEN';
  if (s.includes('pending') || s.includes('received')) return 'PENDING';
  return 'UNKNOWN';
}
