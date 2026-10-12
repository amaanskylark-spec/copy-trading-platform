/**
 * Reconciliation: makes local state agree with the broker's order books.
 *
 *  - Expired leases on SUBMITTING tasks → UNKNOWN (the process died mid-call).
 *  - UNKNOWN PLACE tasks: search the child's order book for our deterministic order tag.
 *      found      → adopt the order (mapping + status)            — no resubmission
 *      not found  → only after the grace window AND a successful order-book read is the task
 *                   re-queued (bounded attempts); otherwise it stays UNKNOWN and alerts.
 *  - ACKNOWLEDGED / PARTIALLY_FILLED tasks: track fills, rejections, cancellations.
 *  - UNKNOWN MODIFY/CANCEL tasks: confirm the effect on the target order.
 */
import { nextTaskStatusForObservation, type NormalizedOrder, type TaskStatus } from '@ct/shared';
import { asBrokerError } from '@ct/broker-adapter';
import type { BrokerAccount, CopyTask, ExecutionMode, Prisma } from '@ct/database';
import type { ExecDeps } from './executor.js';
import { loadBrokerContext, markAccountSessionProblem } from './brokers.js';
import { audit, notify, raiseAlert } from './observability.js';
import { transitionTask, ConcurrentModificationError } from './tasks.js';
import { startOfIstDay } from './recipient-resolution.js';

export async function recoverExpiredLeases(deps: ExecDeps): Promise<number> {
  const stuck = await deps.db.copyTask.findMany({
    where: { status: 'SUBMITTING', leaseUntil: { lt: new Date() } },
    include: { event: { select: { userId: true } } },
    take: 200,
  });
  let n = 0;
  for (const t of stuck) {
    try {
      await deps.db.$transaction(async (tx) => {
        await transitionTask(tx, t, 'UNKNOWN', {
          reason: 'LEASE_EXPIRED_DURING_SUBMIT',
          data: { leaseOwner: null, leaseUntil: null, lastErrorCode: 'LEASE_EXPIRED', lastErrorMessage: 'Worker stopped during submission; reconciling' },
        });
        await audit(tx, { userId: t.event.userId, actor: 'worker', action: 'copy_task.lease_expired', entityType: 'copy_task', entityId: t.id });
      });
      n++;
    } catch (e) {
      if (!(e instanceof ConcurrentModificationError)) throw e;
    }
  }
  return n;
}

type TaskWithCtx = CopyTask & { childAccount: BrokerAccount; event: { userId: string; configuration: { id: string; executionMode: ExecutionMode } } };

const lastBookFetch = new Map<string, number>();

async function fetchBook(deps: ExecDeps, account: BrokerAccount, mode: ExecutionMode): Promise<NormalizedOrder[] | null> {
  const adapter = deps.brokers.forAccount(account, mode);
  try {
    const ctx = await loadBrokerContext(deps.db, account, deps.cfg, mode);
    const book = await adapter.getOrderBook(ctx);
    await deps.db.brokerAccount.update({ where: { id: account.id }, data: { lastSuccessfulSyncAt: new Date() } });
    return book;
  } catch (e) {
    const be = asBrokerError(e);
    deps.log.warn('order book fetch failed', { accountId: account.id, kind: be.kind, message: be.message });
    if (be.kind === 'AUTH' || be.kind === 'IP_NOT_ALLOWED') await markAccountSessionProblem(deps.db, account, be.kind, be.message);
    return null;
  }
}

function groupByAccount(tasks: TaskWithCtx[]) {
  const m = new Map<string, TaskWithCtx[]>();
  for (const t of tasks) {
    const k = `${t.childAccountId}|${t.event.configuration.executionMode}`;
    m.set(k, [...(m.get(k) ?? []), t]);
  }
  return m;
}

const include = { childAccount: true, event: { select: { userId: true, configuration: { select: { id: true, executionMode: true } } } } } as const;

