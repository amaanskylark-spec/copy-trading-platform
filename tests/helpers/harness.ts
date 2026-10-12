/**
 * Test harness: builds isolated worlds (user + paper accounts + groups + configurations) in the
 * TEST database and drives the real engine loops deterministically (no timers, no threads).
 * Everything uses the PAPER broker; no test can reach a real broker.
 */
import { randomUUID } from 'node:crypto';
import { getPrisma, type BrokerAccount, type CopyConfiguration, type PrismaClient } from '@ct/database';
import {
  activateConfiguration,
  createBrokerRegistry,
  createLogger,
  loadEngineConfig,
  MasterWatcher,
  processPendingEvents,
  reconcileUnknownTasks,
  recoverExpiredLeases,
  resolveRecipients,
  runExecutorOnce,
  setSelection,
  simulateMasterOrder,
  syncOpenChildOrders,
  type EngineConfig,
  type ExecDeps,
} from '@ct/engine';
import type { PaperBrokerAdapter } from '@ct/broker-adapter';
import { simulateMasterOrderSchema } from '@ct/shared';

export const db: PrismaClient = getPrisma();

export async function resetDb() {
  const rows = await db.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename <> '_prisma_migrations'`;
  if (rows.length) await db.$executeRawUnsafe(`TRUNCATE ${rows.map((r) => `"${r.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
}

export interface Engine extends ExecDeps {
  watcher: MasterWatcher;
  paper: PaperBrokerAdapter;
}

export function makeEngine(overrides: Partial<Record<keyof EngineConfig, unknown>> = {}, workerId = `test-worker-${randomUUID().slice(0, 4)}`): Engine {
  const cfg = loadEngineConfig({
    PAPER_AUTO_FILL_MS: 0, // child orders fill on the next order-book read unless a fault says otherwise
    PAPER_MASTER_POLL_MS: 100,
    UNKNOWN_RECONCILE_GRACE_SECONDS: 5,
    WORKER_LEASE_SECONDS: 5,
    MAX_TASK_ATTEMPTS: 3,
    LIVE_TRADING_ALLOWED: false,
    ...overrides,
  });
  const brokers = createBrokerRegistry(cfg, db);
  const deps: ExecDeps = { db, cfg, brokers, log: createLogger('test'), workerId };
  return { ...deps, watcher: new MasterWatcher(deps), paper: brokers.paper };
}

/** One deterministic pass of every worker loop, repeated `rounds` times. */
export async function pump(e: Engine, rounds = 3) {
  for (let i = 0; i < rounds; i++) {
    await e.watcher.pollOnce(true);
    await processPendingEvents(e, 100);
    await runExecutorOnce(e, 100);
    await recoverExpiredLeases(e);
    await reconcileUnknownTasks(e);
    await syncOpenChildOrders(e, 0);
  }
}

/** Ingestion + event processing only (no broker submission). */
export async function ingestOnly(e: Engine) {
  await e.watcher.pollOnce(true);
  await processPendingEvents(e, 100);
}

// ─── World builders ───

export async function makeUser(label = 'user') {
  return db.user.create({
    data: { email: `${label}-${randomUUID().slice(0, 8)}@test.local`, passwordHash: 'not-used', displayName: label, tradingControl: { create: {} } },
  });
}

export async function makeAccount(
  userId: string,
  role: 'MASTER' | 'CHILD',
  opts: Partial<Pick<BrokerAccount, 'displayName' | 'automationEligible' | 'connectionStatus' | 'copyEnabled' | 'maxOrderQuantity' | 'quantityModeOverride' | 'fixedQuantityOverride' | 'blocked'>> & { multiplierOverride?: number; maxOpenExposure?: number; maxDailyLoss?: number } = {},
) {
  const code = `T${randomUUID().replace(/-/g, '').slice(0, 9).toUpperCase()}`;
  return db.brokerAccount.create({
    data: {
      userId,
      broker: 'PAPER',
      clientCode: code,
      displayName: opts.displayName ?? `${role} ${code}`,
      accountRole: role,
      connectionStatus: opts.connectionStatus ?? 'CONNECTED',
      automationEligible: opts.automationEligible ?? role === 'CHILD',
      copyEnabled: opts.copyEnabled ?? true,
      blocked: opts.blocked ?? false,
      maxOrderQuantity: opts.maxOrderQuantity ?? null,
      quantityModeOverride: opts.quantityModeOverride ?? null,
      multiplierOverride: opts.multiplierOverride ?? null,
      fixedQuantityOverride: opts.fixedQuantityOverride ?? null,
      maxOpenExposure: opts.maxOpenExposure ?? null,
      maxDailyLoss: opts.maxDailyLoss ?? null,
    },
  });
}

export async function makeChildren(userId: string, n: number, opts: Parameters<typeof makeAccount>[2] = {}) {
  const out: BrokerAccount[] = [];
  for (let i = 0; i < n; i++) out.push(await makeAccount(userId, 'CHILD', { displayName: `Child ${i + 1}`, ...opts }));
  return out;
}

export async function makeGroup(
  userId: string,
  name: string,
  members: Array<string | { id: string; enabled?: boolean; multiplierOverride?: number; quantityModeOverride?: 'MULTIPLIER' | 'FIXED'; fixedQuantityOverride?: number }>,
  settings: { enabled?: boolean; defaultMultiplier?: number; defaultQuantityMode?: 'MULTIPLIER' | 'FIXED'; defaultFixedQuantity?: number; priority?: number; maxOrderQuantity?: number } = {},
) {
  return db.copyGroup.create({
    data: {
      userId,
      name,
      enabled: settings.enabled ?? true,
      defaultMultiplier: settings.defaultMultiplier ?? 1,
      defaultQuantityMode: settings.defaultQuantityMode ?? 'MULTIPLIER',
      defaultFixedQuantity: settings.defaultFixedQuantity ?? null,
      priority: settings.priority ?? 100,
      maxOrderQuantity: settings.maxOrderQuantity ?? null,
      members: {
        create: members.map((m) =>
          typeof m === 'string'
            ? { childAccountId: m }
            : { childAccountId: m.id, enabled: m.enabled ?? true, multiplierOverride: m.multiplierOverride ?? null, quantityModeOverride: m.quantityModeOverride ?? null, fixedQuantityOverride: m.fixedQuantityOverride ?? null },
        ),
      },
    },
  });
}

export interface ConfigSpec {
  name?: string;
  tradingMode?: 'AUTOMATE' | 'MANUAL';
  recipientScope?: 'ALL_ENABLED' | 'SELECTED';
  automationGroups?: string[];
  automationAccounts?: string[];
  manualGroups?: string[];
  manualAccounts?: string[];
  activate?: boolean;
  copyTrigger?: 'ON_MASTER_ACCEPTED' | 'ON_MASTER_FILLED';
}

/** Creates a configuration through the same safety-critical service functions the API uses. */
export async function makeConfig(e: Engine, userId: string, masterId: string, spec: ConfigSpec = {}): Promise<CopyConfiguration> {
  const tradingMode = spec.tradingMode ?? 'AUTOMATE';
  let c = await db.copyConfiguration.create({
    data: {
      userId,
      name: spec.name ?? `Config ${randomUUID().slice(0, 6)}`,
      masterAccountId: masterId,
      tradingMode,
      recipientScope: tradingMode === 'MANUAL' ? 'SELECTED' : (spec.recipientScope ?? 'SELECTED'),
      copyTrigger: spec.copyTrigger ?? 'ON_MASTER_ACCEPTED',
    },
  });
  const sel = async (scope: 'AUTOMATION' | 'MANUAL', groupIds?: string[], accountIds?: string[]) => {
    if (!groupIds && !accountIds) return;
    const out = await setSelection(db, userId, c.id, { scope, expectedVersion: c.version, groupIds, accountIds });
    c = out;
  };
  await sel('AUTOMATION', spec.automationGroups, spec.automationAccounts);
  await sel('MANUAL', spec.manualGroups, spec.manualAccounts);
  if (spec.activate !== false) c = await activate(e, userId, c.id);
  return c;
}

export async function activate(e: Engine, userId: string, configId: string) {
  const c = await db.copyConfiguration.findUniqueOrThrow({ where: { id: configId } });
  const preview = await resolveRecipients(db, userId, configId);
  const out = await activateConfiguration(db, e.cfg, userId, configId, {
    expectedVersion: c.version,
    recipientHash: preview.recipientHash,
    executionMode: 'PAPER',
    passwordVerified: false,
  });
  return out.configuration;
}

export async function masterOrder(e: Engine, userId: string, masterId: string, input: Record<string, unknown> = {}) {
  const parsed = simulateMasterOrderSchema.parse({ masterAccountId: masterId, symbol: 'SBIN-EQ', side: 'BUY', orderType: 'LIMIT', price: 800, quantity: 10, ...input });
  return simulateMasterOrder(db, e.brokers, userId, parsed);
}

export async function tasksFor(configurationId: string, where: Record<string, unknown> = {}) {
  return db.copyTask.findMany({
    where: { event: { configurationId }, ...where },
    include: { childAccount: true, event: true, transitions: { orderBy: { createdAt: 'asc' } } },
    orderBy: { createdAt: 'asc' },
  });
}

export const byAccount = <T extends { childAccountId: string }>(tasks: T[], accountId: string) => tasks.filter((t) => t.childAccountId === accountId);

export async function ageTask(taskId: string, seconds: number) {
  await db.$executeRaw`UPDATE copy_tasks SET submitted_at = now() - make_interval(secs => ${seconds}), updated_at = now() - make_interval(secs => ${seconds}) WHERE id = ${taskId}::uuid`;
}
