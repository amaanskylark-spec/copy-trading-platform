/**
 * Task execution: QUEUED → SUBMITTING → (ACKNOWLEDGED | REJECTED | UNKNOWN | FAILED | QUEUED).
 *
 * Crash-safety contract:
 *  1. A task is claimed with a time-bounded lease (FOR UPDATE SKIP LOCKED) — one owner at a time.
 *  2. Every safety check is re-done from fresh DB state immediately before submission.
 *  3. The SUBMITTING state is COMMITTED before the broker is called. If the process dies during
 *     the call, the expired lease turns the task into UNKNOWN (never back into QUEUED), and the
 *     reconciler searches the broker order book for our deterministic order tag.
 *  4. Ambiguous broker failures (timeouts, 5xx) → UNKNOWN. Only provable non-acceptance
 *     (rate-limit, connect failure before send) is retried automatically.
 */
import type { ModifyOrderRequest, PlaceOrderRequest } from '@ct/shared';
import { BrokerError, asBrokerError } from '@ct/broker-adapter';
import type { BrokerAccount, CopyTask, PrismaClient } from '@ct/database';
import type { EngineConfig } from './config.js';
import type { BrokerRegistry } from './brokers.js';
import { loadBrokerContext, markAccountSessionProblem } from './brokers.js';
import { audit, notify, raiseAlert } from './observability.js';
import { transitionTask, ConcurrentModificationError } from './tasks.js';
import type { Logger } from './logger.js';
import { resolveRecipients } from './recipient-resolution.js';

export interface ExecDeps {
  db: PrismaClient;
  cfg: EngineConfig;
  brokers: BrokerRegistry;
  log: Logger;
  workerId: string;
}

export async function claimTasks(deps: ExecDeps, limit = 10): Promise<string[]> {
  const rows = await deps.db.$queryRaw<Array<{ id: string }>>`
    UPDATE copy_tasks SET
      lease_owner = ${deps.workerId},
      lease_until = now() + make_interval(secs => ${deps.cfg.WORKER_LEASE_SECONDS}),
      attempt_count = attempt_count + 1,
      updated_at = now()
    WHERE id IN (
      SELECT id FROM copy_tasks
      WHERE status = 'QUEUED'
        AND next_attempt_at <= now()
        AND (lease_until IS NULL OR lease_until < now())
      ORDER BY created_at
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED)
    RETURNING id`;
  return rows.map((r) => r.id);
}

export async function runExecutorOnce(deps: ExecDeps, limit = 10): Promise<number> {
  const ids = await claimTasks(deps, limit);
  // Different child accounts run concurrently; each task is independent.
  await Promise.all(ids.map((id) => executeTask(deps, id).catch((e) => deps.log.error('task execution crashed', { taskId: id, err: (e as Error).message }))));
  return ids.length;
}

async function block(deps: ExecDeps, task: CopyTask, userId: string, code: string, message: string) {
  await deps.db.$transaction(async (tx) => {
    await transitionTask(tx, task, 'BLOCKED', { reason: code, leaseOwner: deps.workerId, data: { lastErrorCode: code, lastErrorMessage: message } });
    await audit(tx, { userId, actor: 'worker', action: 'copy_task.blocked', entityType: 'copy_task', entityId: task.id, metadata: { code, message } });
    await notify(tx, userId, 'copy_task', { id: task.id, status: 'BLOCKED' });
  });
}

async function releaseForLater(deps: ExecDeps, task: CopyTask, delayMs: number, code: string, message: string) {
  await deps.db.copyTask.updateMany({
    where: { id: task.id, leaseOwner: deps.workerId, status: 'QUEUED' },
    data: { leaseOwner: null, leaseUntil: null, nextAttemptAt: new Date(Date.now() + delayMs), lastErrorCode: code, lastErrorMessage: message },
  });
}

