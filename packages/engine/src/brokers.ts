import {
  AngelOneAdapter,
  BrokerError,
  DhanAdapter,
  FyersAdapter,
  InstrumentDirectory,
  PaperBrokerAdapter,
  UpstoxAdapter,
  ZerodhaAdapter,
  defaultInstrumentLoaders,
  type BrokerAdapter,
  type BrokerContext,
  type BrokerCredentials,
  type BrokerSessionTokens,
  type PaperOrderRecord,
  type PaperStore,
  sharedRateLimits,
} from '@ct/broker-adapter';
import type { BrokerAccount, Db, Prisma, PrismaClient } from '@ct/database';
import { decryptJson, encryptJson } from './crypto.js';
import type { EngineConfig } from './config.js';
import { audit, notify, raiseAlert } from './observability.js';
import { createLogger } from './logger.js';
import { BROKER_INFO, maskClientCode, type BrokerName } from '@ct/shared';

const log = createLogger('brokers');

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
  /** Shared instrument directory (cross-broker symbol mapping). Undefined when disabled. */
  instruments?: InstrumentDirectory;
  /** Adapter for a broker (live API). */
  get(broker: BrokerName): BrokerAdapter;
  forAccount(account: Pick<BrokerAccount, 'broker'>, executionMode?: 'PAPER' | 'LIVE'): BrokerAdapter;
}

