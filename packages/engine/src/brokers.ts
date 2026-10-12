import {
  AngelOneAdapter,
  BrokerError,
  PaperBrokerAdapter,
  type BrokerAdapter,
  type BrokerContext,
  type BrokerCredentials,
  type BrokerSessionTokens,
  type PaperOrderRecord,
  type PaperStore,
} from '@ct/broker-adapter';
import type { BrokerAccount, Db, Prisma, PrismaClient } from '@ct/database';
import { decryptJson, encryptJson } from './crypto.js';
import type { EngineConfig } from './config.js';
import { audit, notify, raiseAlert } from './observability.js';

/** Postgres-backed store so paper broker state survives restarts (needed for recovery tests). */
export class PrismaPaperStore implements PaperStore {
  constructor(private readonly db: PrismaClient) {}
  async insert(rec: PaperOrderRecord) {
    await this.db.paperBrokerOrder.create({
      data: { brokerOrderId: rec.order.brokerOrderId, clientCode: rec.order.clientCode, orderTag: rec.order.orderTag ?? null, record: rec as unknown as Prisma.InputJsonValue },
    });
  }
  async update(rec: PaperOrderRecord) {
    await this.db.paperBrokerOrder.update({ where: { brokerOrderId: rec.order.brokerOrderId }, data: { record: rec as unknown as Prisma.InputJsonValue } });
  }
  async get(id: string) {
    const r = await this.db.paperBrokerOrder.findUnique({ where: { brokerOrderId: id } });
    return r ? (r.record as unknown as PaperOrderRecord) : null;
  }
  async listByClient(clientCode: string) {
    const rows = await this.db.paperBrokerOrder.findMany({ where: { clientCode }, orderBy: { createdAt: 'asc' } });
    return rows.map((r) => r.record as unknown as PaperOrderRecord);
  }
}

export interface BrokerRegistry {
  paper: PaperBrokerAdapter;
  angel: AngelOneAdapter;
  forAccount(account: Pick<BrokerAccount, 'broker'>, executionMode?: 'PAPER' | 'LIVE'): BrokerAdapter;
}

export function createBrokerRegistry(cfg: EngineConfig, db: PrismaClient, paper?: PaperBrokerAdapter): BrokerRegistry {
  const paperAdapter = paper ?? new PaperBrokerAdapter(new PrismaPaperStore(db), cfg.PAPER_AUTO_FILL_MS);
  const angel = new AngelOneAdapter({
    apiBase: cfg.ANGEL_API_BASE,
    orderWsUrl: cfg.ANGEL_ORDER_WS_URL,
    clientLocalIp: cfg.ANGEL_CLIENT_LOCAL_IP,
    clientPublicIp: cfg.ANGEL_CLIENT_PUBLIC_IP,
    macAddress: cfg.ANGEL_MAC_ADDRESS,
    timeoutMs: cfg.ANGEL_HTTP_TIMEOUT_MS,
    maxOrdersPerSecond: cfg.ANGEL_MAX_ORDERS_PER_SECOND,
  });
  return {
    paper: paperAdapter,
    angel,
    /**
     * Execution routing. PAPER execution mode ALWAYS uses the simulator — even for Angel accounts —
     * so a paper session can never place a real order.
     */
    forAccount(account, executionMode) {
      if (executionMode === 'PAPER' || account.broker === 'PAPER') return paperAdapter;
      return angel;
    },
  };
}

// ─── Credentials & sessions ───

export function decryptCredentials(account: Pick<BrokerAccount, 'clientCode' | 'encryptedCredentials'>, cfg: EngineConfig): BrokerCredentials {
  if (!account.encryptedCredentials) return { clientCode: account.clientCode };
  const c = decryptJson<Omit<BrokerCredentials, 'clientCode'>>(account.encryptedCredentials, cfg.CREDENTIALS_ENCRYPTION_KEY);
  return { ...c, clientCode: account.clientCode };
}

export function encryptCredentials(creds: Omit<BrokerCredentials, 'clientCode'>, cfg: EngineConfig): string {
  return encryptJson(creds, cfg.CREDENTIALS_ENCRYPTION_KEY);
}

