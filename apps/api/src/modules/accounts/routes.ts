import { Router } from 'express';
import type { Request } from 'express';
import {
  BROKER_INFO,
  brokerCallbackPath,
  credentialProblems,
  createAccountSchema,
  maskClientCode,
  placeholderDisplayName,
  reconnectAccountSchema,
  updateAccountSchema,
  type BrokerName,
} from '@ct/shared';
import { audit, connectAccount, decryptCredentials, encryptCredentials, notify, startBrokerOAuth } from '@ct/engine';
import { BrokerError } from '@ct/broker-adapter';
import type { BrokerAccount } from '@ct/database';
import type { ApiConfig } from '../../config.js';
import type { ApiDeps } from '../../deps.js';
import { ah, HttpError, notFound, parse } from '../../middleware/errors.js';
import { uid } from '../../middleware/auth.js';

/** Public account shape. Never includes credentials, tokens or the full client code. */
export function presentAccount(a: BrokerAccount & { _count?: { memberships: number } }) {
  return {
    id: a.id,
    broker: a.broker,
    accountRole: a.accountRole,
    clientCodeMasked: maskClientCode(a.clientCode),
    displayName: a.displayName,
    /** USER = typed by the user (never overwritten); BROKER = follows the broker profile name. */
    displayNameSource: a.displayNameSource,
    brokerProfileName: a.brokerProfileName,
    authType: BROKER_INFO[a.broker].authType,
    connectionStatus: a.connectionStatus,
    connectionMessage: a.connectionMessage,
    copyEnabled: a.copyEnabled,
    automationEligible: a.automationEligible,
    blocked: a.blocked,
    blockedReason: a.blockedReason,
    quantityModeOverride: a.quantityModeOverride,
    multiplierOverride: a.multiplierOverride != null ? Number(a.multiplierOverride) : null,
    fixedQuantityOverride: a.fixedQuantityOverride,
    maxOrderQuantity: a.maxOrderQuantity,
    maxOpenExposure: a.maxOpenExposure != null ? Number(a.maxOpenExposure) : null,
    maxDailyLoss: a.maxDailyLoss != null ? Number(a.maxDailyLoss) : null,
    hasCredentials: !!a.encryptedCredentials,
    lastSuccessfulSyncAt: a.lastSuccessfulSyncAt,
    groupCount: a._count?.memberships ?? undefined,
    copyEligible: a.accountRole === 'CHILD' && a.copyEnabled && !a.blocked && a.connectionStatus === 'CONNECTED',
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}

/** Origin the user's browser sees (for broker redirect URLs). */
export function publicBaseUrl(cfg: ApiConfig, req: Request): string {
  if (cfg.PUBLIC_BASE_URL) return cfg.PUBLIC_BASE_URL;
  const proto = String(req.headers['x-forwarded-proto'] ?? req.protocol).split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] ?? req.get('host') ?? 'localhost').split(',')[0].trim();
  return `${proto}://${host}`;
}

export function redirectUriFor(cfg: ApiConfig, req: Request, broker: BrokerName) {
  return publicBaseUrl(cfg, req) + brokerCallbackPath(broker);
}

