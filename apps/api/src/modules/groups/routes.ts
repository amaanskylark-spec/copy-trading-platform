import { Router } from 'express';
import { addMembersSchema, createGroupSchema, maskClientCode, updateGroupSchema, updateMemberSchema } from '@ct/shared';
import { audit, notify } from '@ct/engine';
import type { Prisma, PrismaClient, Tx } from '@ct/database';
import type { ApiDeps } from '../../deps.js';
import { ah, HttpError, notFound, parse } from '../../middleware/errors.js';
import { uid } from '../../middleware/auth.js';

const memberInclude = { childAccount: true } as const;

function presentGroup(g: Prisma.CopyGroupGetPayload<{ include: { members: { include: typeof memberInclude }; masterAccount: true } }>, activeConfigs: Array<{ id: string; name: string }> = []) {
  const members = g.members.filter((m) => !m.childAccount.deletedAt);
  return {
    id: g.id,
    name: g.name,
    description: g.description,
    enabled: g.enabled,
    masterAccountId: g.masterAccountId,
    masterAccountName: g.masterAccount?.displayName ?? null,
    defaultQuantityMode: g.defaultQuantityMode,
    defaultMultiplier: Number(g.defaultMultiplier),
    defaultFixedQuantity: g.defaultFixedQuantity,
    maxOrderQuantity: g.maxOrderQuantity,
    maxOpenExposure: g.maxOpenExposure != null ? Number(g.maxOpenExposure) : null,
    allowedExchanges: g.allowedExchanges,
    allowedProductTypes: g.allowedProductTypes,
    priority: g.priority,
    memberCount: members.length,
    eligibleMemberCount: members.filter((m) => m.enabled && m.childAccount.copyEnabled && !m.childAccount.blocked && m.childAccount.connectionStatus === 'CONNECTED').length,
    members: members.map((m) => ({
      id: m.id,
      accountId: m.childAccountId,
      displayName: m.childAccount.displayName,
      clientCodeMasked: maskClientCode(m.childAccount.clientCode),
      broker: m.childAccount.broker,
      connectionStatus: m.childAccount.connectionStatus,
      accountCopyEnabled: m.childAccount.copyEnabled,
      accountBlocked: m.childAccount.blocked,
      enabled: m.enabled,
      quantityModeOverride: m.quantityModeOverride,
      multiplierOverride: m.multiplierOverride != null ? Number(m.multiplierOverride) : null,
      fixedQuantityOverride: m.fixedQuantityOverride,
      maxQuantityOverride: m.maxQuantityOverride,
    })),
    activeConfigurations: activeConfigs,
    createdAt: g.createdAt,
    updatedAt: g.updatedAt,
  };
}

async function activeConfigsUsing(db: PrismaClient | Tx, groupId: string) {
  const rows = await db.copyConfigurationGroup.findMany({
    where: { groupId, configuration: { enabled: true, deletedAt: null } },
    include: { configuration: { select: { id: true, name: true } } },
  });
  return [...new Map(rows.map((r) => [r.configuration.id, r.configuration])).values()];
}

