/**
 * Always-on copy-trading worker. Runs independently of any browser session.
 *
 * Loops:
 *   ingestion       master order books / streams → master_order_updates → copy_events
 *   events          copy_events → copy_tasks         (transactional, FOR UPDATE SKIP LOCKED)
 *   execution       copy_tasks → broker              (leases, SUBMITTING committed before call)
 *   reconciliation  UNKNOWN / open orders ↔ broker order books
 *   recovery        expired leases → UNKNOWN, stale-task alerts
 *   risk-snapshots  broker positions → daily_risk_snapshots (daily-loss limit input)
 *   heartbeat       worker_heartbeats (API readiness + dashboard)
 *
 * Only ONE worker instance runs ingestion at a time (Postgres advisory lock); any number may
 * run execution safely thanks to SKIP LOCKED + leases + unique constraints.
 */
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { getPrisma, disconnectPrisma } from '@ct/database';
import {
  createBrokerRegistry,
  createLogger,
  loadEngineConfig,
  MasterWatcher,
  pauseLiveConfigurationsOnRestart,
  processPendingEvents,
  raiseStaleTaskAlerts,
  reconcileUnknownTasks,
  recoverExpiredLeases,
  runExecutorOnce,
  snapshotDailyRisk,
  syncOpenChildOrders,
  type ExecDeps,
} from '@ct/engine';

const log = createLogger('worker');
const INGESTION_LOCK_KEY = 872_341_001; // arbitrary constant for pg_advisory_lock

async function main() {
  const cfg = loadEngineConfig();
  const db = getPrisma();
  await db.$queryRaw`SELECT 1`;
  const workerId = cfg.WORKER_ID || `${os.hostname()}-${process.pid}-${randomUUID().slice(0, 6)}`;
  const brokers = createBrokerRegistry(cfg, db);
  const deps: ExecDeps = { db, cfg, brokers, log, workerId };
  const startedAt = new Date();
  log.info('worker starting', { workerId, liveTradingAllowed: cfg.LIVE_TRADING_ALLOWED });

  // ── Startup recovery ──
  const paused = await pauseLiveConfigurationsOnRestart(db);
  if (paused) log.warn(`paused ${paused} LIVE configuration(s) on restart (autoResumeOnRestart=false)`);
  const recovered = await recoverExpiredLeases(deps);
  if (recovered) log.warn(`moved ${recovered} orphaned SUBMITTING task(s) to UNKNOWN for reconciliation`);

  // ── Leader election for ingestion (session-level advisory lock on a dedicated connection) ──
  const lockClient = new pg.Client({ connectionString: cfg.DATABASE_URL.replace(/\?schema=[^&]+/, '') });
  await lockClient.connect();
  let isIngestionLeader = false;
  const tryLead = async () => {
    if (isIngestionLeader) return;
    const r = await lockClient.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [INGESTION_LOCK_KEY]);
    isIngestionLeader = !!r.rows[0]?.ok;
    if (isIngestionLeader) log.info('acquired ingestion leadership');
  };
  await tryLead();

  const watcher = new MasterWatcher(deps);
  let stopping = false;
  let wake: () => void = () => undefined;
  const stopped = new Promise<void>((r) => (wake = r));
  /** Sleep that ends early when shutdown starts. */
  const nap = (ms: number) => Promise.race([sleep(ms), stopped]);
  const loops: Promise<void>[] = [];
  const stats = { events: 0, tasks: 0, reconciled: 0, errors: 0 };

  const loop = (name: string, intervalMs: number, fn: () => Promise<unknown>) => {
    loops.push(
      (async () => {
        while (!stopping) {
          const t0 = Date.now();
          try {
            await fn();
          } catch (e) {
            stats.errors++;
            const msg = (e as Error).message;
            // Database outages are survivable: log and keep looping; state is in Postgres.
            log.error(`${name} loop error`, { err: msg });
            await nap(Math.min(5000, intervalMs * 10));
          }
          const wait = intervalMs - (Date.now() - t0);
          if (wait > 0) await nap(wait);
        }
      })(),
    );
  };

  loop('ingestion', Math.min(cfg.PAPER_MASTER_POLL_MS, cfg.ANGEL_MASTER_POLL_MS), async () => {
    await tryLead();
    if (isIngestionLeader) await watcher.pollOnce();
  });
  loop('events', cfg.WORKER_POLL_MS, async () => {
    stats.events += await processPendingEvents({ db, cfg }, 25);
  });
  loop('execution', cfg.WORKER_POLL_MS, async () => {
    stats.tasks += await runExecutorOnce(deps, 10);
  });
  loop('reconciliation', 1000, async () => {
    await recoverExpiredLeases(deps);
    stats.reconciled += await reconcileUnknownTasks(deps);
    await syncOpenChildOrders(deps);
  });
  loop('alerts', 15_000, () => raiseStaleTaskAlerts(deps));
  loop('risk-snapshots', cfg.RISK_SNAPSHOT_SECONDS * 1000, async () => {
    await snapshotDailyRisk(deps);
  });
  loop('heartbeat', cfg.WORKER_HEARTBEAT_SECONDS * 1000, async () => {
    await db.workerHeartbeat.upsert({
      where: { workerId },
      create: { workerId, hostname: os.hostname(), pid: process.pid, startedAt, lastSeen: new Date(), info: { leader: isIngestionLeader, ...stats } },
      update: { lastSeen: new Date(), info: { leader: isIngestionLeader, ...stats } },
    });
  });

  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    wake();
    log.info(`received ${sig}; draining loops (in-flight broker calls finish, leases protect the rest)`);
    watcher.close();
    await Promise.race([Promise.all(loops), sleep(15_000)]);
    await lockClient.end().catch(() => undefined);
    await db.workerHeartbeat.delete({ where: { workerId } }).catch(() => undefined);
    await disconnectPrisma();
    log.info('worker stopped');
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

main().catch((e) => {
  log.error('worker failed to start', { err: (e as Error).message });
  process.exit(1);
});