/** Apply an observed child order to a PLACE task + our order record. */
async function applyObservation(deps: ExecDeps, task: TaskWithCtx, o: NormalizedOrder, source: string) {
  await deps.db.$transaction(async (tx) => {
    const fresh = await tx.copyTask.findUniqueOrThrow({ where: { id: task.id } });
    const isPaper = task.event.configuration.executionMode === 'PAPER' || task.childAccount.broker === 'PAPER';
    const orderData = {
      status: o.status,
      filledQuantity: o.filledQuantity,
      averageFillPrice: o.averagePrice ?? null,
      requestedQuantity: o.quantity,
      price: o.price ?? null,
      triggerPrice: o.triggerPrice ?? null,
      orderType: o.orderType,
      rejectionReason: o.rejectionReason ?? null,
      brokerUpdatedAt: o.updatedAt ? new Date(o.updatedAt) : null,
    };
    const existing = await tx.order.findUnique({ where: { accountId_brokerOrderId: { accountId: task.childAccountId, brokerOrderId: o.brokerOrderId } } });
    const order = await tx.order.upsert({
      where: { accountId_brokerOrderId: { accountId: task.childAccountId, brokerOrderId: o.brokerOrderId } },
      create: {
        accountId: task.childAccountId,
        brokerOrderId: o.brokerOrderId,
        isMaster: false,
        isPaper,
        symbol: o.symbol,
        symbolToken: o.symbolToken ?? null,
        exchange: o.exchange,
        side: o.side,
        productType: o.productType ?? null,
        variety: o.variety ?? null,
        orderTag: o.orderTag ?? task.orderTag,
        ...orderData,
      },
      update: orderData,
    });
    if (!existing || existing.status !== o.status || existing.filledQuantity !== o.filledQuantity) {
      await tx.orderStatusHistory.create({ data: { orderId: order.id, status: o.status, filledQuantity: o.filledQuantity, source, note: o.rawStatus ?? null } });
    }
    if (!(await tx.orderMapping.findUnique({ where: { copyTaskId: task.id } }))) {
      const ev = await tx.copyEvent.findUniqueOrThrow({ where: { id: task.eventId }, select: { sourceOrderKey: true, masterAccountId: true, configurationId: true } });
      await tx.orderMapping.create({
        data: { configurationId: ev.configurationId, masterAccountId: ev.masterAccountId, masterOrderReference: ev.sourceOrderKey, childOrderId: order.id, copyTaskId: task.id },
      });
    }
    const next = nextTaskStatusForObservation(fresh.status as TaskStatus, o.status);
    const data: Prisma.CopyTaskUncheckedUpdateManyInput = {
      brokerOrderId: o.brokerOrderId,
      filledQuantity: o.filledQuantity,
      rejectedQuantity: o.status === 'REJECTED' ? Math.max(0, o.quantity - o.filledQuantity) : fresh.rejectedQuantity,
      acknowledgedAt: fresh.acknowledgedAt ?? new Date(),
      acknowledgedQuantity: fresh.acknowledgedQuantity || o.quantity,
      lastErrorMessage: o.status === 'REJECTED' ? (o.rejectionReason ?? 'Rejected by broker') : fresh.lastErrorMessage,
    };
    if (next) {
      await transitionTask(tx, fresh, next, { reason: `OBSERVED_${o.status}`, metadata: { source }, data });
      if (next === 'REJECTED') {
        await raiseAlert(tx, { userId: task.event.userId, severity: 'WARNING', code: 'CHILD_ORDER_REJECTED', message: `${task.childAccount.displayName}: ${o.rejectionReason ?? 'rejected'}`, entityType: 'copy_task', entityId: task.id });
      }
    } else if (fresh.filledQuantity !== o.filledQuantity) {
      await tx.copyTask.update({ where: { id: task.id }, data: { filledQuantity: o.filledQuantity } });
    }
    await notify(tx, task.event.userId, 'copy_task', { id: task.id, status: next ?? fresh.status });
  });
}

