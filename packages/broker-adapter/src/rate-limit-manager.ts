/**
 * BrokerRateLimitManager — the single gate for broker REST traffic inside one process.
 *
 * Lanes are keyed provider | endpoint group | client key, so:
 *   - the order budget and the market-data budget are separate lanes (UI quote refreshes can never
 *     delay an order or a reconciliation read),
 *   - within a lane, waiters are served strictly by priority (CRITICAL > HIGH > NORMAL > LOW) and
 *     LOW (UI) work may only use `lowPriorityShare` of each window,
 *   - queues are bounded (overflow evicts the least important waiter),
 *   - multi-window limits (per second / minute / hour / day) are sliding windows,
 *   - 429/403-rate responses pause the lane for Retry-After (or 1 s),
 *   - an optional circuit breaker fails fast while a provider is unhealthy (never on order
 *     mutations — an order with an unknown outcome is reconciled, not retried).
 *
 * `run()` retries ONLY when the caller declares the request safe (idempotent reads) and the failure
 * is retryable — exponential backoff with full jitter, never shorter than Retry-After.
 *
 * In-memory by design: a throttle, never a source of truth. Each endpoint group is owned by exactly
 * one process (see README "Market data → process ownership"), so per-process lanes are sufficient.
 */
import { DEFAULT_RATE_POLICIES, resolveRatePolicies, type EndpointGroup, type EndpointPolicy, type ProviderId, type ProviderPolicy } from './rate-limit-policies.js';

export const Priority = { CRITICAL: 0, HIGH: 1, NORMAL: 2, LOW: 3 } as const;
export type PriorityLevel = (typeof Priority)[keyof typeof Priority];

export type RateLimitRejection = 'QUEUE_FULL' | 'CIRCUIT_OPEN' | 'WAIT_EXCEEDED' | 'ABORTED';

export class RateLimitError extends Error {
  readonly kind = 'RATE_LIMITED' as const;
  constructor(
    readonly reason: RateLimitRejection,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'RateLimitError';
  }
}

export interface Outcome {
  ok: boolean;
  rateLimited?: boolean;
  retryAfterMs?: number;
  /** Counts toward the circuit breaker (network / 5xx / throttling — not client errors). */
  failure?: boolean;
  /** Safe to retry automatically (only honoured for `retry: 'safe'`). */
  retryable?: boolean;
}

export interface Permit {
  done(outcome?: Outcome): void;
}

export interface AcquireOptions {
  priority?: PriorityLevel;
  /** Give up (WAIT_EXCEEDED) if no slot within this time. Default 10 s. */
  maxWaitMs?: number;
  signal?: AbortSignal;
}

export interface RunOptions extends AcquireOptions {
  /** 'safe' = idempotent read, may be retried. 'never' = order mutation / unknown side effects. */
  retry?: 'safe' | 'never';
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  classify?: (e: unknown) => Outcome;
}

interface Job {
  priority: PriorityLevel;
  seq: number;
  deadline: number;
  enqueuedAt: number;
  resolve: (p: Permit) => void;
  reject: (e: Error) => void;
  cleanup?: () => void;
}

class SlidingWindow {
  private times: number[] = [];
  constructor(
    readonly limit: number,
    readonly spanMs: number,
  ) {}
  private prune(now: number) {
    let i = 0;
    while (i < this.times.length && this.times[i]! <= now - this.spanMs) i++;
    if (i) this.times.splice(0, i);
  }
  count(now: number) {
    this.prune(now);
    return this.times.length;
  }
  /** Earliest time a request may start when only `effLimit` requests are allowed in the window. */
  nextFree(now: number, effLimit: number): number {
    this.prune(now);
    if (this.times.length < effLimit) return now;
    const idx = this.times.length - effLimit;
    return this.times[idx]! + this.spanMs + 1;
  }
  record(now: number) {
    this.times.push(now);
  }
}

type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

interface LaneMetrics {
  requests: number;
  ok: number;
  failed: number;
  rateLimited: number;
  retries: number;
  rejectedQueueFull: number;
  rejectedCircuit: number;
  waitExceeded: number;
  maxQueueDepth: number;
  totalWaitMs: number;
}

