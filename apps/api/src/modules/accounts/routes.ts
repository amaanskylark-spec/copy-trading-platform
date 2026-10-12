import { Router } from 'express';
import { createAccountSchema, maskClientCode, reconnectAccountSchema, updateAccountSchema } from '@ct/shared';
import { audit, connectAccount, encryptCredentials, notify } from '@ct/engine';
import type { BrokerAccount } from '@ct/database';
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

export function accountRoutes(deps: ApiDeps) {
  const r = Router();
  const { db, ecfg, brokers } = deps;

  async function owned(userId: string, id: string) {
    const a = await db.brokerAccount.findFirst({ where: { id, userId, deletedAt: null } });
    if (!a) throw notFound('Account');
    return a;
  }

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
      const encryptedCredentials = body.broker === 'ANGEL_ONE' && body.credentials ? encryptCredentials(body.credentials, ecfg) : null;
      // Re-adding a previously removed account restores the row (keeps history linked).
      const prev = await db.brokerAccount.findFirst({ where: { userId, broker: body.broker, clientCode } });
      const data = {
        accountRole: body.accountRole,
        displayName: body.displayName,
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
      if (body.credentials && a.broker !== 'ANGEL_ONE') throw new HttpError(422, 'NO_CREDENTIALS', 'Paper accounts do not use credentials');
      const { credentials, ...rest } = body;
      const updated = await db.brokerAccount.update({
        where: { id: a.id },
        data: {
          ...rest,
          ...(credentials ? { encryptedCredentials: encryptCredentials(credentials, ecfg), connectionStatus: 'NOT_VERIFIED' } : {}),
        },
      });
      await audit(db, { userId, action: 'account.updated', entityType: 'broker_account', entityId: a.id, metadata: { ...rest, credentialsChanged: !!credentials } });
      await notify(db, userId, 'account.updated', { accountId: a.id });
      res.json({ data: presentAccount(updated) });
    }),
  );

  const connect = ah(async (req, res) => {
    const userId = uid(req);
    const a = await owned(userId, req.params.id);
    const body = parse(reconnectAccountSchema, req.body ?? {});
    if (a.broker === 'ANGEL_ONE' && !a.encryptedCredentials) throw new HttpError(422, 'NO_CREDENTIALS', 'Add SmartAPI credentials first');
    const result = await connectAccount(db, brokers, ecfg, a, { totp: body.totp, actorUserId: userId });
    const fresh = await db.brokerAccount.findUniqueOrThrow({ where: { id: a.id } });
    if (!result.ok) {
      throw new HttpError(result.error.code === 'TOTP_REQUIRED' ? 422 : 502, result.error.code === 'TOTP_REQUIRED' ? 'TOTP_REQUIRED' : 'BROKER_CONNECT_FAILED', result.error.message, { account: presentAccount(fresh) });
    }
    res.json({ data: presentAccount(fresh) });
  });
  r.post('/:id/verify', connect);
  r.post('/:id/reconnect', connect);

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
      const usedAsMaster = await db.copyConfiguration.count({ where: { masterAccountId: a.id, deletedAt: null } });
      if (usedAsMaster) throw new HttpError(409, 'ACCOUNT_IN_USE', 'This account is the master of a copy configuration. Delete or re-point that configuration first.');
      const liveSel = await db.copyConfigurationAccount.count({ where: { childAccountId: a.id, configuration: { enabled: true, deletedAt: null } } });
      if (liveSel) throw new HttpError(409, 'PAUSE_REQUIRED', 'This account is selected in an active configuration. Pause it first.');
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