export async function executeTask(deps: ExecDeps, taskId: string): Promise<void> {
  const { db, cfg } = deps;
  const task = await db.copyTask.findUnique({
    where: { id: taskId },
    include: { event: { include: { configuration: true } }, childAccount: true },
  });
  if (!task || task.status !== 'QUEUED' || task.leaseOwner !== deps.workerId) return;
  const config = task.event.configuration;
  const userId = task.event.userId;
  const account = task.childAccount;
  const executionMode = config.executionMode;

  // ── Fresh pre-submission checks ──
  const control = await db.tradingControl.findUnique({ where: { userId } });
  if (control?.killSwitchActive) return block(deps, task, userId, 'KILL_SWITCH', 'Kill switch active at submission time');
  if (config.deletedAt || !config.enabled) return block(deps, task, userId, 'CONFIG_PAUSED', 'Configuration paused before submission');
  if (executionMode === 'LIVE' && !cfg.LIVE_TRADING_ALLOWED) return block(deps, task, userId, 'LIVE_DISABLED', 'LIVE_TRADING_ALLOWED=false on server');
  const fresh = await db.brokerAccount.findUniqueOrThrow({ where: { id: account.id } });
  if (fresh.deletedAt) return block(deps, task, userId, 'ACCOUNT_DELETED', 'Account removed');
  if (!fresh.copyEnabled) return block(deps, task, userId, 'ACCOUNT_COPY_DISABLED', 'Copying disabled for account');
  if (fresh.blocked) return block(deps, task, userId, 'ACCOUNT_BLOCKED', fresh.blockedReason ?? 'Account blocked');
  if (fresh.connectionStatus !== 'CONNECTED') return block(deps, task, userId, 'ACCOUNT_DISCONNECTED', `Account ${fresh.connectionStatus}`);

  const adapter = deps.brokers.forAccount(fresh, executionMode);
  if (executionMode === 'LIVE' && !adapter.supportsLive) return block(deps, task, userId, 'LIVE_NOT_SUPPORTED_FOR_BROKER', 'Broker adapter cannot place live orders');

  if (task.action === 'PLACE') {
    const ageSec = (Date.now() - task.createdAt.getTime()) / 1000;
    if (ageSec > cfg.MAX_COPY_DELAY_SECONDS) return block(deps, task, userId, 'STALE', `Copy is ${Math.round(ageSec)}s old (max ${cfg.MAX_COPY_DELAY_SECONDS}s)`);
    const risk = await preSubmitRiskCheck(deps, task, fresh, userId, config.id);
    if (risk) return block(deps, task, userId, risk.code, risk.message);
  }

  // Follow-up actions need the child order to exist at the broker.
  let targetBrokerOrderId: string | null = null;
  if (task.action !== 'PLACE') {
    const req = task.request as { targetTaskId?: string };
    const target = req.targetTaskId ? await db.copyTask.findUnique({ where: { id: req.targetTaskId }, include: { mapping: { include: { childOrder: true } } } }) : null;
    if (!target) return block(deps, task, userId, 'NO_CHILD_ORDER', 'Original child task missing');
    if (['BLOCKED', 'FAILED', 'REJECTED'].includes(target.status)) return block(deps, task, userId, 'NO_CHILD_ORDER', `Original child order ${target.status}`);
    if (['FILLED', 'CANCELLED', 'EXPIRED'].includes(target.status)) return block(deps, task, userId, 'CHILD_ORDER_NOT_OPEN', `Child order already ${target.status}`);
    if (!target.brokerOrderId) {
      if (task.attemptCount >= cfg.MAX_TASK_ATTEMPTS + 5) return block(deps, task, userId, 'TARGET_NOT_READY', 'Child order never became available');
      return releaseForLater(deps, task, 2000, 'TARGET_NOT_READY', `Waiting for child order (target ${target.status})`);
    }
    targetBrokerOrderId = target.brokerOrderId;
  }

  // ── Commit SUBMITTING before calling the broker ──
  try {
    await db.$transaction(async (tx) => {
      await transitionTask(tx, task, 'SUBMITTING', { leaseOwner: deps.workerId, data: { submittedAt: new Date() } });
    });
  } catch (e) {
    if (e instanceof ConcurrentModificationError) return;
    throw e;
  }

  const started = Date.now();
  try {
    const ctx = await loadBrokerContext(db, fresh, cfg, executionMode);
    if (task.action === 'PLACE') {
      const req = task.request as unknown as PlaceOrderRequest;
      const res = await adapter.placeOrder(ctx, { ...req, orderTag: task.orderTag });
      await onPlaced(deps, task, fresh, userId, config.id, req, res.brokerOrderId, Date.now() - started, executionMode === 'PAPER');
    } else if (task.action === 'MODIFY') {
      const r = task.request as unknown as ModifyOrderRequest;
      await adapter.modifyOrder(ctx, { ...r, brokerOrderId: targetBrokerOrderId! });
      await onFollowUpAck(deps, task, userId, Date.now() - started, targetBrokerOrderId!);
    } else {
      await adapter.cancelOrder(ctx, { brokerOrderId: targetBrokerOrderId!, variety: (task.request as { variety?: string }).variety ?? 'NORMAL' });
      await onFollowUpAck(deps, task, userId, Date.now() - started, targetBrokerOrderId!);
    }
  } catch (e) {
    await onBrokerError(deps, task, fresh, userId, asBrokerError(e), Date.now() - started);
  }
}

