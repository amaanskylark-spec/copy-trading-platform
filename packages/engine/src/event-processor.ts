/**
 * Durable event processing: copy_events (RECEIVED) → copy_tasks.
 *
 * Each event is processed in ONE database transaction holding:
 *  - a row lock on the event (FOR UPDATE SKIP LOCKED → no two workers process the same event), and
 *  - a FOR SHARE lock on its configuration (→ serialized with set-mode/activate/pause which take
 *    FOR UPDATE). An event therefore sees the configuration entirely before or entirely after a
 *    mode switch, and the decision + config version are recorded on the event.
 * A crash mid-processing rolls the transaction back and the event is simply processed again.
 */
import type { NormalizedOrder, PlaceOrderRequest, RecipientEntry, RecipientPreview } from '@ct/shared';
import type { CopyConfiguration, CopyEvent, CopyTask, Prisma, PrismaClient, Tx } from '@ct/database';
import type { EngineConfig } from './config.js';
import { orderTagFor } from './crypto.js';
import { audit, notify } from './observability.js';
import { resolveRecipients } from './recipient-resolution.js';
import { transitionTask } from './tasks.js';

export interface ProcessDeps {
  db: PrismaClient;
  cfg: EngineConfig;
}

/** Round to the instrument tick (0.05 default — VERIFY per instrument via the scrip master). */
export function roundToTick(price: number, tick = 0.05): number {
  return Math.round(Math.round(price / tick) * tick * 100) / 100;
}

/**
 * Build the child order request from the master order, applying the market-order policy.
 * Market / IOC orders are prohibited for algorithmic orders at Angel One (Apr-2026 framework),
 * so MARKET → LIMIT (reference ± buffer) and IOC → DAY.
 */
export function buildChildRequest(
  master: NormalizedOrder,
  cfg: Pick<CopyConfiguration, 'marketOrderPolicy' | 'limitPriceBufferPct'>,
  quantity: number,
  orderTag: string,
): { ok: true; request: PlaceOrderRequest } | { ok: false; reason: string } {
  let orderType = master.orderType;
  let price = master.price ?? null;
  const triggerPrice = master.triggerPrice ?? null;
  const buf = Number(cfg.limitPriceBufferPct) / 100;
  const dir = master.side === 'BUY' ? 1 : -1;

  if (orderType === 'MARKET' || orderType === 'STOPLOSS_MARKET') {
    if (cfg.marketOrderPolicy === 'BLOCK') return { ok: false, reason: 'MARKET_ORDER_BLOCKED' };
    if (orderType === 'MARKET') {
      const ref = master.averagePrice ?? master.price;
      if (!ref || ref <= 0) return { ok: false, reason: 'NO_REFERENCE_PRICE' };
      orderType = 'LIMIT';
      price = roundToTick(ref * (1 + dir * buf));
    } else {
      if (!triggerPrice) return { ok: false, reason: 'NO_REFERENCE_PRICE' };
      orderType = 'STOPLOSS_LIMIT';
      price = roundToTick(triggerPrice * (1 + dir * buf));
    }
  }
  return {
    ok: true,
    request: {
      symbol: master.symbol,
      symbolToken: master.symbolToken ?? null,
      exchange: master.exchange,
      side: master.side,
      orderType,
      productType: master.productType ?? null,
      variety: orderType.startsWith('STOPLOSS') ? 'STOPLOSS' : master.variety === 'AMO' ? 'AMO' : 'NORMAL',
      duration: 'DAY',
      price,
      triggerPrice,
      quantity,
      orderTag,
      // Lets the child adapter translate the instrument when it is at a different broker.
      sourceBroker: master.sourceBroker ?? null,
      brokerSymbol: master.brokerSymbol ?? null,
    },
  };
}