export function createBrokerRegistry(
  cfg: EngineConfig,
  db: PrismaClient,
  paper?: PaperBrokerAdapter,
  opts: { instruments?: InstrumentDirectory | null; overrides?: Partial<Record<BrokerName, BrokerAdapter>> } = {},
): BrokerRegistry {
  const paperAdapter = paper ?? new PaperBrokerAdapter(new PrismaPaperStore(db), cfg.PAPER_AUTO_FILL_MS);
  const instruments =
    opts.instruments === null
      ? undefined
      : (opts.instruments ??
        (cfg.INSTRUMENT_MASTERS_ENABLED
          ? new InstrumentDirectory(defaultInstrumentLoaders(), {
              ttlMs: cfg.INSTRUMENT_REFRESH_HOURS * 3600_000,
              lotSizeSource: 'ZERODHA',
              onLoad: (broker, exchange, rows, error) =>
                error ? log.warn('instrument master load failed', { broker, exchange, error }) : log.info('instrument master loaded', { broker, exchange, rows }),
            })
          : undefined));
  // One rate-limit manager per process; env caps can only TIGHTEN the documented broker limits.
  const rateLimits = sharedRateLimits(cfg.BROKER_RATE_LIMITS);
  rateLimits.tighten('ANGEL_ONE', 'orders', { perSecond: cfg.ANGEL_MAX_ORDERS_PER_SECOND });
  for (const b of ['ZERODHA', 'UPSTOX', 'FYERS', 'DHAN'] as const) rateLimits.tighten(b, 'orders', { perSecond: cfg.BROKER_MAX_ORDERS_PER_SECOND });
  const rest = { timeoutMs: cfg.BROKER_HTTP_TIMEOUT_MS, maxOrdersPerSecond: cfg.BROKER_MAX_ORDERS_PER_SECOND, rateLimits };
  const angel = new AngelOneAdapter(
    {
      apiBase: cfg.ANGEL_API_BASE,
      orderWsUrl: cfg.ANGEL_ORDER_WS_URL,
      clientLocalIp: cfg.ANGEL_CLIENT_LOCAL_IP,
      clientPublicIp: cfg.ANGEL_CLIENT_PUBLIC_IP,
      macAddress: cfg.ANGEL_MAC_ADDRESS,
      timeoutMs: cfg.ANGEL_HTTP_TIMEOUT_MS,
      maxOrdersPerSecond: cfg.ANGEL_MAX_ORDERS_PER_SECOND,
      rateLimits,
    },
    instruments,
  );
  const adapters: Record<BrokerName, BrokerAdapter> = {
    PAPER: paperAdapter,
    ANGEL_ONE: angel,
    ZERODHA: new ZerodhaAdapter({ ...rest, apiBase: cfg.ZERODHA_API_BASE, loginBase: cfg.ZERODHA_LOGIN_BASE }, instruments),
    UPSTOX: new UpstoxAdapter({ ...rest, apiBase: cfg.UPSTOX_API_BASE, orderBase: cfg.UPSTOX_ORDER_BASE }, instruments),
    FYERS: new FyersAdapter({ ...rest, apiBase: cfg.FYERS_API_BASE }, instruments),
    DHAN: new DhanAdapter({ ...rest, apiBase: cfg.DHAN_API_BASE, authBase: cfg.DHAN_AUTH_BASE }, instruments),
    ...(opts.overrides ?? {}),
  };
  return {
    paper: paperAdapter,
    angel,
    instruments,
    get: (broker) => adapters[broker],
    /**
     * Execution routing. PAPER execution mode ALWAYS uses the simulator — for every broker — so a
     * paper session can never place a real order.
     */
    forAccount(account, executionMode) {
      if (executionMode === 'PAPER' || account.broker === 'PAPER') return paperAdapter;
      return adapters[account.broker];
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

type ConnectResult = { ok: true; expiresAt: Date; profileName: string | null } | { ok: false; error: BrokerError };

/**
 * Connect a PASSWORD_TOTP broker (server-side login), or renew an OAUTH broker session without the
 * browser when the broker allows it (Fyers refresh token + PIN). OAuth brokers otherwise return
 * OAUTH_REQUIRED and the user goes through startBrokerOAuth / completeBrokerOAuth.
 */
export async function connectAccount(db: PrismaClient, registry: BrokerRegistry, cfg: EngineConfig, account: BrokerAccount, opts: { totp?: string; actorUserId?: string } = {}): Promise<ConnectResult> {
  const adapter = registry.forAccount(account);
  try {
    const creds = account.broker === 'PAPER' ? { clientCode: account.clientCode } : decryptCredentials(account, cfg);
    let tokens: BrokerSessionTokens;
    if (adapter.authType === 'OAUTH') {
      const existing = await loadBrokerContext(db, account, cfg);
      if (!adapter.refreshSession || !existing.tokens?.refreshToken) {
        throw new BrokerError('AUTH', `Log in with ${BROKER_INFO[account.broker].shortLabel} to connect this account`, { code: 'OAUTH_REQUIRED' });
      }
      tokens = await adapter.refreshSession(existing);
    } else {
      tokens = await adapter.login(creds, { totp: opts.totp });
    }
    return await finalizeConnection(db, cfg, account, adapter, creds, tokens, opts.actorUserId);
  } catch (e) {
    return recordConnectFailure(db, account, e, opts.actorUserId);
  }
}

/**
 * Verify a fresh session (profile call + client-code check), store it encrypted, mark the account
 * CONNECTED and apply the display-name rule: a BROKER-sourced name follows the broker profile, a
 * USER-sourced name is never overwritten.
 */
export async function finalizeConnection(
  db: PrismaClient,
  cfg: EngineConfig,
  account: BrokerAccount,
  adapter: BrokerAdapter,
  creds: BrokerCredentials,
  tokens: BrokerSessionTokens,
  actorUserId?: string,
): Promise<ConnectResult> {
  const ctx: BrokerContext = { clientCode: account.clientCode, credentials: creds, tokens };
  const profile = await adapter.getProfile(ctx);
  const reported = (profile.clientCode || tokens.profileHint?.clientCode || '').trim();
  if (reported && reported.toUpperCase() !== account.clientCode.toUpperCase()) {
    throw new BrokerError('AUTH', `You logged in to a different ${BROKER_INFO[account.broker].shortLabel} account (${maskClientCode(reported.toUpperCase())}) than this one (${maskClientCode(account.clientCode)})`, { code: 'CLIENT_MISMATCH' });
  }
  const name = (profile.name || tokens.profileHint?.name || '').trim().slice(0, 80) || null;
  const { expiresAt, profileHint: _hint, ...secret } = tokens;
  const nameFollowsBroker = account.displayNameSource === 'BROKER' && !!name && name !== account.displayName;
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
      data: {
        connectionStatus: 'CONNECTED',
        connectionMessage: null,
        lastSuccessfulSyncAt: new Date(),
        ...(name ? { brokerProfileName: name } : {}),
        ...(nameFollowsBroker ? { displayName: name! } : {}),
      },
    });
    await audit(tx, { userId: actorUserId ?? account.userId, action: 'account.connected', entityType: 'broker_account', entityId: account.id, metadata: { broker: account.broker, nameFromBroker: nameFollowsBroker } });
    await notify(tx, account.userId, 'account.updated', { accountId: account.id });
  });
  return { ok: true, expiresAt, profileName: name };
}

export async function recordConnectFailure(db: PrismaClient, account: BrokerAccount, e: unknown, actorUserId?: string): Promise<ConnectResult> {
  const be = e instanceof BrokerError ? e : new BrokerError('UNKNOWN', (e as Error).message);
  // "Please log in with the broker" is guidance, not a failure: leave the status alone.
  if (be.code !== 'OAUTH_REQUIRED' && be.code !== 'TOTP_REQUIRED') {
    const status = be.kind === 'AUTH' ? 'EXPIRED' : 'ERROR';
    await db.brokerAccount.update({ where: { id: account.id }, data: { connectionStatus: status, connectionMessage: be.message.slice(0, 300) } });
  }
  await audit(db, { userId: actorUserId ?? account.userId, action: 'account.connect_failed', entityType: 'broker_account', entityId: account.id, metadata: { kind: be.kind, code: be.code } });
  return { ok: false, error: be };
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