export function accountRoutes(deps: ApiDeps) {
  const r = Router();
  const { db, ecfg, brokers } = deps;

  async function owned(userId: string, id: string) {
    const a = await db.brokerAccount.findFirst({ where: { id, userId, deletedAt: null } });
    if (!a) throw notFound('Account');
    return a;
  }

  /** Non-secret broker setup info: the redirect URLs to register on Zerodha/Upstox/Fyers apps. */
  r.get(
    '/broker-auth-info',
    ah(async (req, res) => {
      const oauth = (Object.keys(BROKER_INFO) as BrokerName[]).filter((b) => BROKER_INFO[b].authType === 'OAUTH');
      res.json({
        data: {
          publicBaseUrl: publicBaseUrl(deps.cfg, req),
          publicBaseUrlConfigured: !!deps.cfg.PUBLIC_BASE_URL,
          redirectUris: Object.fromEntries(oauth.map((b) => [b, redirectUriFor(deps.cfg, req, b)])),
        },
      });
    }),
  );

  r.get(
    '/',
    ah(async (req, res) => {
      const rows = await db.brokerAccount.findMany({
        where: { userId: uid(req), deletedAt: null },
        include: { _count: { select: { memberships: { where: { group: { deletedAt: null } } } } } },
        orderBy: [{ accountRole: 'asc' }, { displayName: 'asc' }],
      });
      res.json({ data: rows.map(presentAccount) });
    }),
  );

  r.post(
    '/',
    ah(async (req, res) => {
      const userId = uid(req);
      const body = parse(createAccountSchema, req.body);
      const clientCode = body.clientCode.toUpperCase();
      const dup = await db.brokerAccount.findFirst({ where: { userId, broker: body.broker, clientCode, deletedAt: null } });
      if (dup) throw new HttpError(409, 'ACCOUNT_EXISTS', 'This broker account is already connected');
      const encryptedCredentials = body.broker !== 'PAPER' && body.credentials ? encryptCredentials(body.credentials, ecfg) : null;
      // Re-adding a previously removed account restores the row (keeps history linked).
      const prev = await db.brokerAccount.findFirst({ where: { userId, broker: body.broker, clientCode } });
      // No name typed → follow the broker profile name (filled in on the first successful connect).
      const data = {
        accountRole: body.accountRole,
        displayName: body.displayName ?? placeholderDisplayName(body.broker, maskClientCode(clientCode)),
        displayNameSource: body.displayName ? ('USER' as const) : ('BROKER' as const),
        brokerProfileName: null,
        automationEligible: body.accountRole === 'CHILD' ? body.automationEligible : false,
        encryptedCredentials,
        connectionStatus: body.broker === 'PAPER' ? ('CONNECTED' as const) : ('NOT_VERIFIED' as const),
        lastSuccessfulSyncAt: body.broker === 'PAPER' ? new Date() : null,
        deletedAt: null,
      };
      const account = prev
        ? await db.brokerAccount.update({ where: { id: prev.id }, data })
        : await db.brokerAccount.create({ data: { userId, broker: body.broker, clientCode, ...data } });
      await audit(db, { userId, action: 'account.created', entityType: 'broker_account', entityId: account.id, metadata: { broker: body.broker, role: body.accountRole, clientCode: maskClientCode(clientCode) } });
      await notify(db, userId, 'account.updated', { accountId: account.id });
      res.status(201).json({ data: presentAccount(account) });
    }),
  );

  r.patch(
    '/:id',
    ah(async (req, res) => {
      const userId = uid(req);
      const a = await owned(userId, req.params.id);
      const body = parse(updateAccountSchema, req.body);
      if (body.automationEligible && a.accountRole !== 'CHILD') throw new HttpError(422, 'NOT_CHILD', 'Only child accounts can be automation-eligible');
      // Fields left blank keep their stored value (merge), then the result is validated as a whole.
      let mergedCredentials: Record<string, string | undefined> | undefined;
      if (body.credentials) {
        const stored = a.encryptedCredentials ? (({ clientCode: _c, ...rest }) => rest)(decryptCredentials(a, ecfg)) : {};
        mergedCredentials = { ...stored, ...Object.fromEntries(Object.entries(body.credentials).filter(([, v]) => v != null && v !== '')) };
      }
      if (mergedCredentials) {
        const problems = credentialProblems(a.broker, mergedCredentials);
        if (problems.length) throw new HttpError(a.broker === 'PAPER' ? 422 : 400, a.broker === 'PAPER' ? 'NO_CREDENTIALS' : 'VALIDATION_ERROR', problems.join('; '), { credentials: problems });
      }
      const { credentials, useBrokerName, displayName, ...rest } = body;
      const nameData = displayName
        ? { displayName, displayNameSource: 'USER' as const }
        : useBrokerName
          ? { displayName: a.brokerProfileName ?? placeholderDisplayName(a.broker, maskClientCode(a.clientCode)), displayNameSource: 'BROKER' as const }
          : {};
      const updated = await db.brokerAccount.update({
        where: { id: a.id },
        data: {
          ...rest,
          ...nameData,
          ...(credentials && mergedCredentials ? { encryptedCredentials: encryptCredentials(mergedCredentials as typeof credentials, ecfg), connectionStatus: 'NOT_VERIFIED' } : {}),
        },
      });
      // Changing credentials invalidates the stored session.
      if (credentials) await db.brokerSession.deleteMany({ where: { accountId: a.id } });
      await audit(db, { userId, action: 'account.updated', entityType: 'broker_account', entityId: a.id, metadata: { ...rest, ...(displayName ? { displayName } : {}), ...(useBrokerName ? { displayNameSource: 'BROKER' } : {}), credentialsChanged: !!credentials } });
      await notify(db, userId, 'account.updated', { accountId: a.id });
      res.json({ data: presentAccount(updated) });
    }),
  );

  const connect = ah(async (req, res) => {
    const userId = uid(req);
    const a = await owned(userId, req.params.id);
    const body = parse(reconnectAccountSchema, req.body ?? {});
    if (a.broker !== 'PAPER' && !a.encryptedCredentials) throw new HttpError(422, 'NO_CREDENTIALS', `Add your ${BROKER_INFO[a.broker].shortLabel} API credentials first`);
    const result = await connectAccount(db, brokers, ecfg, a, { totp: body.totp, actorUserId: userId });
    const fresh = await db.brokerAccount.findUniqueOrThrow({ where: { id: a.id } });
    if (!result.ok) {
      const code = result.error.code;
      if (code === 'TOTP_REQUIRED') throw new HttpError(422, 'TOTP_REQUIRED', result.error.message, { account: presentAccount(fresh) });
      if (code === 'OAUTH_REQUIRED') throw new HttpError(409, 'OAUTH_REQUIRED', result.error.message, { account: presentAccount(fresh) });
      throw new HttpError(502, 'BROKER_CONNECT_FAILED', result.error.message, { account: presentAccount(fresh) });
    }
    res.json({ data: presentAccount(fresh) });
  });
  r.post('/:id/verify', connect);
  r.post('/:id/reconnect', connect);

  /** Start a browser login (Zerodha / Upstox / Fyers). Returns the broker URL to open. */
  r.post(
    '/:id/oauth/start',
    ah(async (req, res) => {
      const userId = uid(req);
      const a = await owned(userId, req.params.id);
      if (BROKER_INFO[a.broker].authType !== 'OAUTH') throw new HttpError(422, 'NOT_OAUTH_BROKER', `${BROKER_INFO[a.broker].shortLabel} does not use browser login`);
      if (!a.encryptedCredentials) throw new HttpError(422, 'NO_CREDENTIALS', 'Add the API key and secret first');
      // Fail early with a clear message if stored credentials are incomplete.
      const problems = credentialProblems(a.broker, (({ clientCode: _c, ...c }) => c)(decryptCredentials(a, ecfg)));
      if (problems.length) throw new HttpError(422, 'NO_CREDENTIALS', problems.join('; '));
      const redirectUri = redirectUriFor(deps.cfg, req, a.broker);
      try {
        const { url, expiresAt } = await startBrokerOAuth(db, brokers, ecfg, a, redirectUri);
        await audit(db, { userId, action: 'account.oauth_started', entityType: 'broker_account', entityId: a.id, metadata: { broker: a.broker } });
        res.json({ data: { url, redirectUri, expiresAt } });
      } catch (e) {
        if (e instanceof BrokerError) throw new HttpError(422, e.code ?? 'OAUTH_START_FAILED', e.message);
        throw e;
      }
    }),
  );

  r.post(
    '/:id/disconnect',
    ah(async (req, res) => {
      const userId = uid(req);
      const a = await owned(userId, req.params.id);
      await db.$transaction([
        db.brokerSession.deleteMany({ where: { accountId: a.id } }),
        db.brokerAccount.update({ where: { id: a.id }, data: { connectionStatus: 'DISCONNECTED', connectionMessage: 'Disconnected by user' } }),
      ]);
      await audit(db, { userId, action: 'account.disconnected', entityType: 'broker_account', entityId: a.id });
      await notify(db, userId, 'account.updated', { accountId: a.id });
      res.json({ data: presentAccount(await db.brokerAccount.findUniqueOrThrow({ where: { id: a.id } })) });
    }),
  );

  /** Soft delete: credentials & sessions are wiped; orders/tasks history is preserved. */
  r.delete(
    '/:id',
    ah(async (req, res) => {
      const userId = uid(req);
      const a = await owned(userId, req.params.id);
      const asMaster = await db.copyConfiguration.findMany({ where: { userId, masterAccountId: a.id, deletedAt: null }, select: { id: true, name: true, enabled: true }, orderBy: { createdAt: 'asc' } });
      if (asMaster.length) {
        const names = asMaster.map((c) => `“${c.name}”`).join(', ');
        throw new HttpError(
          409,
          'ACCOUNT_IN_USE',
          `This account is the master of ${asMaster.length === 1 ? 'the copy configuration' : `${asMaster.length} copy configurations`} ${names}. A configuration's master cannot be changed — pause and delete ${asMaster.length === 1 ? 'that configuration' : 'those configurations'} first, then delete the account.`,
          { configurations: asMaster },
        );
      }
      const liveSel = await db.copyConfiguration.findMany({ where: { userId, enabled: true, deletedAt: null, accounts: { some: { childAccountId: a.id } } }, select: { id: true, name: true, enabled: true }, orderBy: { createdAt: 'asc' } });
      if (liveSel.length) {
        throw new HttpError(409, 'PAUSE_REQUIRED', `This account is selected in an active configuration (${liveSel.map((c) => `“${c.name}”`).join(', ')}). Pause it first.`, { configurations: liveSel });
      }
      await db.$transaction([
        db.brokerSession.deleteMany({ where: { accountId: a.id } }),
        db.copyGroupMember.deleteMany({ where: { childAccountId: a.id } }),
        db.copyConfigurationAccount.deleteMany({ where: { childAccountId: a.id } }),
        db.brokerAccount.update({ where: { id: a.id }, data: { deletedAt: new Date(), encryptedCredentials: null, connectionStatus: 'DISCONNECTED', copyEnabled: false } }),
      ]);
      await audit(db, { userId, action: 'account.deleted', entityType: 'broker_account', entityId: a.id });
      await notify(db, userId, 'account.updated', { accountId: a.id });
      res.json({ data: { ok: true } });
    }),
  );

  return r;
}
