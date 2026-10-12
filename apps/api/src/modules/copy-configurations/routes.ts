import { Router } from 'express';
import {
  activateSchema,
  createConfigurationSchema,
  maskClientCode,
  pauseSchema,
  previewRecipientsSchema,
  selectedAccountsSchema,
  selectedGroupsSchema,
  setModeSchema,
  updateConfigurationSchema,
} from '@ct/shared';
import {
  activateConfiguration,
  audit,
  notify,
  pauseConfiguration,
  resolveRecipients,
  setSelection,
  setTradingMode,
} from '@ct/engine';
import type { Prisma } from '@ct/database';
import type { ApiDeps } from '../../deps.js';
import { ah, HttpError, notFound, parse } from '../../middleware/errors.js';
import { uid } from '../../middleware/auth.js';
import { verifyPassword } from '../auth/routes.js';

const include = {
  masterAccount: true,
  groups: { include: { group: { select: { id: true, name: true, enabled: true, deletedAt: true } } } },
  accounts: { include: { childAccount: { select: { id: true, displayName: true, clientCode: true, connectionStatus: true, deletedAt: true } } } },
} as const;

type ConfigWithRels = Prisma.CopyConfigurationGetPayload<{ include: typeof include }>;

export function presentConfig(c: ConfigWithRels) {
  return {
    id: c.id,
    name: c.name,
    tradingMode: c.tradingMode,
    recipientScope: c.recipientScope,
    executionMode: c.executionMode,
    enabled: c.enabled,
    copyTrigger: c.copyTrigger,
    marketOrderPolicy: c.marketOrderPolicy,
    limitPriceBufferPct: Number(c.limitPriceBufferPct),
    copyModifications: c.copyModifications,
    copyCancellations: c.copyCancellations,
    autoResumeOnRestart: c.autoResumeOnRestart,
    version: c.version,
    activatedAt: c.activatedAt,
    pausedAt: c.pausedAt,
    pausedReason: c.pausedReason,
    masterAccount: { id: c.masterAccount.id, displayName: c.masterAccount.displayName, clientCodeMasked: maskClientCode(c.masterAccount.clientCode), broker: c.masterAccount.broker, connectionStatus: c.masterAccount.connectionStatus },
    selections: {
      AUTOMATION: {
        groups: c.groups.filter((g) => g.scope === 'AUTOMATION' && !g.group.deletedAt).map((g) => ({ id: g.group.id, name: g.group.name, enabled: g.group.enabled })),
        accounts: c.accounts.filter((a) => a.scope === 'AUTOMATION' && a.selected && !a.childAccount.deletedAt).map((a) => ({ id: a.childAccount.id, displayName: a.childAccount.displayName, connectionStatus: a.childAccount.connectionStatus })),
      },
      MANUAL: {
        groups: c.groups.filter((g) => g.scope === 'MANUAL' && !g.group.deletedAt).map((g) => ({ id: g.group.id, name: g.group.name, enabled: g.group.enabled })),
        accounts: c.accounts.filter((a) => a.scope === 'MANUAL' && a.selected && !a.childAccount.deletedAt).map((a) => ({ id: a.childAccount.id, displayName: a.childAccount.displayName, connectionStatus: a.childAccount.connectionStatus })),
      },
    },
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

export function configurationRoutes(deps: ApiDeps) {
  const r = Router();
  const { db, ecfg } = deps;

  async function load(userId: string, id: string) {
    const c = await db.copyConfiguration.findFirst({ where: { id, userId, deletedAt: null }, include });
    if (!c) throw notFound('Configuration');
    return c;
  }

  r.get(
    '/',
    ah(async (req, res) => {
      const rows = await db.copyConfiguration.findMany({ where: { userId: uid(req), deletedAt: null }, include, orderBy: { createdAt: 'asc' } });
      res.json({ data: rows.map(presentConfig) });
    }),
  );

  r.post(
    '/',
    ah(async (req, res) => {
      const userId = uid(req);
      const body = parse(createConfigurationSchema, req.body);
      const master = await db.brokerAccount.findFirst({ where: { id: body.masterAccountId, userId, deletedAt: null } });
      if (!master) throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Master account not found');
      if (master.accountRole !== 'MASTER') throw new HttpError(422, 'NOT_MASTER', 'Selected account is not a master account');
      const taken = await db.copyConfiguration.findFirst({ where: { userId, deletedAt: null, name: { equals: body.name, mode: 'insensitive' } } });
      if (taken) throw new HttpError(409, 'NAME_TAKEN', 'A configuration with this name already exists');
      const c = await db.copyConfiguration.create({
        data: {
          userId,
          name: body.name,
          masterAccountId: master.id,
          tradingMode: body.tradingMode,
          recipientScope: body.tradingMode === 'MANUAL' ? 'SELECTED' : body.recipientScope,
          copyTrigger: body.copyTrigger,
          marketOrderPolicy: body.marketOrderPolicy,
          limitPriceBufferPct: body.limitPriceBufferPct,
          copyModifications: body.copyModifications,
          copyCancellations: body.copyCancellations,
          // Always created PAUSED and in PAPER mode. Activation is a separate, confirmed action.
          enabled: false,
          executionMode: 'PAPER',
        },
      });
      await audit(db, { userId, action: 'configuration.created', entityType: 'copy_configuration', entityId: c.id, metadata: { name: c.name, tradingMode: c.tradingMode } });
      res.status(201).json({ data: presentConfig(await load(userId, c.id)) });
    }),
  );

  r.get(
    '/:id',
    ah(async (req, res) => {
      res.json({ data: presentConfig(await load(uid(req), req.params.id)) });
    }),
  );

  r.patch(
    '/:id',
    ah(async (req, res) => {
      const userId = uid(req);
      const c = await load(userId, req.params.id);
      const { expectedVersion, ...body } = parse(updateConfigurationSchema, req.body);
      if (c.version !== expectedVersion) throw new HttpError(409, 'VERSION_CONFLICT', 'The configuration changed since you loaded it', { currentVersion: c.version });
      if (body.autoResumeOnRestart && c.executionMode === 'LIVE' && !req.body?.confirmAutoResume) {
        throw new HttpError(400, 'CONFIRM_REQUIRED', 'Set confirmAutoResume=true to allow a LIVE configuration to resume automatically after restarts');
      }
      const res2 = await db.copyConfiguration.updateMany({ where: { id: c.id, version: expectedVersion }, data: { ...body, version: { increment: 1 } } });
      if (res2.count !== 1) throw new HttpError(409, 'VERSION_CONFLICT', 'The configuration changed since you loaded it');
      await audit(db, { userId, action: 'configuration.updated', entityType: 'copy_configuration', entityId: c.id, metadata: { changes: body } });
      await notify(db, userId, 'configuration.updated', { id: c.id });
      res.json({ data: presentConfig(await load(userId, c.id)) });
    }),
  );

  r.delete(
    '/:id',
    ah(async (req, res) => {
      const userId = uid(req);
      const c = await load(userId, req.params.id);
      if (c.enabled) throw new HttpError(409, 'PAUSE_REQUIRED', 'Pause the configuration before deleting it');
      await db.copyConfiguration.update({ where: { id: c.id }, data: { deletedAt: new Date(), version: { increment: 1 } } });
      await audit(db, { userId, action: 'configuration.deleted', entityType: 'copy_configuration', entityId: c.id, metadata: { name: c.name } });
      res.json({ data: { ok: true } });
    }),
  );

  r.post(
    '/:id/preview-recipients',
    ah(async (req, res) => {
      const userId = uid(req);
      const body = parse(previewRecipientsSchema, req.body ?? {});
      const preview = await resolveRecipients(db, userId, req.params.id, {
        tradingMode: body.tradingMode,
        recipientScope: body.recipientScope,
        executionMode: body.executionMode,
        order: body.sampleOrder
          ? { symbol: body.sampleOrder.symbol, exchange: body.sampleOrder.exchange, quantity: body.sampleOrder.quantity, lotSize: body.sampleOrder.lotSize, price: body.sampleOrder.price ?? null, productType: body.sampleOrder.productType, side: 'BUY' }
          : null,
      });
      res.json({ data: preview });
    }),
  );

  r.post(
    '/:id/set-mode',
    ah(async (req, res) => {
      const userId = uid(req);
      const body = parse(setModeSchema, req.body);
      const out = await setTradingMode(db, userId, req.params.id, body);
      res.json({ data: { configuration: presentConfig(await load(userId, out.configuration.id)), preview: out.preview } });
    }),
  );

  r.post(
    '/:id/activate',
    ah(async (req, res) => {
      const userId = uid(req);
      const body = parse(activateSchema, req.body);
      const passwordVerified = body.executionMode === 'LIVE' ? await verifyPassword(deps, userId, body.password) : true;
      const out = await activateConfiguration(db, ecfg, userId, req.params.id, {
        expectedVersion: body.expectedVersion,
        recipientHash: body.recipientHash,
        executionMode: body.executionMode,
        passwordVerified,
        confirmationPhrase: body.confirmationPhrase,
      });
      res.json({ data: { configuration: presentConfig(await load(userId, out.configuration.id)), preview: out.preview } });
    }),
  );

  r.post(
    '/:id/pause',
    ah(async (req, res) => {
      const userId = uid(req);
      const body = parse(pauseSchema, req.body ?? {});
      await pauseConfiguration(db, userId, req.params.id, body.reason ?? 'USER_PAUSED');
      res.json({ data: presentConfig(await load(userId, req.params.id)) });
    }),
  );

  r.put(
    '/:id/selected-accounts',
    ah(async (req, res) => {
      const userId = uid(req);
      const body = parse(selectedAccountsSchema, req.body);
      await setSelection(db, userId, req.params.id, { scope: body.scope, expectedVersion: body.expectedVersion, accountIds: body.accountIds });
      res.json({ data: presentConfig(await load(userId, req.params.id)) });
    }),
  );

  r.put(
    '/:id/selected-groups',
    ah(async (req, res) => {
      const userId = uid(req);
      const body = parse(selectedGroupsSchema, req.body);
      await setSelection(db, userId, req.params.id, { scope: body.scope, expectedVersion: body.expectedVersion, groupIds: body.groupIds });
      res.json({ data: presentConfig(await load(userId, req.params.id)) });
    }),
  );

  return r;
}