class Lane {
  readonly windows: Array<{ name: string; w: SlidingWindow }> = [];
  queue: Job[] = [];
  inFlight = 0;
  pausedUntil = 0;
  timer: NodeJS.Timeout | null = null;
  circuit: { state: CircuitState; failures: number; openedAt: number; trialInFlight: boolean } = { state: 'CLOSED', failures: 0, openedAt: 0, trialInFlight: false };
  metrics: LaneMetrics = { requests: 0, ok: 0, failed: 0, rateLimited: 0, retries: 0, rejectedQueueFull: 0, rejectedCircuit: 0, waitExceeded: 0, maxQueueDepth: 0, totalWaitMs: 0 };
  constructor(
    readonly provider: ProviderId,
    readonly group: EndpointGroup,
    readonly key: string,
    readonly policy: EndpointPolicy,
  ) {
    if (policy.perSecond) this.windows.push({ name: 'second', w: new SlidingWindow(policy.perSecond, 1000) });
    if (policy.perMinute) this.windows.push({ name: 'minute', w: new SlidingWindow(policy.perMinute, 60_000) });
    if (policy.perHour) this.windows.push({ name: 'hour', w: new SlidingWindow(policy.perHour, 3_600_000) });
    if (policy.perDay) this.windows.push({ name: 'day', w: new SlidingWindow(policy.perDay, 86_400_000) });
  }
  get enforced() {
    return this.policy.enforced !== false && this.windows.length > 0;
  }
  effLimit(limit: number, priority: PriorityLevel) {
    if (priority !== Priority.LOW) return limit;
    const share = this.policy.lowPriorityShare ?? 1;
    return Math.max(1, Math.floor(limit * share));
  }
  readyAt(now: number, priority: PriorityLevel) {
    let t = Math.max(now, this.pausedUntil);
    for (const { w } of this.windows) t = Math.max(t, w.nextFree(now, this.effLimit(w.limit, priority)));
    return t;
  }
}

export interface LaneSnapshot {
  provider: ProviderId;
  group: EndpointGroup;
  key: string;
  limits: { perSecond?: number; perMinute?: number; perHour?: number; perDay?: number; concurrency?: number; maxQueue?: number };
  usage: Record<string, number>;
  queueDepth: number;
  inFlight: number;
  pausedForMs: number;
  circuit: CircuitState;
  metrics: LaneMetrics;
}

const maskKey = (k: string) => (k.length <= 4 ? '••••' : `${k.slice(0, 2)}••${k.slice(-2)}`);

export function backoffDelay(attempt: number, base = 500, cap = 15_000, rnd: () => number = Math.random): number {
  return Math.floor(rnd() * Math.min(cap, base * 2 ** attempt));
}

/** Default error classifier: understands BrokerError / MarketDataError / RateLimitError by duck typing. */
export function classifyError(e: unknown): Outcome {
  const err = e as { kind?: string; retryAfterMs?: number; reason?: string } | null;
  const k = err?.kind;
  if (e instanceof RateLimitError) return { ok: false, retryable: e.reason !== 'ABORTED', rateLimited: false, retryAfterMs: e.retryAfterMs };
  if (k === 'RATE_LIMITED') return { ok: false, rateLimited: true, retryAfterMs: err?.retryAfterMs, failure: true, retryable: true };
  if (k === 'NETWORK_BEFORE_SEND' || k === 'NETWORK' || k === 'TIMEOUT' || k === 'SERVER_ERROR' || k === 'UPSTREAM' || k === 'UNKNOWN') return { ok: false, failure: true, retryable: true };
  return { ok: false, failure: false, retryable: false };
}

export interface RateLimitManagerOptions {
  policies?: Record<ProviderId, ProviderPolicy>;
  circuitThreshold?: number;
  circuitCooldownMs?: number;
}

export class BrokerRateLimitManager {
  readonly policies: Record<ProviderId, ProviderPolicy>;
  private lanes = new Map<string, Lane>();
  private seq = 0;
  private readonly threshold: number;
  private readonly cooldownMs: number;

  constructor(opts: RateLimitManagerOptions = {}) {
    this.policies = opts.policies ?? structuredClone(DEFAULT_RATE_POLICIES);
    this.threshold = opts.circuitThreshold ?? 5;
    this.cooldownMs = opts.circuitCooldownMs ?? 15_000;
  }

  static fromEnv(overridesJson?: string | null, opts: Omit<RateLimitManagerOptions, 'policies'> = {}) {
    return new BrokerRateLimitManager({ ...opts, policies: resolveRatePolicies(overridesJson) });
  }

  policy(provider: ProviderId, group: EndpointGroup): EndpointPolicy | undefined {
    return this.policies[provider]?.groups[group];
  }

  /** Narrow a policy at runtime (e.g. env ANGEL_MAX_ORDERS_PER_SECOND below the documented 9/s). Never loosens. */
  tighten(provider: ProviderId, group: EndpointGroup, p: Partial<EndpointPolicy>) {
    const cur = (this.policies[provider].groups[group] ??= {});
    for (const [k, v] of Object.entries(p) as Array<[keyof EndpointPolicy, number]>) {
      const old = cur[k] as number | undefined;
      (cur as Record<string, unknown>)[k] = old == null ? v : Math.min(old, v);
    }
    for (const [id, lane] of this.lanes) if (lane.provider === provider && lane.group === group) this.lanes.delete(id);
  }

