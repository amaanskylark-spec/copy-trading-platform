/**
 * Market-data source resolution (read-only). The market-data feed reuses the authorised SmartAPI
 * session of ONE user-designated Angel One account. This module only READS that session — it never
 * logs in, refreshes, or modifies broker sessions, so it cannot interfere with copy trading.
 */
import type { Db } from '@ct/database';
import type { EngineConfig } from './config.js';
import { loadBrokerContext } from './brokers.js';

export interface MarketSourceSession {
  clientCode: string;
  apiKey: string;
  jwtToken: string;
  feedToken: string;
  expiresAt: Date;
}

export interface MarketSource {
  configured: boolean;
  account: { id: string; userId: string; label: string; broker: string } | null;
  session: MarketSourceSession | null;
  /** Why data cannot be served (null when a usable session exists). */
  reason: string | null;
}

export async function loadMarketSource(db: Db, cfg: EngineConfig): Promise<MarketSource> {
  if (!cfg.MARKET_DATA_ENABLED) return { configured: false, account: null, session: null, reason: 'Market data is disabled (MARKET_DATA_ENABLED=false).' };
  const conf = await db.marketDataConfig.findUnique({ where: { id: 1 }, include: { sourceAccount: true } });
  const acc = conf?.sourceAccount;
  if (!acc) return { configured: false, account: null, session: null, reason: 'No market-data source selected. Choose a connected Angel One account in Settings → Market data.' };
  const account = { id: acc.id, userId: acc.userId, label: acc.displayName ?? acc.clientCode, broker: acc.broker };
  if (acc.broker !== 'ANGEL_ONE') return { configured: false, account, session: null, reason: 'The selected market-data account is not an Angel One account.' };
  try {
    const ctx = await loadBrokerContext(db, acc, cfg);
    const t = ctx.tokens;
    if (!t?.jwtToken || !t.feedToken || !ctx.credentials.apiKey) return { configured: true, account, session: null, reason: `${account.label} is not connected. Connect it on the Accounts page (daily SmartAPI login).` };
    if (t.expiresAt.getTime() <= Date.now()) return { configured: true, account, session: null, reason: `${account.label}'s SmartAPI session has expired. Reconnect it on the Accounts page.` };
    return { configured: true, account, session: { clientCode: acc.clientCode, apiKey: ctx.credentials.apiKey, jwtToken: t.jwtToken, feedToken: t.feedToken, expiresAt: t.expiresAt }, reason: null };
  } catch (e) {
    return { configured: true, account, session: null, reason: `Could not read the market-data session: ${(e as Error).message}` };
  }
}
