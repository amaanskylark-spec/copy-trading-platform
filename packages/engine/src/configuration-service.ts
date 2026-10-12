/**
 * Safety-critical configuration operations. Each runs in one transaction that takes
 * SELECT … FOR UPDATE on the configuration row, so it is atomic with respect to event
 * processing (which takes FOR SHARE on the same row).
 */
import { LIVE_CONFIRMATION_PHRASE, type RecipientPreview, type RecipientScope, type TradingMode } from '@ct/shared';
import type { CopyConfiguration, PrismaClient, Tx } from '@ct/database';
import type { EngineConfig } from './config.js';
import { audit, notify } from './observability.js';
import { NotFoundError, resolveRecipients } from './recipient-resolution.js';

export class DomainError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
    this.name = 'DomainError';
  }
}

async function lockConfig(tx: Tx, userId: string, id: string): Promise<CopyConfiguration> {
  await tx.$queryRaw`SELECT id FROM copy_configurations WHERE id = ${id}::uuid FOR UPDATE`;
  const c = await tx.copyConfiguration.findFirst({ where: { id, userId, deletedAt: null } });
  if (!c) throw new NotFoundError('Configuration');
  return c;
}

function checkVersion(c: CopyConfiguration, expected: number) {
  if (c.version !== expected) {
    throw new DomainError(409, 'VERSION_CONFLICT', 'The configuration changed since you loaded it. Reload and review the preview again.', { currentVersion: c.version });
  }
}

function checkHash(preview: RecipientPreview, hash: string) {
  if (preview.recipientHash !== hash) {
    throw new DomainError(409, 'RECIPIENTS_CHANGED', 'Effective recipients changed since your preview. Review the new preview and confirm again.', { preview });
  }
}

export async function setTradingMode(
  db: PrismaClient,
  userId: string,
  id: string,
  input: { tradingMode: TradingMode; recipientScope?: RecipientScope; expectedVersion: number; recipientHash: string },
) {
  return db.$transaction(async (tx) => {
    const c = await lockConfig(tx, userId, id);
    checkVersion(c, input.expectedVersion);
    const scope: RecipientScope = input.tradingMode === 'MANUAL' ? 'SELECTED' : (input.recipientScope ?? c.recipientScope);
    const preview = await resolveRecipients(tx, userId, id, { tradingMode: input.tradingMode, recipientScope: scope });
    checkHash(preview, input.recipientHash);
    const updated = await tx.copyConfiguration.update({
      where: { id },
      data: { tradingMode: input.tradingMode, recipientScope: scope, version: { increment: 1 } },
    });
    await audit(tx, {
      userId,
      action: 'configuration.mode_changed',
      entityType: 'copy_configuration',
      entityId: id,
      metadata: {
        from: { tradingMode: c.tradingMode, recipientScope: c.recipientScope, version: c.version },
        to: { tradingMode: updated.tradingMode, recipientScope: updated.recipientScope, version: updated.version },
        enabled: c.enabled,
        eligibleRecipients: preview.recipients.filter((r) => r.eligible).map((r) => r.accountId),
      },
    });
    await notify(tx, userId, 'configuration.updated', { id, version: updated.version });
    return { configuration: updated, preview: { ...preview, configVersion: updated.version } };
  });
}

