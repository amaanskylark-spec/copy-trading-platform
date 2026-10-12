/**
 * Paper master-order simulator. Mutates the simulated broker's order book for a PAPER master
 * account exactly like a trader would at a real broker; the worker then detects the change
 * through its normal polling/ingestion path. Nothing here creates copy events directly.
 */
import type { SimulateMasterOrderInput } from '@ct/shared';
import type { PrismaClient } from '@ct/database';
import type { BrokerRegistry } from './brokers.js';
import { DomainError } from './configuration-service.js';
import { audit } from './observability.js';

export async function simulateMasterOrder(db: PrismaClient, brokers: BrokerRegistry, userId: string, input: SimulateMasterOrderInput) {
  const master = await db.brokerAccount.findFirst({ where: { id: input.masterAccountId, userId, deletedAt: null } });
  if (!master) throw new DomainError(404, 'ACCOUNT_NOT_FOUND', 'Master account not found');
  if (master.broker !== 'PAPER') throw new DomainError(422, 'NOT_PAPER', 'The simulator only drives PAPER master accounts.');
  if (master.accountRole !== 'MASTER') throw new DomainError(422, 'NOT_MASTER', 'Account is not a master account.');
  const paper = brokers.paper;
  const ctx = { clientCode: master.clientCode, credentials: { clientCode: master.clientCode } };
  let brokerOrderId = input.brokerOrderId;

  switch (input.action) {
    case 'NEW': {
      if (input.orderType !== 'MARKET' && input.orderType !== 'STOPLOSS_MARKET' && !input.price) {
        throw new DomainError(400, 'PRICE_REQUIRED', 'Price is required for LIMIT / STOPLOSS_LIMIT orders.');
      }
      const res = await paper.placeSimulated(
        master.clientCode,
        {
          symbol: input.symbol,
          symbolToken: input.symbolToken ?? null,
          exchange: input.exchange,
          side: input.side,
          orderType: input.orderType,
          productType: input.productType,
          price: input.price ?? null,
          triggerPrice: input.triggerPrice ?? null,
          quantity: input.quantity,
          lotSize: input.lotSize,
          orderTag: '',
        },
        // Master MARKET orders fill immediately (at `price` or 100); LIMIT orders stay open until FILL/CANCEL.
        { autoFillAfterMs: input.orderType === 'MARKET' ? 0 : null },
      );
      brokerOrderId = res.brokerOrderId;
      break;
    }
    case 'MODIFY': {
      if (!brokerOrderId) throw new DomainError(400, 'ORDER_ID_REQUIRED', 'brokerOrderId is required');
      await paper.modifyOrder(ctx, { brokerOrderId, symbol: input.symbol, exchange: input.exchange, orderType: input.orderType, price: input.price ?? null, triggerPrice: input.triggerPrice ?? null, quantity: input.quantity });
      break;
    }
    case 'CANCEL': {
      if (!brokerOrderId) throw new DomainError(400, 'ORDER_ID_REQUIRED', 'brokerOrderId is required');
      await paper.cancelOrder(ctx, { brokerOrderId });
      break;
    }
    case 'FILL': {
      if (!brokerOrderId) throw new DomainError(400, 'ORDER_ID_REQUIRED', 'brokerOrderId is required');
      await paper.fill(master.clientCode, brokerOrderId, input.quantity, input.price);
      break;
    }
  }
  await audit(db, { userId, action: `simulator.master_${input.action.toLowerCase()}`, entityType: 'broker_account', entityId: master.id, metadata: { brokerOrderId, symbol: input.symbol, side: input.side, quantity: input.quantity } });
  return { brokerOrderId };
}

export async function listPaperMasterOrders(db: PrismaClient, brokers: BrokerRegistry, userId: string, masterAccountId: string) {
  const master = await db.brokerAccount.findFirst({ where: { id: masterAccountId, userId, deletedAt: null, broker: 'PAPER' } });
  if (!master) throw new DomainError(404, 'ACCOUNT_NOT_FOUND', 'Paper master account not found');
  return brokers.paper.getOrderBook({ clientCode: master.clientCode, credentials: { clientCode: master.clientCode } });
}