  private lane(provider: ProviderId, group: EndpointGroup, key: string): Lane {
    const id = `${provider}|${group}|${key}`;
    let l = this.lanes.get(id);
    if (!l) {
      l = new Lane(provider, group, key, this.policy(provider, group) ?? { enforced: false });
      this.lanes.set(id, l);
    }
    return l;
  }

  /** Wait for a slot. The caller MUST call `permit.done(outcome)` when the request finishes. */
  acquire(provider: ProviderId, group: EndpointGroup, key: string, opts: AcquireOptions = {}): Promise<Permit> {
    const lane = this.lane(provider, group, key);
    const priority = opts.priority ?? Priority.NORMAL;
    const now = Date.now();
    if (opts.signal?.aborted) return Promise.reject(new RateLimitError('ABORTED', 'Request aborted'));
    // Circuit breaker
    if (lane.policy.circuit && lane.circuit.state !== 'CLOSED') {
      if (lane.circuit.state === 'OPEN' && now - lane.circuit.openedAt >= this.cooldownMs) lane.circuit.state = 'HALF_OPEN';
      if (lane.circuit.state === 'OPEN' || lane.circuit.trialInFlight) {
        lane.metrics.rejectedCircuit++;
        const wait = Math.max(0, lane.circuit.openedAt + this.cooldownMs - now);
        return Promise.reject(new RateLimitError('CIRCUIT_OPEN', `${provider} ${group}: temporarily paused after repeated failures`, wait || 1000));
      }
      lane.circuit.trialInFlight = true; // HALF_OPEN: this request is the trial
    }
    lane.metrics.requests++;
    if (!lane.enforced && !lane.policy.concurrency) {
      lane.inFlight++;
      return Promise.resolve(this.permit(lane, now));
    }
    return new Promise<Permit>((resolve, reject) => {
      const job: Job = { priority, seq: ++this.seq, deadline: now + (opts.maxWaitMs ?? 10_000), enqueuedAt: now, resolve, reject };
      const max = lane.policy.maxQueue ?? 100;
      if (lane.queue.length >= max) {
        const worst = lane.queue[lane.queue.length - 1]!;
        if (worst.priority > priority) {
          lane.queue.pop();
          worst.cleanup?.();
          lane.metrics.rejectedQueueFull++;
          worst.reject(new RateLimitError('QUEUE_FULL', `${provider} ${group}: queue full (displaced by higher-priority work)`, 1000));
        } else {
          lane.metrics.rejectedQueueFull++;
          if (lane.circuit.trialInFlight) lane.circuit.trialInFlight = false;
          reject(new RateLimitError('QUEUE_FULL', `${provider} ${group}: queue full`, 1000));
          return;
        }
      }
      if (opts.signal) {
        const onAbort = () => {
          const i = lane.queue.indexOf(job);
          if (i >= 0) lane.queue.splice(i, 1);
          reject(new RateLimitError('ABORTED', 'Request aborted'));
          this.pump(lane);
        };
        opts.signal.addEventListener('abort', onAbort, { once: true });
        job.cleanup = () => opts.signal!.removeEventListener('abort', onAbort);
      }
      // Insert sorted by (priority, seq)
      let i = lane.queue.length;
      while (i > 0 && lane.queue[i - 1]!.priority > priority) i--;
      lane.queue.splice(i, 0, job);
      lane.metrics.maxQueueDepth = Math.max(lane.metrics.maxQueueDepth, lane.queue.length);
      this.pump(lane);
    });
  }

  private permit(lane: Lane, _startedAt: number): Permit {
    let finished = false;
    return {
      done: (o: Outcome = { ok: true }) => {
        if (finished) return;
        finished = true;
        lane.inFlight = Math.max(0, lane.inFlight - 1);
        const now = Date.now();
        if (o.ok) lane.metrics.ok++;
        else lane.metrics.failed++;
        if (o.rateLimited) {
          lane.metrics.rateLimited++;
          lane.pausedUntil = Math.max(lane.pausedUntil, now + (o.retryAfterMs ?? 1000));
        }
        if (lane.policy.circuit) {
          const c = lane.circuit;
          if (o.ok || !o.failure) {
            if (c.state === 'HALF_OPEN' || o.ok) {
              c.state = 'CLOSED';
              c.failures = 0;
            }
          } else {
            c.failures++;
            if (c.state === 'HALF_OPEN' || c.failures >= this.threshold) {
              c.state = 'OPEN';
              c.openedAt = now;
            }
          }
          c.trialInFlight = false;
        }
        this.pump(lane);
      },
    };
  }