export async function activateConfiguration(
  db: PrismaClient,
  cfg: EngineConfig,
  userId: string,
  id: string,
  input: { expectedVersion: number; recipientHash: string; executionMode: 'PAPER' | 'LIVE'; passwordVerified: boolean; confirmationPhrase?: string },
) {
  return db.$transaction(async (tx) => {
    const c = await lockConfig(tx, userId, id);
    checkVersion(c, input.expectedVersion);
    const control = await tx.tradingControl.findUnique({ where: { userId } });
    if (control?.killSwitchActive) throw new DomainError(409, 'KILL_SWITCH_ACTIVE', 'Release the global kill switch before activating.');

    if (input.executionMode === 'LIVE') {
      if (!cfg.LIVE_TRADING_ALLOWED) throw new DomainError(403, 'LIVE_DISABLED_BY_SERVER', 'Live trading is disabled on this server (LIVE_TRADING_ALLOWED=false).');
      if (!input.passwordVerified) throw new DomainError(401, 'REAUTH_REQUIRED', 'Re-enter your password to enable live trading.');
      if (input.confirmationPhrase !== LIVE_CONFIRMATION_PHRASE) throw new DomainError(400, 'CONFIRMATION_PHRASE', `Type "${LIVE_CONFIRMATION_PHRASE}" to confirm live trading.`);
      const master = await tx.brokerAccount.findUniqueOrThrow({ where: { id: c.masterAccountId } });
      if (master.broker === 'PAPER') throw new DomainError(422, 'PAPER_MASTER', 'A paper master account cannot drive live trading.');
    }
    // Preview with the execution mode that will be active (LIVE excludes paper accounts).
    if (c.executionMode !== input.executionMode) {
      // Entering LIVE clears auto-resume: it must be re-confirmed while LIVE (PATCH with confirmAutoResume),
      // so a flag set on a PAPER configuration can never carry live trading through a restart unconfirmed.
      await tx.copyConfiguration.update({
        where: { id },
        data: { executionMode: input.executionMode, ...(input.executionMode === 'LIVE' ? { autoResumeOnRestart: false } : {}) },
      });
    }
    const preview = await resolveRecipients(tx, userId, id);
    checkHash(preview, input.recipientHash);
    if (preview.eligibleCount === 0) throw new DomainError(422, 'NO_ELIGIBLE_RECIPIENTS', 'There are no eligible recipients to copy to.', { preview });

    const updated = await tx.copyConfiguration.update({
      where: { id },
      data: { enabled: true, activatedAt: new Date(), activatedBy: userId, pausedAt: null, pausedReason: null, version: { increment: 1 } },
    });
    await audit(tx, {
      userId,
      action: input.executionMode === 'LIVE' ? 'configuration.activated_live' : 'configuration.activated_paper',
      entityType: 'copy_configuration',
      entityId: id,
      metadata: {
        tradingMode: updated.tradingMode,
        recipientScope: updated.recipientScope,
        executionMode: updated.executionMode,
        version: updated.version,
        eligibleRecipients: preview.recipients.filter((r) => r.eligible).map((r) => ({ id: r.accountId, name: r.displayName })),
      },
    });
    await notify(tx, userId, 'configuration.updated', { id, version: updated.version, enabled: true });
    return { configuration: updated, preview: { ...preview, configVersion: updated.version, configEnabled: true } };
  });
}

export async function pauseConfiguration(db: PrismaClient, userId: string, id: string, reason = 'USER_PAUSED', actor: 'user' | 'system' | 'worker' = 'user') {
  return db.$transaction(async (tx) => {
    const c = await lockConfig(tx, userId, id);
    if (!c.enabled) return { configuration: c, alreadyPaused: true };
    const updated = await tx.copyConfiguration.update({
      where: { id },
      data: { enabled: false, pausedAt: new Date(), pausedReason: reason, version: { increment: 1 } },
    });
    await audit(tx, { userId, actor, action: 'configuration.paused', entityType: 'copy_configuration', entityId: id, metadata: { reason, version: updated.version } });
    await notify(tx, userId, 'configuration.updated', { id, version: updated.version, enabled: false });
    return { configuration: updated, alreadyPaused: false };
  });
}