export async function reconcileUnknownTasks(deps: ExecDeps): Promise<number> {
  const tasks = (await deps.db.copyTask.findMany({ where: { status: 'UNKNOWN' }, include, take: 200 })) as TaskWithCtx[];
  if (!tasks.length) return 0;
  const graceMs = deps.cfg.UNKNOWN_RECONCILE_GRACE_SECONDS * 1000;
  let resolved = 0;
  for (const [, group] of groupByAccount(tasks)) {
    const account = group[0].childAccount;
    const book = await fetchBook(deps, account, group[0].event.configuration.executionMode);
    for (const t of group) {
      const sinceSubmit = Date.now() - (t.submittedAt ?? t.updatedAt).getTime();
      if (!book) {
        if (sinceSubmit > 15 * 60_000) {
          await raiseAlert(deps.db, { userId: t.event.userId, severity: 'CRITICAL', code: 'UNKNOWN_UNRESOLVED', message: `${account.displayName}: order outcome still unknown after 15 min — check the broker terminal`, entityType: 'copy_task', entityId: t.id, dedupeMinutes: 30 });
        }
        continue;
      }
      try {
        if (t.action === 'PLACE') {
          const found = book.find((o) => (t.brokerOrderId && o.brokerOrderId === t.brokerOrderId) || (o.orderTag && o.orderTag === t.orderTag));
          if (found) {
            await applyObservation(deps, t, found, 'reconcile_unknown');
            await audit(deps.db, { userId: t.event.userId, actor: 'worker', action: 'copy_task.reconciled_found', entityType: 'copy_task', entityId: t.id, metadata: { brokerOrderId: found.brokerOrderId, status: found.status } });
            resolved++;
          } else if (sinceSubmit > graceMs) {
            await deps.db.$transaction(async (tx) => {
              if (t.attemptCount < deps.cfg.MAX_TASK_ATTEMPTS) {
                await transitionTask(tx, t, 'QUEUED', { reason: 'RECONCILED_ABSENT', data: { nextAttemptAt: new Date(), submittedAt: null, lastErrorCode: 'RECONCILED_ABSENT', lastErrorMessage: 'Order confirmed absent at broker after grace window; eligible for one more attempt' } });
              } else {
                await transitionTask(tx, t, 'FAILED', { reason: 'NOT_FOUND_AFTER_RECONCILE', data: { lastErrorCode: 'NOT_FOUND_AFTER_RECONCILE' } });
                await raiseAlert(tx, { userId: t.event.userId, severity: 'WARNING', code: 'COPY_FAILED', message: `${account.displayName}: order not found at broker after reconciliation`, entityType: 'copy_task', entityId: t.id });
              }
              await audit(tx, { userId: t.event.userId, actor: 'worker', action: 'copy_task.reconciled_absent', entityType: 'copy_task', entityId: t.id });
            });
            resolved++;
          }
        } else {
          // MODIFY / CANCEL: inspect the target order.
          const target = book.find((o) => o.brokerOrderId === t.brokerOrderId || o.brokerOrderId === (t.request as { brokerOrderId?: string }).brokerOrderId);
          const targetTask = (t.request as { targetTaskId?: string }).targetTaskId;
          const targetPlace = targetTask ? await deps.db.copyTask.findUnique({ where: { id: targetTask } }) : null;
          const tgt = target ?? (targetPlace?.brokerOrderId ? book.find((o) => o.brokerOrderId === targetPlace.brokerOrderId) : undefined);
          const req = t.request as { quantity?: number; price?: number | null };
          const effective =
            tgt && (t.action === 'CANCEL' ? tgt.status === 'CANCELLED' : tgt.quantity === req.quantity && (req.price == null || tgt.price === req.price));
          if (effective) {
            await deps.db.$transaction((tx) => transitionTask(tx, t, 'ACKNOWLEDGED', { reason: 'RECONCILED_EFFECTIVE', data: { completedAt: new Date(), brokerOrderId: tgt!.brokerOrderId } }));
            resolved++;
          } else if (sinceSubmit > graceMs) {
            await deps.db.$transaction(async (tx) => {
              await transitionTask(tx, t, 'FAILED', { reason: `${t.action}_NOT_CONFIRMED`, data: { lastErrorCode: `${t.action}_NOT_CONFIRMED` } });
              await raiseAlert(tx, { userId: t.event.userId, severity: 'CRITICAL', code: `${t.action}_NOT_CONFIRMED`, message: `${account.displayName}: ${t.action.toLowerCase()} could not be confirmed — check the child order manually`, entityType: 'copy_task', entityId: t.id });
            });
            resolved++;
          }
        }
      } catch (e) {
        if (!(e instanceof ConcurrentModificationError)) throw e;
      }
    }
  }
  return resolved;
}

/** Track open child orders (fills / partial fills / rejections / cancels). */
export async function syncOpenChildOrders(deps: ExecDeps, minIntervalMs = 1500): Promise<number> {
  const tasks = (await deps.db.copyTask.findMany({
    where: { action: 'PLACE', status: { in: ['ACKNOWLEDGED', 'PARTIALLY_FILLED'] } },
    include,
    take: 500,
  })) as TaskWithCtx[];
  let updated = 0;
  const dayStart = startOfIstDay();
  for (const [key, group] of groupByAccount(tasks)) {
    const last = lastBookFetch.get(key) ?? 0;
    if (Date.now() - last < minIntervalMs) continue;
    lastBookFetch.set(key, Date.now());
    const book = await fetchBook(deps, group[0].childAccount, group[0].event.configuration.executionMode);
    if (!book) continue;
    for (const t of group) {
      const o = book.find((x) => x.brokerOrderId === t.brokerOrderId) ?? book.find((x) => x.orderTag === t.orderTag);
      try {
        if (o) {
          await applyObservation(deps, t, o, 'order_sync');
          updated++;
        } else if (t.createdAt < dayStart) {
          // DAY orders from a previous session that are no longer in the book have expired.
          await deps.db.$transaction((tx) => transitionTask(tx, t, 'EXPIRED', { reason: 'PREVIOUS_SESSION' }));
          updated++;
        }
      } catch (e) {
        if (!(e instanceof ConcurrentModificationError)) throw e;
      }
    }
  }
  return updated;
}

/** Alerts for tasks that are not progressing. */
export async function raiseStaleTaskAlerts(deps: ExecDeps): Promise<void> {
  const queuedCutoff = new Date(Date.now() - 30_000);
  const stale = await deps.db.copyTask.findMany({
    where: { status: 'QUEUED', nextAttemptAt: { lt: queuedCutoff } },
    select: { id: true, event: { select: { userId: true } } },
    take: 50,
  });
  const byUser = new Map<string, number>();
  for (const s of stale) byUser.set(s.event.userId, (byUser.get(s.event.userId) ?? 0) + 1);
  for (const [userId, count] of byUser) {
    await raiseAlert(deps.db, { userId, severity: 'WARNING', code: 'STALE_TASKS', message: `${count} copy task(s) waiting > 30s — is the worker healthy?`, dedupeMinutes: 5 });
  }
}
