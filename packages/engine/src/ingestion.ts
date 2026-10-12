/**
 * Master-order ingestion: normalized broker observations → durable copy events.
 *
 * Observations arrive from several sources (order-update stream, order-book polling,
 * postback, simulator) and may be duplicated or out of order. Safety properties:
 *  - Exact duplicate states are dropped by UNIQUE(account_id, broker_order_id, state_hash).
 *  - Copy events are deduplicated by UNIQUE(configuration_id, source_event_key) where the key is
 *    derived from the broker order id + event type + (for modifications) the modified fields.
 *  - Late, older observations never regress a terminal order state.
 *  - Orders first seen in a "baseline" poll (worker start) are never copied as NEW, so a restart
 *    can never replay old master orders.
 */
import type { CopyTrigger, NormalizedOrder, OrderStatus } from '@ct/shared';
import type { BrokerAccount, CopyConfiguration, Prisma, PrismaClient, Tx } from '@ct/database';
import { sha256 } from './crypto.js';
import { notify } from './observability.js';

export type ObservationSource = 'stream' | 'poll' | 'baseline' | 'postback' | 'simulator';

const OPEN_STATES: OrderStatus[] = ['PENDING', 'OPEN', 'TRIGGER_PENDING', 'PARTIALLY_FILLED'];
const TERMINAL_STATES: OrderStatus[] = ['FILLED', 'CANCELLED', 'REJECTED', 'EXPIRED'];

export function orderStateHash(o: NormalizedOrder): string {
  return sha256([o.status, o.filledQuantity, o.quantity, o.price ?? '', o.triggerPrice ?? '', o.orderType, o.averagePrice ?? ''].join('|')).slice(0, 24);
}

export function modificationKey(o: NormalizedOrder): string {
  return sha256([o.quantity, o.price ?? '', o.triggerPrice ?? '', o.orderType].join('|')).slice(0, 12);
}

function isMarketLike(o: NormalizedOrder) {
  return o.orderType === 'MARKET';
}

/** Whether this observation is a valid trigger for a NEW copy under the configuration. */
export function readyForNew(o: NormalizedOrder, trigger: CopyTrigger, marketPolicy: 'BLOCK' | 'CONVERT_TO_LIMIT'): boolean {
  if (trigger === 'ON_MASTER_FILLED') return o.status === 'FILLED';
  if (['REJECTED', 'CANCELLED', 'UNKNOWN', 'EXPIRED'].includes(o.status)) return false;
  // A master MARKET order has no usable reference price until it (partially) fills.
  if (isMarketLike(o) && marketPolicy === 'CONVERT_TO_LIMIT') return (o.averagePrice ?? 0) > 0 && o.filledQuantity > 0;
  return true;
}

function orderData(account: BrokerAccount, o: NormalizedOrder) {
  return {
    accountId: account.id,
    brokerOrderId: o.brokerOrderId,
    isMaster: true,
    isPaper: account.broker === 'PAPER',
    symbol: o.symbol,
    symbolToken: o.symbolToken ?? null,
    exchange: o.exchange,
    side: o.side,
    orderType: o.orderType,
    productType: o.productType ?? null,
    variety: o.variety ?? null,
    price: o.price ?? null,
    triggerPrice: o.triggerPrice ?? null,
    requestedQuantity: o.quantity,
    filledQuantity: o.filledQuantity,
    averageFillPrice: o.averagePrice ?? null,
    status: o.status,
    orderTag: o.orderTag ?? null,
    rejectionReason: o.rejectionReason ?? null,
    brokerUpdatedAt: o.updatedAt ? new Date(o.updatedAt) : null,
  };
}

