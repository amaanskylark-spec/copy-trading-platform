export type BrokerErrorKind =
  /** Broker explicitly refused the request (validation, margin, symbol …). Order NOT placed. */
  | 'REJECTED'
  /** Session invalid/expired. Request refused, order NOT placed. */
  | 'AUTH'
  /** Broker throttled the request. Order NOT placed. */
  | 'RATE_LIMITED'
  /** Connection could not be established (DNS, ECONNREFUSED). Request never left. */
  | 'NETWORK_BEFORE_SEND'
  /** Request may have reached the broker but no definitive answer arrived. Outcome UNKNOWN. */
  | 'TIMEOUT'
  /** 5xx / malformed response. Outcome UNKNOWN. */
  | 'SERVER_ERROR'
  /** Static IP not registered / not whitelisted. Order NOT placed. */
  | 'IP_NOT_ALLOWED'
  | 'NOT_FOUND'
  | 'UNSUPPORTED'
  | 'UNKNOWN';

const NOT_ACCEPTED: ReadonlySet<BrokerErrorKind> = new Set(['REJECTED', 'AUTH', 'RATE_LIMITED', 'NETWORK_BEFORE_SEND', 'IP_NOT_ALLOWED', 'UNSUPPORTED', 'NOT_FOUND']);

export class BrokerError extends Error {
  readonly kind: BrokerErrorKind;
  readonly code?: string;
  readonly retryAfterMs?: number;

  constructor(kind: BrokerErrorKind, message: string, opts: { code?: string; retryAfterMs?: number; cause?: unknown } = {}) {
    super(message);
    this.name = 'BrokerError';
    this.kind = kind;
    this.code = opts.code;
    this.retryAfterMs = opts.retryAfterMs;
    if (opts.cause) (this as { cause?: unknown }).cause = opts.cause;
  }

  /**
   * True only when we can PROVE the broker did not accept an order-mutating request.
   * Everything else (timeouts, 5xx, unknown) must be treated as "might have been accepted".
   */
  get definitelyNotAccepted(): boolean {
    return NOT_ACCEPTED.has(this.kind);
  }

  /** Safe to retry automatically (after backoff) without reconciliation. */
  get retryable(): boolean {
    return this.kind === 'RATE_LIMITED' || this.kind === 'NETWORK_BEFORE_SEND';
  }
}

export function asBrokerError(e: unknown): BrokerError {
  if (e instanceof BrokerError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  return new BrokerError('UNKNOWN', msg, { cause: e });
}