/** Claim and process up to `limit` events. Returns the number processed. */
export async function processPendingEvents(deps: ProcessDeps, limit = 20): Promise<number> {
  let processed = 0;
  for (let i = 0; i < limit; i++) {
    const did = await deps.db.$transaction(
      async (tx) => {
        // Oldest RECEIVED event whose earlier events for the same master order are done.
        const rows = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT e.id FROM copy_events e
          WHERE e.status = 'RECEIVED'
            AND NOT EXISTS (
              SELECT 1 FROM copy_events p
              WHERE p.configuration_id = e.configuration_id
                AND p.source_order_key = e.source_order_key
                AND p.status = 'RECEIVED'
                AND p.received_at < e.received_at)
          ORDER BY e.received_at
          LIMIT 1
          FOR UPDATE SKIP LOCKED`;
        if (!rows.length) return false;
        const event = await tx.copyEvent.findUniqueOrThrow({ where: { id: rows[0].id } });
        await processEvent(tx, deps.cfg, event);
        return true;
      },
      { timeout: 20_000 },
    );
    if (!did) break;
    processed++;
  }
  return processed;
}

async function finish(tx: Tx, event: CopyEvent, status: 'PROCESSED' | 'IGNORED' | 'FAILED', decision: string, extra: Prisma.CopyEventUpdateInput = {}) {
  await tx.copyEvent.update({ where: { id: event.id }, data: { status, decision, processedAt: new Date(), attemptCount: { increment: 1 }, ...extra } });
  await audit(tx, {
    userId: event.userId,
    actor: 'worker',
    action: `copy_event.${status.toLowerCase()}`,
    entityType: 'copy_event',
    entityId: event.id,
    metadata: { decision, eventType: event.eventType, sourceEventKey: event.sourceEventKey, ...(extra.configVersion ? { configVersion: extra.configVersion } : {}) },
  });
  await notify(tx, event.userId, 'copy_event', { id: event.id, status, decision });
}

export async function processEvent(tx: Tx, cfg: EngineConfig, event: CopyEvent): Promise<void> {
  // Lock order: config FOR SHARE (blocks while a mode switch holds FOR UPDATE).
  await tx.$queryRaw`SELECT id FROM copy_configurations WHERE id = ${event.configurationId}::uuid FOR SHARE`;
  const config = await tx.copyConfiguration.findUniqueOrThrow({ where: { id: event.configurationId } });
  const control = await tx.tradingControl.findUnique({ where: { userId: event.userId } });
  const acceptedUnder: Prisma.CopyEventUpdateInput = {
    configVersion: config.version,
    tradingModeAtAccept: config.tradingMode,
    executionModeAtAccept: config.executionMode,
  };
  const payload = event.payload as unknown as { order: NormalizedOrder };
  const master = payload.order;

  if (config.deletedAt) return finish(tx, event, 'IGNORED', 'CONFIG_DELETED', acceptedUnder);
  if (control?.killSwitchActive) return finish(tx, event, 'IGNORED', 'KILL_SWITCH_ACTIVE', acceptedUnder);
  if (!config.enabled) return finish(tx, event, 'IGNORED', 'CONFIG_PAUSED', acceptedUnder);
  if (config.executionMode === 'LIVE' && !cfg.LIVE_TRADING_ALLOWED) return finish(tx, event, 'IGNORED', 'LIVE_TRADING_DISABLED_BY_SERVER', acceptedUnder);

  const ageSec = (Date.now() - event.receivedAt.getTime()) / 1000;
  if (event.eventType !== 'CANCEL' && ageSec > cfg.MAX_COPY_DELAY_SECONDS) {
    return finish(tx, event, 'IGNORED', `STALE_EVENT (${Math.round(ageSec)}s old)`, acceptedUnder);
  }

  if (event.eventType === 'NEW') return processNew(tx, config, event, master, acceptedUnder);
  if (event.eventType === 'MODIFY') {
    if (!config.copyModifications) return finish(tx, event, 'IGNORED', 'MODIFICATIONS_NOT_COPIED', acceptedUnder);
    return processFollowUp(tx, config, event, master, 'MODIFY', acceptedUnder);
  }
  if (!config.copyCancellations) return finish(tx, event, 'IGNORED', 'CANCELLATIONS_NOT_COPIED', acceptedUnder);
  return processFollowUp(tx, config, event, master, 'CANCEL', acceptedUnder);
}

async function createTask(
  tx: Tx,
  data: {
    eventId: string;
    accountId: string;
    action: 'PLACE' | 'MODIFY' | 'CANCEL';
    status: 'QUEUED' | 'BLOCKED';
    quantity: number;
    resolution: unknown;
    request: unknown;
    targetOrderId?: string | null;
    reason?: string;
  },
): Promise<CopyTask> {
  const task = await tx.copyTask.create({
    data: {
      eventId: data.eventId,
      childAccountId: data.accountId,
      action: data.action,
      status: 'RECEIVED',
      orderTag: orderTagFor(data.eventId, data.accountId, data.action),
      requestedQuantity: data.quantity,
      resolution: data.resolution as Prisma.InputJsonValue,
      request: data.request as Prisma.InputJsonValue,
      targetOrderId: data.targetOrderId ?? null,
    },
  });
  await tx.taskTransition.create({ data: { taskId: task.id, fromStatus: null, toStatus: 'RECEIVED' } });
  if (data.status === 'BLOCKED') {
    await transitionTask(tx, task, 'BLOCKED', { reason: data.reason, data: { lastErrorCode: data.reason?.split(':')[0] ?? 'BLOCKED', lastErrorMessage: data.reason ?? null } });
  } else {
    await transitionTask(tx, task, 'VALIDATED');
    await transitionTask(tx, task, 'QUEUED');
  }
  return task;
}

async function processNew(tx: Tx, config: CopyConfiguration, event: CopyEvent, master: NormalizedOrder, acceptedUnder: Prisma.CopyEventUpdateInput) {
  const refPrice = master.orderType === 'MARKET' ? (master.averagePrice ?? null) : (master.price ?? master.triggerPrice ?? null);
  // Policy check before resolving recipients
  const probe = buildChildRequest(master, config, 1, 'PROBE');
  if (!probe.ok) return finish(tx, event, 'IGNORED', probe.reason, acceptedUnder);

  const preview: RecipientPreview = await resolveRecipients(tx, event.userId, config.id, {
    order: {
      symbol: master.symbol,
      exchange: master.exchange,
      side: master.side,
      quantity: config.copyTrigger === 'ON_MASTER_FILLED' ? master.filledQuantity || master.quantity : master.quantity,
      lotSize: master.lotSize || 1,
      price: probe.request.price ?? refPrice,
      productType: master.productType,
    },
  });

  let queued = 0;
  for (const r of preview.recipients) {
    const tag = orderTagFor(event.id, r.accountId, 'PLACE');
    if (!r.eligible) {
      await createTask(tx, {
        eventId: event.id,
        accountId: r.accountId,
        action: 'PLACE',
        status: 'BLOCKED',
        quantity: r.calculatedQuantity ?? 0,
        resolution: r,
        request: {},
        reason: `${r.exclusionReasons.join(',')}${r.exclusionDetail ? `: ${r.exclusionDetail}` : ''}`,
      });
      continue;
    }
    const built = buildChildRequest(master, config, r.calculatedQuantity!, tag);
    if (!built.ok) continue; // cannot happen: policy probed above
    await createTask(tx, { eventId: event.id, accountId: r.accountId, action: 'PLACE', status: 'QUEUED', quantity: r.calculatedQuantity!, resolution: r, request: built.request });
    queued++;
  }

  await finish(tx, event, 'PROCESSED', `QUEUED ${queued} / BLOCKED ${preview.recipients.length - queued}`, {
    ...acceptedUnder,
    recipientSnapshot: preview as unknown as Prisma.InputJsonValue,
  });
}

/** MODIFY / CANCEL: act on the child orders created for the original NEW event. */
async function processFollowUp(
  tx: Tx,
  config: CopyConfiguration,
  event: CopyEvent,
  master: NormalizedOrder,
  action: 'MODIFY' | 'CANCEL',
  acceptedUnder: Prisma.CopyEventUpdateInput,
) {
  const newEvent = await tx.copyEvent.findUnique({
    where: { configurationId_sourceEventKey: { configurationId: config.id, sourceEventKey: `${event.sourceOrderKey}:NEW` } },
    include: { tasks: { where: { action: 'PLACE' }, include: { mapping: true } } },
  });
  if (!newEvent || newEvent.status !== 'PROCESSED') return finish(tx, event, 'IGNORED', 'NO_ORIGINAL_COPY', acceptedUnder);

  let created = 0;
  let cancelledBeforeSubmit = 0;
  for (const place of newEvent.tasks) {
    const res = place.resolution as unknown as RecipientEntry;
    if (['BLOCKED', 'FAILED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'FILLED'].includes(place.status)) continue;

    if (action === 'CANCEL' && place.status === 'QUEUED') {
      // Not yet sent to the broker: cancel it locally instead of sending anything.
      await transitionTask(tx, place, 'CANCELLED', { reason: 'MASTER_CANCELLED_BEFORE_SUBMIT' });
      cancelledBeforeSubmit++;
      continue;
    }

    let quantity = place.requestedQuantity;
    let request: Record<string, unknown> = { targetTaskId: place.id };
    if (action === 'MODIFY') {
      // Re-apply the SAME rule recorded at acceptance (snapshot), not today's config.
      const lot = master.lotSize || 1;
      quantity =
        res.rule.mode === 'FIXED'
          ? (res.rule.fixedLots ?? 0) * lot
          : Math.floor(Math.round(master.quantity * (res.rule.multiplier ?? 1) * 1e6) / 1e6 / lot) * lot;
      if (quantity <= 0 || (res.maxQuantity && quantity > res.maxQuantity)) {
        await createTask(tx, { eventId: event.id, accountId: place.childAccountId, action, status: 'BLOCKED', quantity, resolution: res, request, reason: quantity <= 0 ? 'QTY_ZERO_AFTER_ROUNDING' : 'QTY_ABOVE_MAX' });
        continue;
      }
      const placeReq = place.request as unknown as PlaceOrderRequest;
      const built = buildChildRequest({ ...master, quantity }, config, quantity, place.orderTag);
      if (!built.ok) continue;
      request = {
        targetTaskId: place.id,
        orderType: built.request.orderType,
        price: built.request.price,
        triggerPrice: built.request.triggerPrice,
        quantity,
        symbol: placeReq.symbol,
        symbolToken: placeReq.symbolToken,
        exchange: placeReq.exchange,
        productType: placeReq.productType,
        variety: placeReq.variety,
        duration: placeReq.duration,
        sourceBroker: placeReq.sourceBroker ?? null,
        brokerSymbol: placeReq.brokerSymbol ?? null,
      };
    }
    await createTask(tx, {
      eventId: event.id,
      accountId: place.childAccountId,
      action,
      status: 'QUEUED',
      quantity,
      resolution: res,
      request,
      targetOrderId: place.mapping?.childOrderId ?? null,
    });
    created++;
  }
  await finish(tx, event, 'PROCESSED', `${action} tasks ${created}${cancelledBeforeSubmit ? `, cancelled-before-submit ${cancelledBeforeSubmit}` : ''}`, acceptedUnder);
}