export async function ingestMasterObservation(
  db: PrismaClient,
  account: BrokerAccount,
  order: NormalizedOrder,
  source: ObservationSource,
  raw?: unknown,
): Promise<{ duplicate: boolean; events: number }> {
  if (!order.brokerOrderId) return { duplicate: true, events: 0 };
  const stateHash = orderStateHash(order);

  return db.$transaction(async (tx) => {
    const inserted = await tx.masterOrderUpdate.createMany({
      data: [
        {
          accountId: account.id,
          brokerOrderId: order.brokerOrderId,
          stateHash,
          source,
          normalized: order as unknown as Prisma.InputJsonValue,
          rawPayload: raw ? (raw as Prisma.InputJsonValue) : undefined,
        },
      ],
      skipDuplicates: true,
    });
    if (inserted.count === 0) return { duplicate: true, events: 0 };

    const prevRow = await tx.order.findUnique({ where: { accountId_brokerOrderId: { accountId: account.id, brokerOrderId: order.brokerOrderId } } });
    const previous: NormalizedOrder | null = prevRow
      ? {
          brokerOrderId: prevRow.brokerOrderId,
          clientCode: account.clientCode,
          symbol: prevRow.symbol,
          symbolToken: prevRow.symbolToken,
          exchange: prevRow.exchange,
          side: prevRow.side,
          orderType: prevRow.orderType,
          productType: prevRow.productType,
          variety: prevRow.variety,
          price: prevRow.price != null ? Number(prevRow.price) : null,
          triggerPrice: prevRow.triggerPrice != null ? Number(prevRow.triggerPrice) : null,
          quantity: prevRow.requestedQuantity,
          filledQuantity: prevRow.filledQuantity,
          averagePrice: prevRow.averageFillPrice != null ? Number(prevRow.averageFillPrice) : null,
          status: prevRow.status,
        }
      : null;

    // Out-of-order protection: never regress a terminal state, never apply an older broker timestamp.
    const regress =
      !!prevRow &&
      ((TERMINAL_STATES.includes(prevRow.status) && !TERMINAL_STATES.includes(order.status)) ||
        (prevRow.brokerUpdatedAt && order.updatedAt && new Date(order.updatedAt) < prevRow.brokerUpdatedAt));

    if (!regress) {
      const data = orderData(account, order);
      const saved = await tx.order.upsert({
        where: { accountId_brokerOrderId: { accountId: account.id, brokerOrderId: order.brokerOrderId } },
        create: data,
        update: data,
      });
      if (!prevRow || prevRow.status !== order.status || prevRow.filledQuantity !== order.filledQuantity) {
        await tx.orderStatusHistory.create({ data: { orderId: saved.id, status: order.status, filledQuantity: order.filledQuantity, source, note: order.rawStatus ?? null } });
      }
    }

    let events = 0;
    if (!regress) {
      const configs = await tx.copyConfiguration.findMany({ where: { masterAccountId: account.id, deletedAt: null } });
      if (configs.length) {
        const firstSeen = await tx.masterOrderUpdate.findFirst({
          where: { accountId: account.id, brokerOrderId: order.brokerOrderId },
          orderBy: { receivedAt: 'asc' },
          select: { source: true },
        });
        const baselined = firstSeen?.source === 'baseline';
        for (const cfg of configs) events += await deriveEvents(tx, cfg, account, order, previous, source, baselined);
      }
    }

    await tx.masterOrderUpdate.updateMany({ where: { accountId: account.id, brokerOrderId: order.brokerOrderId, stateHash }, data: { processedAt: new Date() } });
    await notify(tx, account.userId, 'master.order', { accountId: account.id, brokerOrderId: order.brokerOrderId, status: order.status, events });
    return { duplicate: false, events };
  });
}

async function deriveEvents(
  tx: Tx,
  cfg: CopyConfiguration,
  account: BrokerAccount,
  order: NormalizedOrder,
  previous: NormalizedOrder | null,
  source: ObservationSource,
  baselined: boolean,
): Promise<number> {
  const oid = order.brokerOrderId;
  const hasNew = await tx.copyEvent.findUnique({ where: { configurationId_sourceEventKey: { configurationId: cfg.id, sourceEventKey: `${oid}:NEW` } }, select: { id: true } });
  const toCreate: Array<{ type: 'NEW' | 'MODIFY' | 'CANCEL'; key: string }> = [];

  if (!hasNew && !baselined && source !== 'baseline' && readyForNew(order, cfg.copyTrigger, cfg.marketOrderPolicy)) {
    toCreate.push({ type: 'NEW', key: `${oid}:NEW` });
  }
  if (hasNew && previous && source !== 'baseline') {
    const changed =
      previous.quantity !== order.quantity ||
      (previous.price ?? null) !== (order.price ?? null) ||
      (previous.triggerPrice ?? null) !== (order.triggerPrice ?? null) ||
      previous.orderType !== order.orderType;
    if (changed && OPEN_STATES.includes(previous.status) && OPEN_STATES.includes(order.status)) {
      toCreate.push({ type: 'MODIFY', key: `${oid}:MODIFY:${modificationKey(order)}` });
    }
  }
  // Cancellations are propagated even when detected by a baseline poll (risk-reducing).
  if (hasNew && order.status === 'CANCELLED' && previous && previous.status !== 'CANCELLED') {
    toCreate.push({ type: 'CANCEL', key: `${oid}:CANCEL` });
  }
  if (!toCreate.length) return 0;

  const res = await tx.copyEvent.createMany({
    data: toCreate.map((e) => ({
      userId: account.userId,
      configurationId: cfg.id,
      masterAccountId: account.id,
      sourceOrderKey: oid,
      sourceEventKey: e.key,
      eventType: e.type,
      payload: { order, previous, source } as unknown as Prisma.InputJsonValue,
    })),
    skipDuplicates: true,
  });
  return res.count;
}
