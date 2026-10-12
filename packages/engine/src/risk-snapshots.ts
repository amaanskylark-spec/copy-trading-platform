/**
 * Daily risk snapshots: per child account, today's P&L (realised + unrealised) and gross exposure,
 * read from the broker's position book. Recipient resolution reads these to enforce
 * DAILY_LOSS_LIMIT for orders that increase exposure.
 *
 * Honesty rule: pnlReliable is true ONLY when the broker returned both realised and unrealised
 * P&L for every position. Otherwise the snapshot is stored with pnlReliable=false, the loss limit
 * cannot be evaluated for that account, and — if a loss limit applies — a WARNING alert is raised
 * so the user knows the guard is not active.
 */
import type { PrismaClient } from '@ct/database';
import type { NormalizedPosition } from '@ct/broker-adapter';
import type { EngineConfig } from './config.js';
import type { BrokerRegistry } from './brokers.js';
import { loadBrokerContext } from './brokers.js';
import { raiseAlert } from './observability.js';
import { istDateOnly } from './recipient-resolution.js';
import type { Logger } from './logger.js';

export interface SnapshotDeps {
  db: PrismaClient;
  cfg: EngineConfig;
  brokers: BrokerRegistry;
  log: Logger;
}

export function summarisePositions(positions: NormalizedPosition[]): { realized: number; unrealized: number; exposure: number; reliable: boolean } {
  let realized = 0;
  let unrealized = 0;
  let exposure = 0;
  let reliable = true;
  for (const p of positions) {
    const px = p.ltp ?? p.averagePrice ?? 0;
    exposure += Math.abs(p.netQuantity * (px || 0));
    if (p.realizedPnl == null || p.unrealizedPnl == null || !Number.isFinite(p.realizedPnl) || !Number.isFinite(p.unrealizedPnl)) reliable = false;
    else {
      realized += p.realizedPnl;
      unrealized += p.unrealizedPnl;
    }
  }
  return { realized: round2(realized), unrealized: round2(unrealized), exposure: round2(exposure), reliable };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Snapshot every connected child account. Returns the number of snapshots written. */
export async function snapshotDailyRisk(deps: SnapshotDeps): Promise<number> {
  const { db, cfg, brokers, log } = deps;
  const accounts = await db.brokerAccount.findMany({ where: { accountRole: 'CHILD', deletedAt: null, connectionStatus: 'CONNECTED' } });
  if (!accounts.length) return 0;
  const userIds = [...new Set(accounts.map((a) => a.userId))];
  const lossRules = await db.riskSetting.findMany({ where: { userId: { in: userIds }, enabled: true, maxDailyLoss: { not: null } }, select: { userId: true } });
  const usersWithLossRule = new Set(lossRules.map((r) => r.userId));
  const tradingDate = istDateOnly();
  let written = 0;

  for (const a of accounts) {
    try {
      const positions = await brokers.forAccount(a).getPositions(await loadBrokerContext(db, a, cfg));
      const s = summarisePositions(positions);
      await db.dailyRiskSnapshot.upsert({
        where: { accountId_tradingDate: { accountId: a.id, tradingDate } },
        create: { accountId: a.id, tradingDate, realizedPnl: s.realized, unrealizedPnl: s.unrealized, exposure: s.exposure, pnlReliable: s.reliable },
        update: { realizedPnl: s.realized, unrealizedPnl: s.unrealized, exposure: s.exposure, pnlReliable: s.reliable },
      });
      written++;
      const lossLimitApplies = a.maxDailyLoss != null || usersWithLossRule.has(a.userId);
      if (!s.reliable && lossLimitApplies && positions.length > 0) {
        await raiseAlert(db, {
          userId: a.userId,
          severity: 'WARNING',
          code: 'DAILY_LOSS_UNVERIFIABLE',
          message: `${a.displayName}: the broker did not report P&L, so the daily loss limit cannot be enforced for this account today.`,
          entityType: 'broker_account',
          entityId: a.id,
          dedupeMinutes: 24 * 60,
        });
      }
    } catch (e) {
      // A failed read leaves the previous snapshot in place; mark it unreliable so stale numbers are not trusted.
      log.warn('risk snapshot failed', { accountId: a.id, err: (e as Error).message });
      await db.dailyRiskSnapshot.updateMany({ where: { accountId: a.id, tradingDate }, data: { pnlReliable: false } }).catch(() => undefined);
    }
  }
  return written;
}