/** Replace the selected accounts or groups for one selection scope. */
export async function setSelection(
  db: PrismaClient,
  userId: string,
  id: string,
  input: { scope: 'AUTOMATION' | 'MANUAL'; expectedVersion: number; accountIds?: string[]; groupIds?: string[] },
) {
  return db.$transaction(async (tx) => {
    const c = await lockConfig(tx, userId, id);
    checkVersion(c, input.expectedVersion);
    const activeScope = c.tradingMode === 'MANUAL' ? 'MANUAL' : c.recipientScope === 'SELECTED' ? 'AUTOMATION' : null;
    if (c.enabled && activeScope === input.scope) {
      throw new DomainError(409, 'PAUSE_REQUIRED', 'This selection is live. Pause the configuration, change the selection, review the preview and re-activate.');
    }
    if (input.accountIds) {
      const ids = [...new Set(input.accountIds)];
      const accounts = await tx.brokerAccount.findMany({ where: { id: { in: ids }, userId, deletedAt: null } });
      if (accounts.length !== ids.length) throw new DomainError(404, 'ACCOUNT_NOT_FOUND', 'One or more accounts were not found.');
      const bad = accounts.find((a) => a.accountRole !== 'CHILD' || a.id === c.masterAccountId);
      if (bad) throw new DomainError(422, 'INVALID_CHILD', `${bad.displayName} is not a child account of this configuration.`);
      const before = await tx.copyConfigurationAccount.findMany({ where: { configurationId: id, scope: input.scope }, select: { childAccountId: true } });
      await tx.copyConfigurationAccount.deleteMany({ where: { configurationId: id, scope: input.scope } });
      if (ids.length) await tx.copyConfigurationAccount.createMany({ data: ids.map((a) => ({ configurationId: id, childAccountId: a, scope: input.scope, selected: true })) });
      await audit(tx, { userId, action: 'configuration.selected_accounts_changed', entityType: 'copy_configuration', entityId: id, metadata: { scope: input.scope, before: before.map((b) => b.childAccountId), after: ids } });
    }
    if (input.groupIds) {
      const ids = [...new Set(input.groupIds)];
      const groups = await tx.copyGroup.findMany({ where: { id: { in: ids }, userId, deletedAt: null } });
      if (groups.length !== ids.length) throw new DomainError(404, 'GROUP_NOT_FOUND', 'One or more groups were not found.');
      const before = await tx.copyConfigurationGroup.findMany({ where: { configurationId: id, scope: input.scope }, select: { groupId: true } });
      await tx.copyConfigurationGroup.deleteMany({ where: { configurationId: id, scope: input.scope } });
      if (ids.length) await tx.copyConfigurationGroup.createMany({ data: ids.map((g) => ({ configurationId: id, groupId: g, scope: input.scope })) });
      await audit(tx, { userId, action: 'configuration.selected_groups_changed', entityType: 'copy_configuration', entityId: id, metadata: { scope: input.scope, before: before.map((b) => b.groupId), after: ids } });
    }
    const updated = await tx.copyConfiguration.update({ where: { id }, data: { version: { increment: 1 } } });
    await notify(tx, userId, 'configuration.updated', { id, version: updated.version });
    return updated;
  });
}

/**
 * Global kill switch. Activation blocks new copy tasks immediately (event processor and executor
 * both check it) AND pauses every enabled configuration, so releasing the switch never silently
 * resumes copying. It does NOT cancel open orders or close positions.
 */
export async function setKillSwitch(db: PrismaClient, userId: string, active: boolean, reason?: string) {
  return db.$transaction(async (tx) => {
    const control = await tx.tradingControl.upsert({
      where: { userId },
      create: { userId, killSwitchActive: active, killSwitchReason: reason ?? null, killSwitchAt: new Date() },
      update: { killSwitchActive: active, killSwitchReason: reason ?? null, killSwitchAt: new Date() },
    });
    let paused = 0;
    if (active) {
      const enabled = await tx.copyConfiguration.findMany({ where: { userId, enabled: true, deletedAt: null }, select: { id: true } });
      for (const c of enabled) {
        await tx.$queryRaw`SELECT id FROM copy_configurations WHERE id = ${c.id}::uuid FOR UPDATE`;
        await tx.copyConfiguration.update({ where: { id: c.id }, data: { enabled: false, pausedAt: new Date(), pausedReason: 'KILL_SWITCH', version: { increment: 1 } } });
        paused++;
      }
    }
    await audit(tx, { userId, action: active ? 'kill_switch.activated' : 'kill_switch.released', entityType: 'trading_control', entityId: control.id, metadata: { reason, pausedConfigurations: paused } });
    await notify(tx, userId, 'kill_switch', { active });
    return { control, pausedConfigurations: paused };
  });
}

/** Called on worker start: LIVE configurations do not resume automatically unless explicitly configured. */
export async function pauseLiveConfigurationsOnRestart(db: PrismaClient): Promise<number> {
  const live = await db.copyConfiguration.findMany({ where: { enabled: true, executionMode: 'LIVE', autoResumeOnRestart: false, deletedAt: null } });
  for (const c of live) {
    await pauseConfiguration(db, c.userId, c.id, 'WORKER_RESTART', 'system');
    await db.alert.create({
      data: { userId: c.userId, severity: 'CRITICAL', code: 'LIVE_PAUSED_ON_RESTART', message: `Live configuration "${c.name}" was paused because the worker restarted. Review and re-activate it explicitly.`, entityType: 'copy_configuration', entityId: c.id },
    });
  }
  return live.length;
}
