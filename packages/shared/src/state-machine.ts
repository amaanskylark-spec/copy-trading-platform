import type { TaskStatus, OrderStatus } from './enums.js';

/**
 * Copy-task state machine.
 *
 *   RECEIVED → VALIDATED → QUEUED → SUBMITTING → ACKNOWLEDGED → PARTIALLY_FILLED → FILLED
 *
 * Side states: REJECTED, CANCELLED, EXPIRED, FAILED, UNKNOWN, BLOCKED.
 *
 * Rules that matter for safety:
 *  - SUBMITTING → QUEUED is allowed ONLY when the adapter proves the request never reached the
 *    broker (e.g. explicit rate-limit response or a pre-flight validation error). A timeout is
 *    NOT such proof — it must go to UNKNOWN.
 *  - UNKNOWN → QUEUED is allowed ONLY after reconciliation has confirmed (with a successful
 *    order-book read, after the grace window) that no order carrying our tag exists.
 *  - BLOCKED means "never sent" (risk/pause/kill switch at submission time). Terminal.
 */
export const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  RECEIVED: ['VALIDATED', 'BLOCKED', 'FAILED'],
  VALIDATED: ['QUEUED', 'BLOCKED', 'FAILED'],
  QUEUED: ['SUBMITTING', 'BLOCKED', 'CANCELLED', 'FAILED'],
  SUBMITTING: ['ACKNOWLEDGED', 'PARTIALLY_FILLED', 'FILLED', 'REJECTED', 'UNKNOWN', 'FAILED', 'QUEUED'],
  UNKNOWN: ['ACKNOWLEDGED', 'PARTIALLY_FILLED', 'FILLED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'QUEUED', 'FAILED'],
  ACKNOWLEDGED: ['PARTIALLY_FILLED', 'FILLED', 'REJECTED', 'CANCELLED', 'EXPIRED'],
  PARTIALLY_FILLED: ['PARTIALLY_FILLED', 'FILLED', 'CANCELLED', 'EXPIRED'],
  FILLED: [],
  REJECTED: [],
  CANCELLED: [],
  EXPIRED: [],
  FAILED: [],
  BLOCKED: [],
};

export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = ['FILLED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'FAILED', 'BLOCKED'];

/** States in which an order may be live at the broker (or might be — UNKNOWN). */
export const POSSIBLY_LIVE_TASK_STATUSES: readonly TaskStatus[] = ['SUBMITTING', 'UNKNOWN', 'ACKNOWLEDGED', 'PARTIALLY_FILLED'];

export class InvalidTransitionError extends Error {
  constructor(public readonly from: TaskStatus, public readonly to: TaskStatus) {
    super(`Illegal task transition ${from} → ${to}`);
    this.name = 'InvalidTransitionError';
  }
}

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_TASK_STATUSES.includes(status);
}

/** Map a broker-level order status onto the task state reached once the order is known to exist. */
export function taskStatusFromOrderStatus(s: OrderStatus): TaskStatus {
  switch (s) {
    case 'FILLED':
      return 'FILLED';
    case 'PARTIALLY_FILLED':
      return 'PARTIALLY_FILLED';
    case 'REJECTED':
      return 'REJECTED';
    case 'CANCELLED':
      return 'CANCELLED';
    case 'EXPIRED':
      return 'EXPIRED';
    case 'UNKNOWN':
      return 'UNKNOWN';
    default:
      return 'ACKNOWLEDGED'; // PENDING / OPEN / TRIGGER_PENDING
  }
}

/**
 * Compute the next task status for an observed broker order status, never moving backwards
 * (e.g. a late "open" message after "complete" is ignored). Returns null if no change.
 */
export function nextTaskStatusForObservation(current: TaskStatus, observed: OrderStatus): TaskStatus | null {
  const target = taskStatusFromOrderStatus(observed);
  if (target === current && target !== 'PARTIALLY_FILLED') return null;
  if (!canTransition(current, target)) return null;
  return target;
}