export function groupRoutes(deps: ApiDeps) {
  const r = Router();
  const { db } = deps;

  async function load(userId: string, id: string) {
    const g = await db.copyGroup.findFirst({ where: { id, userId, deletedAt: null }, include: { members: { include: memberInclude, orderBy: { createdAt: 'asc' } }, masterAccount: true } });
    if (!g) throw notFound('Group');
    return g;
  }

  /** Validates that every account belongs to the user, is a CHILD and is not the group's master. */
  async function validateMembers(userId: string, accountIds: string[], masterAccountId: string | null | undefined) {
    if (!accountIds.length) return;
    const accounts = await db.brokerAccount.findMany({ where: { id: { in: accountIds }, deletedAt: null } });
    if (accounts.length !== new Set(accountIds).size || accounts.some((a) => a.userId !== userId)) {
      // Same response for "missing" and "someone else's" — no cross-user enumeration.
      throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'One or more accounts were not found');
    }
    const master = accounts.find((a) => a.id === masterAccountId);
    if (master) throw new HttpError(422, 'MASTER_AS_CHILD', `${master.displayName} is this group's master account and cannot also be a child`);
    const nonChild = accounts.find((a) => a.accountRole !== 'CHILD');
    if (nonChild) throw new HttpError(422, 'NOT_A_CHILD_ACCOUNT', `${nonChild.displayName} is a master account and cannot be a group member`);
  }

  async function validateMaster(userId: string, masterAccountId: string | null | undefined) {
    if (!masterAccountId) return;
    const m = await db.brokerAccount.findFirst({ where: { id: masterAccountId, userId, deletedAt: null } });
    if (!m) throw new HttpError(404, 'ACCOUNT_NOT_FOUND', 'Master account not found');
    if (m.accountRole !== 'MASTER') throw new HttpError(422, 'NOT_MASTER', 'Selected master is not a master account');
  }

  r.get(
    '/',
    ah(async (req, res) => {
      const userId = uid(req);
      const q = String(req.query.search ?? '').trim();
      const status = String(req.query.status ?? '');
      const groups = await db.copyGroup.findMany({
        where: {
          userId,
          deletedAt: null,
          ...(q ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { description: { contains: q, mode: 'insensitive' } }] } : {}),
          ...(status === 'enabled' ? { enabled: true } : status === 'disabled' ? { enabled: false } : {}),
        },
        include: { members: { include: memberInclude }, masterAccount: true },
        orderBy: [{ priority: 'asc' }, { name: 'asc' }],
      });
      const out = [];
      for (const g of groups) out.push(presentGroup(g, await activeConfigsUsing(db, g.id)));
      res.json({ data: out });
    }),
  );

  r.post(
    '/',
    ah(async (req, res) => {
      const userId = uid(req);
      const body = parse(createGroupSchema, req.body);
      await validateMaster(userId, body.masterAccountId);
      await validateMembers(userId, body.memberAccountIds, body.masterAccountId);
      const nameTaken = await db.copyGroup.findFirst({ where: { userId, deletedAt: null, name: { equals: body.name, mode: 'insensitive' } } });
      if (nameTaken) throw new HttpError(409, 'GROUP_NAME_TAKEN', 'A group with this name already exists');
      const { memberAccountIds, ...settings } = body;
      const g = await db.$transaction(async (tx) => {
        const created = await tx.copyGroup.create({
          data: { ...settings, userId, members: { create: [...new Set(memberAccountIds)].map((id) => ({ childAccountId: id })) } },
        });
        await audit(tx, { userId, action: 'group.created', entityType: 'copy_group', entityId: created.id, metadata: { name: created.name, members: memberAccountIds } });
        return created;
      });
      await notify(db, userId, 'group.updated', { groupId: g.id });
      res.status(201).json({ data: presentGroup(await load(userId, g.id)) });
    }),
  );

  r.get(
    '/:id',
    ah(async (req, res) => {
      const userId = uid(req);
      const g = await load(userId, req.params.id);
      const configs = await db.copyConfigurationGroup.findMany({ where: { groupId: g.id, configuration: { deletedAt: null } }, include: { configuration: { select: { id: true, name: true, enabled: true, tradingMode: true } } } });
      const recentTasks = await db.copyTask.findMany({
        where: { resolution: { path: ['primaryGroupId'], equals: g.id } },
        include: { childAccount: { select: { displayName: true } }, mapping: { include: { childOrder: true } } },
        orderBy: { createdAt: 'desc' },
        take: 25,
      });
      const activity = await db.auditLog.findMany({ where: { userId, entityType: 'copy_group', entityId: g.id }, orderBy: { createdAt: 'desc' }, take: 50 });
      res.json({
        data: {
          ...presentGroup(g, await activeConfigsUsing(db, g.id)),
          configurations: configs.map((c) => ({ ...c.configuration, scope: c.scope })),
          recentTasks: recentTasks.map((t) => ({
            id: t.id,
            account: t.childAccount.displayName,
            action: t.action,
            status: t.status,
            symbol: (t.request as { symbol?: string }).symbol ?? t.mapping?.childOrder.symbol ?? null,
            side: (t.request as { side?: string }).side ?? null,
            quantity: t.requestedQuantity,
            filled: t.filledQuantity,
            error: t.lastErrorMessage,
            createdAt: t.createdAt,
          })),
          activity: activity.map((a) => ({ id: a.id, action: a.action, metadata: a.sanitizedMetadata, createdAt: a.createdAt })),
        },
      });
    }),
  );

  r.patch(
    '/:id',
    ah(async (req, res) => {
      const userId = uid(req);
      const g = await load(userId, req.params.id);
      const body = parse(updateGroupSchema, req.body);
      if (body.masterAccountId !== undefined) {
        await validateMaster(userId, body.masterAccountId);
        if (body.masterAccountId && g.members.some((m) => m.childAccountId === body.masterAccountId)) {
          throw new HttpError(422, 'MASTER_AS_CHILD', 'That account is a member of this group and cannot be its master');
        }
      }
      if (body.name && body.name.toLowerCase() !== g.name.toLowerCase()) {
        const taken = await db.copyGroup.findFirst({ where: { userId, deletedAt: null, name: { equals: body.name, mode: 'insensitive' }, NOT: { id: g.id } } });
        if (taken) throw new HttpError(409, 'GROUP_NAME_TAKEN', 'A group with this name already exists');
      }
      const mode = body.defaultQuantityMode ?? g.defaultQuantityMode;
      const fixed = body.defaultFixedQuantity !== undefined ? body.defaultFixedQuantity : g.defaultFixedQuantity;
      if (mode === 'FIXED' && !fixed) throw new HttpError(400, 'VALIDATION_ERROR', 'Default fixed quantity is required when quantity mode is FIXED');
      await db.$transaction(async (tx) => {
        await tx.copyGroup.update({ where: { id: g.id }, data: body });
        await audit(tx, { userId, action: 'group.updated', entityType: 'copy_group', entityId: g.id, metadata: { changes: body } });
      });
      await notify(db, userId, 'group.updated', { groupId: g.id });
      res.json({ data: presentGroup(await load(userId, g.id), await activeConfigsUsing(db, g.id)) });
    }),
  );

  const setEnabled = (enabled: boolean) =>
    ah(async (req, res) => {
      const userId = uid(req);
      const g = await load(userId, req.params.id);
      await db.$transaction(async (tx) => {
        await tx.copyGroup.update({ where: { id: g.id }, data: { enabled } });
        // Disabling blocks NEW copy tasks from this group. Existing orders/positions are untouched.
        await audit(tx, { userId, action: enabled ? 'group.enabled' : 'group.disabled', entityType: 'copy_group', entityId: g.id, metadata: { name: g.name } });
      });
      await notify(db, userId, 'group.updated', { groupId: g.id });
      res.json({ data: presentGroup(await load(userId, g.id), await activeConfigsUsing(db, g.id)) });
    });
  r.post('/:id/enable', setEnabled(true));
  r.post('/:id/disable', setEnabled(false));

  /** Soft delete: broker accounts, orders and historical task references are preserved. */
  r.delete(
    '/:id',
    ah(async (req, res) => {
      const userId = uid(req);
      const g = await load(userId, req.params.id);
      const live = await activeConfigsUsing(db, g.id);
      if (live.length) throw new HttpError(409, 'PAUSE_REQUIRED', `Group is used by active configuration(s): ${live.map((c) => c.name).join(', ')}. Pause them first.`);
      await db.$transaction(async (tx) => {
        await tx.copyConfigurationGroup.deleteMany({ where: { groupId: g.id } });
        await tx.riskSetting.deleteMany({ where: { groupId: g.id } });
        await tx.copyGroup.update({ where: { id: g.id }, data: { deletedAt: new Date(), enabled: false } });
        await audit(tx, { userId, action: 'group.deleted', entityType: 'copy_group', entityId: g.id, metadata: { name: g.name, members: g.members.map((m) => m.childAccountId) } });
      });
      await notify(db, userId, 'group.updated', { groupId: g.id });
      res.json({ data: { ok: true } });
    }),
  );

  r.post(
    '/:id/members',
    ah(async (req, res) => {
      const userId = uid(req);
      const g = await load(userId, req.params.id);
      const body = parse(addMembersSchema, req.body);
      await validateMembers(userId, body.accountIds, g.masterAccountId);
      const existing = new Set(g.members.map((m) => m.childAccountId));
      const toAdd = [...new Set(body.accountIds)].filter((id) => !existing.has(id));
      await db.$transaction(async (tx) => {
        if (toAdd.length) await tx.copyGroupMember.createMany({ data: toAdd.map((id) => ({ groupId: g.id, childAccountId: id })) });
        await audit(tx, { userId, action: 'group.members_added', entityType: 'copy_group', entityId: g.id, metadata: { added: toAdd, alreadyMembers: body.accountIds.filter((id) => existing.has(id)) } });
      });
      await notify(db, userId, 'group.updated', { groupId: g.id });
      res.status(201).json({ data: presentGroup(await load(userId, g.id), await activeConfigsUsing(db, g.id)) });
    }),
  );

  r.patch(
    '/:id/members/:memberId',
    ah(async (req, res) => {
      const userId = uid(req);
      const g = await load(userId, req.params.id);
      const m = g.members.find((x) => x.id === req.params.memberId);
      if (!m) throw notFound('Member');
      const body = parse(updateMemberSchema, req.body);
      const mode = body.quantityModeOverride !== undefined ? body.quantityModeOverride : m.quantityModeOverride;
      const fixed = body.fixedQuantityOverride !== undefined ? body.fixedQuantityOverride : m.fixedQuantityOverride;
      const mult = body.multiplierOverride !== undefined ? body.multiplierOverride : m.multiplierOverride;
      if (mode === 'FIXED' && !fixed) throw new HttpError(400, 'VALIDATION_ERROR', 'Fixed quantity override is required for FIXED mode');
      if (mode === 'MULTIPLIER' && mult == null) throw new HttpError(400, 'VALIDATION_ERROR', 'Multiplier override is required for MULTIPLIER mode');
      await db.$transaction(async (tx) => {
        await tx.copyGroupMember.update({ where: { id: m.id }, data: body });
        await audit(tx, { userId, action: 'group.member_updated', entityType: 'copy_group', entityId: g.id, metadata: { memberId: m.id, accountId: m.childAccountId, changes: body } });
      });
      await notify(db, userId, 'group.updated', { groupId: g.id });
      res.json({ data: presentGroup(await load(userId, g.id), await activeConfigsUsing(db, g.id)) });
    }),
  );

  r.delete(
    '/:id/members/:memberId',
    ah(async (req, res) => {
      const userId = uid(req);
      const g = await load(userId, req.params.id);
      const m = g.members.find((x) => x.id === req.params.memberId);
      if (!m) throw notFound('Member');
      await db.$transaction(async (tx) => {
        await tx.copyGroupMember.delete({ where: { id: m.id } });
        await audit(tx, { userId, action: 'group.member_removed', entityType: 'copy_group', entityId: g.id, metadata: { accountId: m.childAccountId, displayName: m.childAccount.displayName } });
      });
      await notify(db, userId, 'group.updated', { groupId: g.id });
      res.json({ data: presentGroup(await load(userId, g.id), await activeConfigsUsing(db, g.id)) });
    }),
  );

  return r;
}