export async function loadBrokerContext(db: Db, account: BrokerAccount, cfg: EngineConfig, executionMode?: 'PAPER' | 'LIVE'): Promise<BrokerContext> {
  const ctx: BrokerContext = { clientCode: account.clientCode, credentials: { clientCode: account.clientCode } };
  if (executionMode === 'PAPER' || account.broker === 'PAPER') return ctx;
  ctx.credentials = decryptCredentials(account, cfg);
  const s = await db.brokerSession.findUnique({ where: { accountId: account.id } });
  if (s) {
    const t = decryptJson<Omit<BrokerSessionTokens, 'expiresAt'>>(s.encryptedTokens, cfg.CREDENTIALS_ENCRYPTION_KEY);
    ctx.tokens = { ...t, expiresAt: s.expiresAt };
  }
  return ctx;
}

/** Log in to the broker, persist encrypted session tokens and mark the account CONNECTED. */
export async function connectAccount(db: PrismaClient, registry: BrokerRegistry, cfg: EngineConfig, account: BrokerAccount, opts: { totp?: string; actorUserId?: string } = {}) {
  const adapter = registry.forAccount(account);
  try {
    const creds = account.broker === 'PAPER' ? { clientCode: account.clientCode } : decryptCredentials(account, cfg);
    const tokens = await adapter.login(creds, { totp: opts.totp });
    const ctx: BrokerContext = { clientCode: account.clientCode, credentials: creds, tokens };
    const profile = await adapter.getProfile(ctx);
    if (profile.clientCode && profile.clientCode.toUpperCase() !== account.clientCode.toUpperCase()) {
      throw new BrokerError('AUTH', 'Broker profile client code does not match this account');
    }
    const { expiresAt, ...secret } = tokens;
    await db.$transaction(async (tx) => {
      if (account.broker !== 'PAPER') {
        const encryptedTokens = encryptJson(secret, cfg.CREDENTIALS_ENCRYPTION_KEY);
        await tx.brokerSession.upsert({
          where: { accountId: account.id },
          create: { accountId: account.id, encryptedTokens, expiresAt },
          update: { encryptedTokens, expiresAt },
        });
      }
      await tx.brokerAccount.update({
        where: { id: account.id },
        data: { connectionStatus: 'CONNECTED', connectionMessage: null, lastSuccessfulSyncAt: new Date() },
      });
      await audit(tx, { userId: opts.actorUserId ?? account.userId, action: 'account.connected', entityType: 'broker_account', entityId: account.id });
      await notify(tx, account.userId, 'account.updated', { accountId: account.id });
    });
    return { ok: true as const, expiresAt };
  } catch (e) {
    const be = e instanceof BrokerError ? e : new BrokerError('UNKNOWN', (e as Error).message);
    const status = be.kind === 'AUTH' ? 'EXPIRED' : 'ERROR';
    await db.brokerAccount.update({ where: { id: account.id }, data: { connectionStatus: status, connectionMessage: be.message.slice(0, 300) } });
    await audit(db, { userId: opts.actorUserId ?? account.userId, action: 'account.connect_failed', entityType: 'broker_account', entityId: account.id, metadata: { kind: be.kind, code: be.code } });
    return { ok: false as const, error: be };
  }
}

export async function markAccountSessionProblem(db: Db, account: Pick<BrokerAccount, 'id' | 'userId' | 'displayName'>, kind: 'AUTH' | 'IP_NOT_ALLOWED', message: string) {
  await db.brokerAccount.update({
    where: { id: account.id },
    data: { connectionStatus: kind === 'AUTH' ? 'EXPIRED' : 'ERROR', connectionMessage: message.slice(0, 300) },
  });
  await raiseAlert(db, {
    userId: account.userId,
    severity: 'CRITICAL',
    code: kind === 'AUTH' ? 'BROKER_SESSION_EXPIRED' : 'BROKER_IP_NOT_ALLOWED',
    message: `${account.displayName}: ${message}`,
    entityType: 'broker_account',
    entityId: account.id,
  });
  await notify(db, account.userId, 'account.updated', { accountId: account.id });
}