async function preSubmitRiskCheck(deps: ExecDeps, task: CopyTask, account: BrokerAccount, userId: string, configurationId: string): Promise<{ code: string; message: string } | null> {
  const req = task.request as unknown as PlaceOrderRequest;
  if (account.maxOrderQuantity && task.requestedQuantity > account.maxOrderQuantity) {
    return { code: 'QTY_ABOVE_MAX', message: `qty ${task.requestedQuantity} > account max ${account.maxOrderQuantity}` };
  }
  // Re-evaluate current risk limits for this one account (exposure, value, daily loss, allowlists)
  // using the same resolution service, without changing the accepted recipient set.
  const preview = await resolveRecipients(deps.db, userId, configurationId, {
    order: { symbol: req.symbol, exchange: req.exchange, side: req.side, quantity: task.requestedQuantity, lotSize: 1, price: req.price ?? null, productType: req.productType },
    exactChildQuantity: true,
  }).catch(() => null);
  const entry = preview?.recipients.find((r) => r.accountId === account.id);
  if (!entry) return null; // membership changes after acceptance do not alter an accepted event
  const riskReasons = entry.exclusionReasons.filter((r) => ['ORDER_VALUE_ABOVE_MAX', 'EXPOSURE_LIMIT', 'DAILY_LOSS_LIMIT', 'EXCHANGE_NOT_ALLOWED'].includes(r));
  if (riskReasons.length) return { code: riskReasons[0], message: entry.exclusionDetail ?? riskReasons.join(',') };
  return null;
}

async function onPlaced(deps: ExecDeps, task: CopyTask, account: BrokerAccount, userId: string, configurationId: string, req: PlaceOrderRequest, brokerOrderId: string, latencyMs: number, isPaper: boolean) {
  await deps.db.$transaction(async (tx) => {
    await transitionTask(tx, task, 'ACKNOWLEDGED', {
      leaseOwner: deps.workerId,
      data: { brokerOrderId, acknowledgedAt: new Date(), acknowledgedQuantity: task.requestedQuantity, latencyMs, leaseOwner: null, leaseUntil: null, lastErrorCode: null, lastErrorMessage: null },
    });
    const order = await tx.order.upsert({
      where: { accountId_brokerOrderId: { accountId: account.id, brokerOrderId } },
      create: {
        accountId: account.id,
        brokerOrderId,
        isMaster: false,
        isPaper,
        symbol: req.symbol,
        symbolToken: req.symbolToken ?? null,
        exchange: req.exchange,
        side: req.side,
        orderType: req.orderType,
        productType: req.productType ?? null,
        variety: req.variety ?? null,
        price: req.price ?? null,
        triggerPrice: req.triggerPrice ?? null,
        requestedQuantity: req.quantity,
        status: 'OPEN',
        orderTag: task.orderTag,
      },
      update: {},
    });
    await tx.orderStatusHistory.create({ data: { orderId: order.id, status: 'OPEN', filledQuantity: 0, source: 'place_ack' } });
    const event = await tx.copyEvent.findUniqueOrThrow({ where: { id: task.eventId }, select: { sourceOrderKey: true, masterAccountId: true } });
    await tx.orderMapping.upsert({
      where: { copyTaskId: task.id },
      create: { configurationId, masterAccountId: event.masterAccountId, masterOrderReference: event.sourceOrderKey, childOrderId: order.id, copyTaskId: task.id },
      update: {},
    });
    await notify(tx, userId, 'copy_task', { id: task.id, status: 'ACKNOWLEDGED' });
  });
}