  private pump(lane: Lane) {
    if (lane.timer) {
      clearTimeout(lane.timer);
      lane.timer = null;
    }
    const now = Date.now();
    // Expire waiters past their deadline.
    for (let i = lane.queue.length - 1; i >= 0; i--) {
      const j = lane.queue[i]!;
      if (j.deadline <= now) {
        lane.queue.splice(i, 1);
        j.cleanup?.();
        lane.metrics.waitExceeded++;
        if (lane.circuit.trialInFlight) lane.circuit.trialInFlight = false;
        j.reject(new RateLimitError('WAIT_EXCEEDED', `${lane.provider} ${lane.group}: local rate budget exhausted`, 1000));
      }
    }
    const conc = lane.policy.concurrency ?? Infinity;
    while (lane.queue.length) {
      if (lane.inFlight >= conc) return; // resumed by permit.done()
      const head = lane.queue[0]!;
      const at = lane.enforced ? lane.readyAt(now, head.priority) : now;
      if (at > now) {
        const nextDeadline = Math.min(...lane.queue.map((j) => j.deadline));
        lane.timer = setTimeout(() => this.pump(lane), Math.max(1, Math.min(at, nextDeadline) - now));
        lane.timer.unref?.();
        return;
      }
      lane.queue.shift();
      head.cleanup?.();
      for (const { w } of lane.windows) w.record(now);
      lane.inFlight++;
      lane.metrics.totalWaitMs += now - head.enqueuedAt;
      head.resolve(this.permit(lane, now));
    }
  }

  /** Acquire → call → report, with safe retries for idempotent requests. */
  async run<T>(provider: ProviderId, group: EndpointGroup, key: string, fn: (attempt: number) => Promise<T>, opts: RunOptions = {}): Promise<T> {
    const classify = opts.classify ?? classifyError;
    const maxRetries = opts.retry === 'safe' ? (opts.maxRetries ?? 3) : 0;
    for (let attempt = 0; ; attempt++) {
      const permit = await this.acquire(provider, group, key, opts);
      try {
        const r = await fn(attempt);
        permit.done({ ok: true });
        return r;
      } catch (e) {
        const o = classify(e);
        permit.done(o);
        if (opts.retry !== 'safe' || !o.retryable || attempt >= maxRetries || opts.signal?.aborted) throw e;
        this.lane(provider, group, key).metrics.retries++;
        const delay = Math.max(o.retryAfterMs ?? 0, backoffDelay(attempt, opts.baseBackoffMs ?? 500, opts.maxBackoffMs ?? 15_000));
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  snapshot(): LaneSnapshot[] {
    const now = Date.now();
    return [...this.lanes.values()].map((l) => ({
      provider: l.provider,
      group: l.group,
      key: maskKey(l.key),
      limits: { perSecond: l.policy.perSecond, perMinute: l.policy.perMinute, perHour: l.policy.perHour, perDay: l.policy.perDay, concurrency: l.policy.concurrency, maxQueue: l.policy.maxQueue },
      usage: Object.fromEntries(l.windows.map(({ name, w }) => [name, w.count(now)])),
      queueDepth: l.queue.length,
      inFlight: l.inFlight,
      pausedForMs: Math.max(0, l.pausedUntil - now),
      circuit: l.circuit.state,
      metrics: { ...l.metrics },
    }));
  }

  /** Totals per provider|group (what the health endpoint shows). */
  summary() {
    const out: Record<string, { requests: number; ok: number; failed: number; rateLimited: number; retries: number; rejected: number; queueDepth: number; circuit: CircuitState }> = {};
    for (const s of this.snapshot()) {
      const k = `${s.provider}:${s.group}`;
      const t = (out[k] ??= { requests: 0, ok: 0, failed: 0, rateLimited: 0, retries: 0, rejected: 0, queueDepth: 0, circuit: 'CLOSED' });
      t.requests += s.metrics.requests;
      t.ok += s.metrics.ok;
      t.failed += s.metrics.failed;
      t.rateLimited += s.metrics.rateLimited;
      t.retries += s.metrics.retries;
      t.rejected += s.metrics.rejectedQueueFull + s.metrics.rejectedCircuit + s.metrics.waitExceeded;
      t.queueDepth += s.queueDepth;
      if (s.circuit !== 'CLOSED') t.circuit = s.circuit;
    }
    return out;
  }
}

let shared: BrokerRateLimitManager | null = null;
/** Process-wide manager. The first caller's overrides win (configure it at process start). */
export function sharedRateLimits(overridesJson?: string | null): BrokerRateLimitManager {
  if (!shared) shared = BrokerRateLimitManager.fromEnv(overridesJson);
  return shared;
}
export function resetSharedRateLimits() {
  shared = null;
}
