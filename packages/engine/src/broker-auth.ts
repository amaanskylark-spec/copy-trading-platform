/**
 * Browser-based broker login (OAuth-style) for Zerodha, Upstox and Fyers.
 *
 *  start:    authenticated user → random one-time `state` (only its SHA-256 is stored, 10 min TTL,
 *            bound to user + account + broker) → broker login URL.
 *  callback: broker redirects to /api/v1/broker-auth/callback/<broker>?…&state=… → the state is
 *            claimed atomically (single use) → the one-time code is exchanged for a session →
 *            finalizeConnection() (profile check, client-code match, encrypted storage, name rule).
 *
 * The user's broker password/TOTP never pass through this app for these brokers.
 */
import { randomBytes } from 'node:crypto';
import { BrokerError } from '@ct/broker-adapter';
import type { BrokerAccount, PrismaClient } from '@ct/database';
import { BROKER_INFO, type BrokerName } from '@ct/shared';
import { decryptCredentials, finalizeConnection, recordConnectFailure, type BrokerRegistry } from './brokers.js';
import type { EngineConfig } from './config.js';
import { sha256 } from './crypto.js';

export const OAUTH_STATE_TTL_MS = 10 * 60_000;

export async function startBrokerOAuth(db: PrismaClient, registry: BrokerRegistry, cfg: EngineConfig, account: BrokerAccount, redirectUri: string): Promise<{ url: string; expiresAt: Date }> {
  const adapter = registry.get(account.broker);
  if (adapter.authType !== 'OAUTH' || !adapter.getLoginUrl) throw new BrokerError('UNSUPPORTED', `${BROKER_INFO[account.broker].shortLabel} does not use browser login`);
  if (!account.encryptedCredentials) throw new BrokerError('AUTH', 'Add the API key and secret first', { code: 'NO_CREDENTIALS' });
  const creds = decryptCredentials(account, cfg);
  const state = randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + OAUTH_STATE_TTL_MS);
  await db.$transaction([
    db.brokerAuthState.deleteMany({ where: { OR: [{ expiresAt: { lt: new Date() } }, { usedAt: { not: null } }, { accountId: account.id }] } }),
    db.brokerAuthState.create({ data: { stateHash: sha256(state), userId: account.userId, accountId: account.id, broker: account.broker, expiresAt } }),
  ]);
  return { url: adapter.getLoginUrl(creds, state, redirectUri), expiresAt };
}

export type OAuthCompletion = { ok: true; accountId: string; profileName: string | null } | { ok: false; accountId?: string; message: string };

export async function completeBrokerOAuth(db: PrismaClient, registry: BrokerRegistry, cfg: EngineConfig, broker: BrokerName, query: Record<string, string>, redirectUri: string): Promise<OAuthCompletion> {
  const state = query.state;
  if (!state) return { ok: false, message: 'Missing state: start the login again from the Accounts page' };
  const stateHash = sha256(state);
  // Atomic single-use claim.
  const claimed = await db.brokerAuthState.updateMany({ where: { stateHash, broker, usedAt: null, expiresAt: { gt: new Date() } }, data: { usedAt: new Date() } });
  if (claimed.count !== 1) return { ok: false, message: 'This login link has expired or was already used. Start again from the Accounts page.' };
  const row = await db.brokerAuthState.findUniqueOrThrow({ where: { stateHash } });
  const account = await db.brokerAccount.findFirst({ where: { id: row.accountId, userId: row.userId, broker, deletedAt: null } });
  if (!account) return { ok: false, message: 'The account no longer exists' };
  const adapter = registry.get(broker);
  try {
    if (!adapter.exchangeAuthCode) throw new BrokerError('UNSUPPORTED', 'Broker does not support browser login');
    const creds = decryptCredentials(account, cfg);
    const tokens = await adapter.exchangeAuthCode(creds, query, redirectUri);
    const r = await finalizeConnection(db, cfg, account, adapter, creds, tokens, row.userId);
    return r.ok ? { ok: true, accountId: account.id, profileName: r.profileName } : { ok: false, accountId: account.id, message: r.error.message };
  } catch (e) {
    const r = await recordConnectFailure(db, account, e, row.userId);
    return { ok: false, accountId: account.id, message: r.ok ? 'Unknown error' : r.error.message };
  }
}
