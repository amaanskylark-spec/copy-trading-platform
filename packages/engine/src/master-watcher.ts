/**
 * Watches master accounts for order updates and feeds them into ingestion.
 *
 * Sources per master account:
 *  - Order-book polling (all brokers): authoritative backstop for missed stream messages.
 *  - Order-update WebSocket (Angel One): low-latency push.
 * Both feed the same idempotent ingestion, so duplicates are harmless.
 *
 * The first poll for each account after process start is a BASELINE: orders seen there are
 * recorded but never copied as NEW (prevents replaying old orders after a restart).
 */
import type { OrderStream } from '@ct/broker-adapter';
import { asBrokerError } from '@ct/broker-adapter';
import type { BrokerAccount, NormalizedOrderLike } from './types-internal.js';
import type { ExecDeps } from './executor.js';
import { loadBrokerContext, markAccountSessionProblem } from './brokers.js';
import { ingestMasterObservation, type ObservationSource } from './ingestion.js';
import { raiseAlert } from './observability.js';

export class MasterWatcher {
  private baselined = new Set<string>();
  private lastPoll = new Map<string, number>();
  private streams = new Map<string, OrderStream>();
  private chains = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: ExecDeps) {}

  /** Serialize ingestion per account so observations are applied in arrival order. */
  private enqueue(account: BrokerAccount, order: NormalizedOrderLike, source: ObservationSource, raw?: unknown) {
    const prev = this.chains.get(account.id) ?? Promise.resolve();
    const next = prev
      .then(() => ingestMasterObservation(this.deps.db, account, order, source, raw))
      .catch((e) => this.deps.log.error('ingestion failed', { accountId: account.id, err: (e as Error).message }));
    this.chains.set(account.id, next);
    return next;
  }

  async pollOnce(force = false): Promise<number> {
    const { db, cfg, brokers, log } = this.deps;
    const accounts = await db.brokerAccount.findMany({
      where: { deletedAt: null, accountRole: 'MASTER', masterOfConfigs: { some: { deletedAt: null } } },
    });
    const active = new Set(accounts.map((a) => a.id));
    let observed = 0;

    for (const account of accounts) {
      if (account.connectionStatus !== 'CONNECTED') {
        const enabledCfg = await db.copyConfiguration.count({ where: { masterAccountId: account.id, enabled: true, deletedAt: null } });
        if (enabledCfg) {
          await raiseAlert(db, { userId: account.userId, severity: 'CRITICAL', code: 'MASTER_DISCONNECTED', message: `Master ${account.displayName} is ${account.connectionStatus}: master orders cannot be detected`, entityType: 'broker_account', entityId: account.id, dedupeMinutes: 30 });
        }
        this.stopStream(account.id);
        this.baselined.delete(account.id); // re-baseline after reconnect
        continue;
      }
      const interval = account.broker === 'PAPER' ? cfg.PAPER_MASTER_POLL_MS : account.broker === 'ANGEL_ONE' ? cfg.ANGEL_MASTER_POLL_MS : cfg.BROKER_MASTER_POLL_MS;
      if (!force && Date.now() - (this.lastPoll.get(account.id) ?? 0) < interval) continue;
      this.lastPoll.set(account.id, Date.now());

      const adapter = brokers.forAccount(account);
      try {
        const ctx = await loadBrokerContext(db, account, cfg);
        const book = await adapter.getOrderBook(ctx);
        const source: ObservationSource = this.baselined.has(account.id) ? 'poll' : 'baseline';
        for (const o of book) {
          await this.enqueue(account, o, source);
          observed++;
        }
        if (!this.baselined.has(account.id)) {
          this.baselined.add(account.id);
          log.info('master baseline complete', { accountId: account.id, orders: book.length });
        }
        if (adapter.subscribeOrderUpdates && !this.streams.has(account.id)) {
          const stream = adapter.subscribeOrderUpdates(
            ctx,
            (order, raw) => void this.enqueue(account, order, 'stream', raw),
            (state, detail) => log.info('master order stream', { accountId: account.id, state, detail }),
          );
          this.streams.set(account.id, stream);
        }
      } catch (e) {
        const be = asBrokerError(e);
        log.warn('master poll failed', { accountId: account.id, kind: be.kind, message: be.message });
        if (be.kind === 'AUTH' || be.kind === 'IP_NOT_ALLOWED') await markAccountSessionProblem(db, account, be.kind, be.message);
      }
    }
    for (const id of [...this.streams.keys()]) if (!active.has(id)) this.stopStream(id);
    await Promise.all([...this.chains.values()]);
    return observed;
  }

  private stopStream(id: string) {
    this.streams.get(id)?.close();
    this.streams.delete(id);
  }

  close() {
    for (const id of [...this.streams.keys()]) this.stopStream(id);
  }
}
