import { sanitize } from '@ct/shared';
import type { Db, Prisma } from '@ct/database';

export const REALTIME_CHANNEL = 'ct_realtime';

/**
 * Publish a small realtime message via Postgres NOTIFY. When called inside a transaction the
 * notification is delivered only on commit, so the dashboard never sees uncommitted state.
 * The API process LISTENs and forwards to Socket.IO rooms. Clients always re-fetch
 * authoritative state from the REST API; these messages are only hints.
 */
export async function notify(db: Db, userId: string, kind: string, data: Record<string, unknown> = {}): Promise<void> {
  const payload = JSON.stringify({ userId, kind, data, at: new Date().toISOString() });
  if (payload.length > 7500) return; // NOTIFY payload limit is 8000 bytes
  await db.$executeRaw`SELECT pg_notify(${REALTIME_CHANNEL}, ${payload})`;
}

export interface AuditInput {
  userId?: string | null;
  actor?: 'user' | 'worker' | 'system';
  action: string;
  entityType: string;
  entityId?: string | null;
  metadata?: Record<string, unknown>;
}

export async function audit(db: Db, a: AuditInput): Promise<void> {
  await db.auditLog.create({
    data: {
      userId: a.userId ?? null,
      actor: a.actor ?? 'user',
      action: a.action,
      entityType: a.entityType,
      entityId: a.entityId ?? null,
      sanitizedMetadata: a.metadata ? (sanitize(a.metadata) as Prisma.InputJsonValue) : undefined,
    },
  });
}

/** Create an alert unless an identical unacknowledged alert was raised within `dedupeMinutes`. */
export async function raiseAlert(
  db: Db,
  a: { userId: string; severity: 'INFO' | 'WARNING' | 'CRITICAL'; code: string; message: string; entityType?: string; entityId?: string; dedupeMinutes?: number },
): Promise<void> {
  const since = new Date(Date.now() - (a.dedupeMinutes ?? 10) * 60_000);
  const existing = await db.alert.findFirst({
    where: { userId: a.userId, code: a.code, entityId: a.entityId ?? null, acknowledgedAt: null, createdAt: { gte: since } },
    select: { id: true },
  });
  if (existing) return;
  await db.alert.create({
    data: { userId: a.userId, severity: a.severity, code: a.code, message: a.message, entityType: a.entityType, entityId: a.entityId },
  });
  await notify(db, a.userId, 'alert', { code: a.code, severity: a.severity });
}
