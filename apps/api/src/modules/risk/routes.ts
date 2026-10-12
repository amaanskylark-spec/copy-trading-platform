import { Router } from 'express';
import { killSwitchSchema, riskSettingsSchema } from '@ct/shared';
import { audit, notify, setKillSwitch } from '@ct/engine';
import type { ApiDeps } from '../../deps.js';
import { ah, HttpError, parse } from '../../middleware/errors.js';
import { uid } from '../../middleware/auth.js';
import { verifyPassword } from '../auth/routes.js';

const num = (d: unknown) => (d == null ? null : Number(d));

export function riskRoutes(deps: ApiDeps) {
  const r = Router();
  const { db } = deps;

  r.get(
    '/risk-settings',
    ah(async (req, res) => {
      const rows = await db.riskSetting.findMany({
        where: { userId: uid(req) },
        include: { configuration: { select: { id: true, name: true, deletedAt: true } }, group: { select: { id: true, name: true, deletedAt: true } } },
      });
      res.json({
        data: rows
          .filter((r) => !(r.configuration?.deletedAt || r.group?.deletedAt))
          .map((r) => ({
            id: r.id,
            configurationId: r.configurationId,
            configurationName: r.configuration?.name ?? null,
            groupId: r.groupId,
            groupName: r.group?.name ?? null,
            maxOrderQuantity: r.maxOrderQuantity,
            maxDailyLoss: num(r.maxDailyLoss),
            maxOpenExposure: num(r.maxOpenExposure),
            maxOrderValue: num(r.maxOrderValue),
            allowedExchanges: r.allowedExchanges,
            enabled: r.enabled,
            updatedAt: r.updatedAt,
          })),
      });
    }),
  );

  r.put(
    '/risk-settings',
    ah(async (req, res) => {
      const userId = uid(req);
      const body = parse(riskSettingsSchema, req.body);
      if (body.configurationId) {
        const c = await db.copyConfiguration.findFirst({ where: { id: body.configurationId, userId, deletedAt: null } });
        if (!c) throw new HttpError(404, 'NOT_FOUND', 'Configuration not found');
      } else {
        const g = await db.copyGroup.findFirst({ where: { id: body.groupId, userId, deletedAt: null } });
        if (!g) throw new HttpError(404, 'NOT_FOUND', 'Group not found');
      }
      const { configurationId, groupId, ...values } = body;
      const where = configurationId ? { configurationId } : { groupId: groupId! };
      const existing = await db.riskSetting.findFirst({ where });
      const row = existing
        ? await db.riskSetting.update({ where: { id: existing.id }, data: values })
        : await db.riskSetting.create({ data: { userId, configurationId: configurationId ?? null, groupId: groupId ?? null, ...values } });
      await audit(db, { userId, action: 'risk_settings.updated', entityType: configurationId ? 'copy_configuration' : 'copy_group', entityId: configurationId ?? groupId, metadata: { before: existing ?? null, after: values } });
      await notify(db, userId, 'risk.updated', {});
      res.json({ data: { ...row, maxDailyLoss: num(row.maxDailyLoss), maxOpenExposure: num(row.maxOpenExposure), maxOrderValue: num(row.maxOrderValue) } });
    }),
  );

  r.get(
    '/trading/controls',
    ah(async (req, res) => {
      const c = await db.tradingControl.findUnique({ where: { userId: uid(req) } });
      res.json({ data: { killSwitchActive: !!c?.killSwitchActive, killSwitchReason: c?.killSwitchReason ?? null, killSwitchAt: c?.killSwitchAt ?? null } });
    }),
  );

  /**
   * Activating: immediate, no re-auth (safety actions must be frictionless).
   * Releasing: requires the account password. Releasing does NOT resume any configuration.
   */
  r.post(
    '/trading/kill-switch',
    ah(async (req, res) => {
      const userId = uid(req);
      const body = parse(killSwitchSchema, req.body);
      if (!body.active && !(await verifyPassword(deps, userId, body.password))) {
        throw new HttpError(401, 'REAUTH_REQUIRED', 'Enter your password to release the kill switch');
      }
      const out = await setKillSwitch(db, userId, body.active, body.reason);
      res.json({ data: { killSwitchActive: out.control.killSwitchActive, killSwitchReason: out.control.killSwitchReason, killSwitchAt: out.control.killSwitchAt, pausedConfigurations: out.pausedConfigurations } });
    }),
  );

  return r;
}
