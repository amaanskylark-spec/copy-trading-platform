import { assertTransition, isTerminal, type TaskStatus } from '@ct/shared';
import type { CopyTask, Db, Prisma } from '@ct/database';

export class ConcurrentModificationError extends Error {
  constructor(taskId: string, expected: TaskStatus) {
    super(`Task ${taskId} is no longer in status ${expected}`);
    this.name = 'ConcurrentModificationError';
  }
}

/**
 * Compare-and-set task transition. Validates the state machine, updates only if the task is
 * still in `from` (optimistic concurrency) and appends a task_transitions audit row.
 */
export async function transitionTask(
  db: Db,
  task: Pick<CopyTask, 'id' | 'status'>,
  to: TaskStatus,
  opts: { reason?: string; metadata?: Record<string, unknown>; data?: Prisma.CopyTaskUncheckedUpdateManyInput; leaseOwner?: string } = {},
): Promise<void> {
  const from = task.status as TaskStatus;
  assertTransition(from, to);
  const data: Prisma.CopyTaskUncheckedUpdateManyInput = { ...opts.data, status: to };
  if (isTerminal(to)) {
    data.completedAt = new Date();
    data.leaseOwner = null;
    data.leaseUntil = null;
  }
  const where: Prisma.CopyTaskWhereInput = { id: task.id, status: from };
  if (opts.leaseOwner) where.leaseOwner = opts.leaseOwner;
  const res = await db.copyTask.updateMany({ where, data });
  if (res.count !== 1) throw new ConcurrentModificationError(task.id, from);
  await db.taskTransition.create({
    data: { taskId: task.id, fromStatus: from, toStatus: to, reason: opts.reason ?? null, metadata: opts.metadata as Prisma.InputJsonValue | undefined },
  });
  (task as { status: TaskStatus }).status = to;
}