async function onFollowUpAck(deps: ExecDeps, task: CopyTask, userId: string, latencyMs: number, brokerOrderId: string) {
  await deps.db.$transaction(async (tx) => {
    await transitionTask(tx, task, 'ACKNOWLEDGED', {
      leaseOwner: deps.workerId,
      data: { brokerOrderId, acknowledgedAt: new Date(), completedAt: new Date(), latencyMs, leaseOwner: null, leaseUntil: null, acknowledgedQuantity: task.requestedQuantity },
    });
    await notify(tx, userId, 'copy_task', { id: task.id, status: 'ACKNOWLEDGED' });
  });
}

async function onBrokerError(deps: ExecDeps, task: CopyTask, account: BrokerAccount, userId: string, err: BrokerError, latencyMs: number) {
  const { db, cfg, log } = deps;
  const meta = { kind: err.kind, code: err.code, message: err.message.slice(0, 300) };
  log.warn('broker error', { taskId: task.id, ...meta });
  await db.$transaction(async (tx) => {
    const data = { lastErrorCode: err.code ?? err.kind, lastErrorMessage: err.message.slice(0, 500), latencyMs };
    if (err.definitelyNotAccepted) {
      if (err.retryable && task.attemptCount < cfg.MAX_TASK_ATTEMPTS) {
        const backoff = err.retryAfterMs ?? Math.min(30_000, 1000 * 2 ** task.attemptCount);
        await transitionTask(tx, task, 'QUEUED', {
          leaseOwner: deps.workerId,
          reason: `RETRY_${err.kind}`,
          metadata: meta,
          data: { ...data, leaseOwner: null, leaseUntil: null, nextAttemptAt: new Date(Date.now() + backoff), submittedAt: null },
        });
      } else if (err.kind === 'REJECTED') {
        await transitionTask(tx, task, 'REJECTED', { leaseOwner: deps.workerId, reason: 'BROKER_REJECTED', metadata: meta, data: { ...data, rejectedQuantity: task.requestedQuantity } });
        await raiseAlert(tx, { userId, severity: 'WARNING', code: 'CHILD_ORDER_REJECTED', message: `${account.displayName}: ${err.message}`, entityType: 'copy_task', entityId: task.id });
      } else {
        await transitionTask(tx, task, 'FAILED', { leaseOwner: deps.workerId, reason: `NOT_ACCEPTED_${err.kind}`, metadata: meta, data });
        if (err.kind === 'AUTH' || err.kind === 'IP_NOT_ALLOWED') await markAccountSessionProblem(tx, account, err.kind, err.message);
      }
    } else {
      // Outcome unknown: NEVER retry blindly. The reconciler will look for our order tag.
      await transitionTask(tx, task, 'UNKNOWN', { leaseOwner: deps.workerId, reason: `AMBIGUOUS_${err.kind}`, metadata: meta, data: { ...data, leaseOwner: null, leaseUntil: null } });
      await raiseAlert(tx, { userId, severity: 'WARNING', code: 'ORDER_STATUS_UNKNOWN', message: `${account.displayName}: submission outcome unknown (${err.kind}); reconciling with broker`, entityType: 'copy_task', entityId: task.id });
    }
    await audit(tx, { userId, actor: 'worker', action: 'copy_task.broker_error', entityType: 'copy_task', entityId: task.id, metadata: meta });
    await notify(tx, userId, 'copy_task', { id: task.id, status: task.status });
  });
}
