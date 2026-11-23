/**
 * Market-data worker — a SEPARATE process from the copy-trading worker.
 *
 * It never touches orders, copy tasks, sessions or trading state. If it stops, crashes or is rate
 * limited, copy trading is unaffected (its health is reported in market_feed_status, not in
 * worker_heartbeats, so it can neither satisfy nor break the copy worker's readiness check).
 *
 * Loops:
 *   universe   public instrument master → market_instruments (every MARKET_INSTRUMENT_REFRESH_HOURS)
 *   source     read the designated Angel One account's SmartAPI session (read-only)
 *   demand     MarketDataSubscriptionManager: every consumer (positions, alerts, index cards, visible rows,
 *              detail pages) is reference-counted in ONE registry; the stream gets the ranked, capped set
 *   rest       REST quotes: last-session values when closed, gap fill, polling fallback when the stream is down
 *   flush      changed quotes → NOTIFY ct_market (live UI) and → market_data_snapshots (latest value only)
 *   alerts     evaluate market alerts on the server (works with every browser closed)
 *   news       RSS headlines → market_news
 *   status     market_feed_status heartbeat (+ subscription, rate-limit and P&L health)
 *   pnl        PaperPnLService: mark-to-market of paper positions on every quote, pushed via NOTIFY ct_pnl
 *   checkpoint paper_pnl_snapshots (changed accounts only, every PAPER_PNL_SNAPSHOT_SECONDS)
 *
 * Process ownership: this worker is the ONLY process that talks to the broker market-data
 * WebSocket / quote REST. Inter-process delivery is explicit and PostgreSQL-only:
 *   API → worker   market_subscriptions rows (browser demand, TTL) + NOTIFY ct_market_demand (wake-up)
 *   worker → API   NOTIFY ct_market (quote ticks), NOTIFY ct_pnl (P&L), market_data_snapshots,
 *                  paper_pnl_snapshots, market_feed_status
 *   trading worker → this worker   orders table (paper fills) + NOTIFY ct_realtime (wake-up)
 *
 * Only one instance is active at a time (Postgres advisory lock).
 */
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { getPrisma, disconnectPrisma, type Prisma } from '@ct/database';
import { createLogger, loadEngineConfig, loadMarketSource, marketExtraHolidays, type MarketSource } from '@ct/engine';
import { AngelMarketProvider, MarketDataError, type InstrumentRef, type StreamState } from '@ct/market-data';
import { BrokerRateLimitManager, Priority } from '@ct/broker-adapter';
import { marketStatus, istParts, MARKET_DEMAND_CHANNEL, type FeedState } from '@ct/shared';
import { REALTIME_CHANNEL } from '@ct/engine';
import { QuoteStore, loadSnapshots } from './market/quote-store.js';
import { collectConsumers, type Demand } from './market/demand.js';
import { MarketDataSubscriptionManager, parsePriority } from './market-data/subscription-manager.js';
import { PaperPnLService } from './paper-pnl/service.js';
import { restoreSubscriptions } from './recovery/restore.js';
import { newAlertRunnerState, runAlertCycle } from './market/alerts-runner.js';
import { refreshNews, resolveFeeds, type FeedResult } from './market/news-runner.js';
import { refreshUniverse, universeAgeHours } from './market/universe.js';

const log = createLogger('market-worker');
const MARKET_LOCK_KEY = 872_341_002; // distinct from the copy worker's ingestion lock

async function main() {
  const cfg = loadEngineConfig();
  const db = getPrisma();
  await db.$queryRaw`SELECT 1`;
  const workerId = `market-${os.hostname()}-${process.pid}-${randomUUID().slice(0, 6)}`;
  const startedAt = new Date();
  const holidays = marketExtraHolidays(cfg);
  if (!cfg.MARKET_DATA_ENABLED) log.warn('MARKET_DATA_ENABLED=false — the worker will only report NOT_CONFIGURED');

  const lockClient = new pg.Client({ connectionString: cfg.DATABASE_URL.replace(/\?schema=[^&]+/, '') });
  await lockClient.connect();
  let leader = false;
  let leadCheck: Promise<boolean> | null = null;
  let lastLeadAttempt = 0;
  /** Loops share one in-flight lock attempt; non-leaders retry at most every 10 s. */
  const tryLead = async (): Promise<boolean> => {
    if (leader) return true;
    if (leadCheck) return leadCheck;
    if (Date.now() - lastLeadAttempt < 10_000) return false;
    lastLeadAttempt = Date.now();
    leadCheck = (async () => {
      const r = await lockClient.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [MARKET_LOCK_KEY]);
      leader = !!r.rows[0]?.ok;
      if (leader) log.info('acquired market-data leadership', { workerId });
      return leader;
    })().finally(() => (leadCheck = null));
    return leadCheck;
  };

  // ── State ──
  const instruments = new Map<string, { symbol: string; kind: 'STOCK' | 'INDEX' }>();
  const tokenBySymbol = new Map<string, string>();
  let universe: InstrumentRef[] = [];
  const loadInstruments = async () => {
    const rows = await db.marketInstrument.findMany({ select: { exchange: true, token: true, symbol: true, kind: true, indices: true } });
    instruments.clear();
    tokenBySymbol.clear();
    universe = [];
    for (const r of rows) {
      instruments.set(`${r.exchange}:${r.token}`, { symbol: r.symbol, kind: r.kind });
      tokenBySymbol.set(`${r.exchange}:${r.symbol.toUpperCase()}`, r.token);
      if (r.kind === 'STOCK' && r.indices.length) universe.push({ exchange: r.exchange, token: r.token });
    }
  };
  const store = new QuoteStore((k) => instruments.get(k));
  let source: MarketSource = { configured: false, account: null, session: null, reason: 'Starting…' };
  // Market-data REST lanes (quote) live only in this process; the order lanes live in the trading worker.
  const rateLimits = BrokerRateLimitManager.fromEnv(cfg.BROKER_RATE_LIMITS);
  const provider = new AngelMarketProvider(
    { apiBase: cfg.ANGEL_API_BASE, wsUrl: cfg.ANGEL_MARKET_WS_URL, clientLocalIp: cfg.ANGEL_CLIENT_LOCAL_IP, clientPublicIp: cfg.ANGEL_CLIENT_PUBLIC_IP, macAddress: cfg.ANGEL_MAC_ADDRESS, timeoutMs: cfg.ANGEL_HTTP_TIMEOUT_MS, quoteRatePerSec: cfg.MARKET_QUOTE_RATE_PER_SEC, rateLimits },
    () => source.session,
  );
  const wsPolicy = rateLimits.policies.ANGEL_ONE.websocket;
  const manager = new MarketDataSubscriptionManager({
    provider: provider.id,
    capacity: Math.min(cfg.MARKET_STREAM_MAX_SUBSCRIPTIONS, wsPolicy?.maxSubscriptionsPerConnection ?? 1000),
    graceMs: cfg.MARKET_UNSUBSCRIBE_GRACE_SECONDS * 1000,
    priority: parsePriority(cfg.MARKET_SUBSCRIPTION_PRIORITY),
  });
  const status = () => marketStatus(new Date(), holidays);
  const pnl = cfg.PAPER_PNL_ENABLED
    ? new PaperPnLService({
        db,
        quote: (k) => store.get(k),
        status,
        resolveToken: (exchange, symbol) => tokenBySymbol.get(`${exchange}:${symbol.toUpperCase().replace(/-EQ$/, '')}`) ?? null,
        notify: async (channel, payload) => {
          await db.$executeRaw`SELECT pg_notify(${channel}, ${payload})`;
        },
        charges: { bps: cfg.PAPER_CHARGES_BPS, perOrder: cfg.PAPER_CHARGES_PER_ORDER },
        publishMs: cfg.PAPER_PNL_PUBLISH_MS,
        epoch: startedAt.getTime(),
        log,
      })
    : null;
  store.onUpdate = pnl ? (k) => pnl.onQuote(k) : null;
  let streamOn = false;
  let streamState: StreamState = 'IDLE';
  let streamDetail: string | null = null;
  let streamDownSince: number | null = null;
  let demand: Demand | null = null;
  let feedToken = '';
  const pending = new Set<string>();
  const fetchedThisSession = new Set<string>();
  let fetchedSession = '';
  let lastFullAt = 0;
  let lastUniverseSweepSession = '';
  let lastPollAt = 0;
  let restError: string | null = null;
  let lastNewsAt: Date | null = null;
  let feedResults: FeedResult[] = [];
  let universeInfo: Record<string, unknown> = {};
  const alertState = newAlertRunnerState();
  const stats = { ticks: 0, restQuotes: 0, persisted: 0, alertsTriggered: 0, errors: 0 };
  const feeds = (() => {
    try {
      return resolveFeeds(cfg.MARKET_NEWS_FEEDS);
    } catch (e) {
      log.error('invalid MARKET_NEWS_FEEDS; using defaults', { err: (e as Error).message });
      return resolveFeeds(undefined);
    }
  })();

  await loadInstruments();
  store.load(await loadSnapshots(db));
  // Restart recovery: positions (from fills), alerts, index cards and live browser demand are
  // registered before the stream connects. Valuation never waits for a browser.
  const restored = await restoreSubscriptions(db, manager, pnl, universe);
  log.info('market subscriptions restored', restored);

  // Wake-ups over PostgreSQL NOTIFY (the payload is only a hint; state is read from tables).
  let demandDirty = true;
  let fillsDirty = false;
  lockClient.on('notification', (m) => {
    if (m.channel === MARKET_DEMAND_CHANNEL) demandDirty = true;
    else if (m.channel === REALTIME_CHANNEL) fillsDirty = true;
  });
  await lockClient.query(`LISTEN ${MARKET_DEMAND_CHANNEL}`);
  if (pnl) await lockClient.query(`LISTEN ${REALTIME_CHANNEL}`);

  // ── Loop plumbing (same pattern as the copy worker) ──
  let stopping = false;
  let wake: () => void = () => undefined;
  const stopped = new Promise<void>((r) => (wake = r));
  const nap = (ms: number) => Promise.race([sleep(ms), stopped]);
  const loops: Promise<void>[] = [];
  const loop = (name: string, intervalMs: number, fn: () => Promise<unknown>, opts: { leaderOnly?: boolean } = { leaderOnly: true }) => {
    loops.push(
      (async () => {
        while (!stopping) {
          const t0 = Date.now();
          try {
            if (!opts.leaderOnly || (await tryLead())) await fn();
          } catch (e) {
            stats.errors++;
            log.error(`${name} loop error`, { err: (e as Error).message });
            await nap(Math.min(10_000, intervalMs * 5));
          }
          const wait = intervalMs - (Date.now() - t0);
          if (wait > 0) await nap(wait);
        }
      })(),
    );
  };

  loop('universe', 60_000, async () => {
    if ((await universeAgeHours(db)) < cfg.MARKET_INSTRUMENT_REFRESH_HOURS) return;
    const r = await refreshUniverse(db);
    universeInfo = { ...r, at: new Date().toISOString() };
    if (r.mismatches.length) log.warn('index tokens not found in instrument master', { indices: r.mismatches });
    log.info('instrument universe refreshed', r);
    await loadInstruments();
  });

  loop('source', 15_000, async () => {
    if (!cfg.MARKET_DATA_ENABLED) {
      source = { configured: false, account: null, session: null, reason: 'Market data is disabled (MARKET_DATA_ENABLED=false).' };
      return;
    }
    source = await loadMarketSource(db, cfg);
    const ft = source.session?.feedToken ?? '';
    if (ft && feedToken && ft !== feedToken && streamOn) {
      log.info('market-data session renewed; reconnecting stream');
      provider.restartStream();
    }
    feedToken = ft;
  });

  let lastDemandAt = 0;
  loop('demand', 500, async () => {
    // Re-sync at least every 5 s, immediately when the API signals new browser demand.
    if (!demandDirty && Date.now() - lastDemandAt < 5_000) return;
    demandDirty = false;
    lastDemandAt = Date.now();
    const st = status();
    const c = await collectConsumers(db, universe);
    manager.syncSource('indices', c.indices);
    manager.syncSource('alerts', c.alerts);
    manager.syncSource('frontend', c.frontend);
    if (pnl) manager.syncSource('positions', pnl.consumers());
    const desired = manager.desired();
    const ms = manager.status();
    demand = {
      desired,
      snapKeys: new Set([...desired].filter(([, v]) => v.mode === 'SNAP').map(([k]) => k)),
      universeActive: c.universeActive,
      counts: { indices: ms.instrumentsByKind.INDEX ?? 0, snap: ms.instrumentsByKind.DETAIL ?? 0, alerts: ms.instrumentsByKind.ALERT ?? 0, views: ms.instrumentsByKind.VISIBLE ?? 0, universe: ms.instrumentsByKind.UNIVERSE ?? 0 },
    };
    if (fetchedSession !== st.sessionDate) {
      fetchedThisSession.clear();
      fetchedSession = st.sessionDate;
    }
    // Instruments we have never fetched for this session get one REST quote (e.g. a detail page
    // opened while the market is closed) — SNAP views always get one for depth / 52-week range.
    for (const [k] of demand.desired) {
      const row = store.get(k);
      if (fetchedThisSession.has(k)) continue;
      if (!row || row.sessionDate < st.sessionDate || demand.snapKeys.has(k) || row.week52High == null) pending.add(k);
    }
    const ist = istParts(new Date());
    const nearSession = st.phase === 'OPEN' || st.phase === 'PRE_OPEN' || (st.phase === 'CLOSED' && ist.minutes >= 15 * 60 + 30 && ist.minutes < 15 * 60 + 50);
    const wantStream = !!source.session && nearSession;
    if (wantStream && !streamOn) {
      provider.startStream({
        onTick: (q) => {
          stats.ticks++;
          store.apply(q, 'STREAM');
        },
        onState: (s, detail) => {
          streamState = s;
          if (detail) streamDetail = detail;
          if (s === 'OPEN') {
            streamDownSince = null;
            streamDetail = null;
          } else if (streamDownSince == null) streamDownSince = Date.now();
        },
      });
      streamOn = true;
      streamDownSince = Date.now();
      log.info('market stream started');
    } else if (!wantStream && streamOn) {
      await provider.stopStream();
      streamOn = false;
      streamState = 'IDLE';
      log.info('market stream stopped (outside session hours or no session)');
    }
    if (streamOn) provider.setDesiredSubscriptions(demand.desired);
  });

  loop('rest', 1_000, async () => {
    if (!source.session || !demand) return;
    const st = status();
    const now = Date.now();
    const keys = new Set<string>(pending);
    const pollMode = st.isOpen && (!streamOn || (streamDownSince != null && now - streamDownSince > 15_000));
    if (pollMode && now - lastPollAt >= 5_000) {
      for (const k of demand.desired.keys()) keys.add(k);
      lastPollAt = now;
    } else if (st.isOpen && now - lastFullAt >= cfg.MARKET_OPEN_REFRESH_MINUTES * 60_000) {
      for (const k of demand.desired.keys()) keys.add(k);
      lastFullAt = now;
    } else if (!st.isOpen && (now - lastFullAt >= cfg.MARKET_CLOSED_REFRESH_MINUTES * 60_000 || lastUniverseSweepSession !== st.sessionDate)) {
      // Closed: capture the session's closing values once (incl. the universe), then only refresh what is demanded.
      for (const k of demand.desired.keys()) keys.add(k);
      if (lastUniverseSweepSession !== st.sessionDate && st.phase !== 'PRE_OPEN') {
        for (const r of universe) keys.add(`${r.exchange}:${r.token}`);
        lastUniverseSweepSession = st.sessionDate;
      }
      lastFullAt = now;
    }
    if (!keys.size) return;
    // Backend needs (positions, alerts, index cards) first and at HIGH priority; UI-only rows are LOW
    // priority and may only use part of the quote budget.
    const backendKey = (k: string) => [...(manager.get(k)?.consumers.values() ?? [])].some((c) => c.kind === 'POSITION' || c.kind === 'ALERT' || c.kind === 'INDEX');
    const ordered = [...keys].sort((a, b) => Number(backendKey(b)) - Number(backendKey(a)));
    const refs = ordered.map((k) => {
      const [exchange, token] = k.split(':') as [string, string];
      return { exchange, token, backend: backendKey(k) };
    });
    try {
      for (let i = 0; i < refs.length && !stopping; i += 50) {
        const batch = refs.slice(i, i + 50);
        const quotes = await provider.getQuotes(batch, 'FULL', { priority: batch.some((r) => r.backend) ? Priority.HIGH : Priority.LOW });
        const t = new Date();
        for (const q of quotes) {
          store.apply(q, 'REST', t);
          stats.restQuotes++;
        }
        for (const r of batch) {
          const k = `${r.exchange}:${r.token}`;
          pending.delete(k);
          fetchedThisSession.add(k);
        }
      }
      restError = null;
    } catch (e) {
      restError = (e as Error).message;
      if (e instanceof MarketDataError && e.kind === 'RATE_LIMITED') await nap(e.retryAfterMs ?? 2000);
      else throw e;
    }
  });

  let lastPersist = 0;
  loop('flush', 1_000, async () => {
    await store.publish(db);
    if (Date.now() - lastPersist >= cfg.MARKET_SNAPSHOT_FLUSH_MS) {
      stats.persisted += await store.persist(db);
      lastPersist = Date.now();
    }
  });

  if (pnl) {
    let lastReload = Date.now();
    let lastTouch = 0;
    loop('pnl', 1_000, async () => {
      const now = Date.now();
      if (fillsDirty || now - lastReload >= cfg.PAPER_PNL_RELOAD_SECONDS * 1000) {
        fillsDirty = false;
        lastReload = now;
        if (await pnl.reloadIfChanged()) {
          manager.syncSource('positions', pnl.consumers());
          demandDirty = true;
        }
      }
      // Freshness changes with time (LIVE → STALE) even without ticks.
      if (now - lastTouch >= 5_000) {
        lastTouch = now;
        pnl.touchAll();
      }
    });
    loop('pnl-checkpoint', cfg.PAPER_PNL_SNAPSHOT_SECONDS * 1000, async () => {
      await pnl.checkpoint();
    });
  }

  loop('alerts', 1_000, async () => {
    const r = await runAlertCycle(db, store, status(), alertState);
    stats.alertsTriggered += r.triggered;
  });

  if (cfg.MARKET_NEWS_ENABLED) {
    loop('news', cfg.MARKET_NEWS_REFRESH_SECONDS * 1000, async () => {
      feedResults = await refreshNews(db, feeds, { retentionDays: cfg.MARKET_NEWS_RETENTION_DAYS });
      lastNewsAt = new Date();
      const failed = feedResults.filter((f) => !f.ok);
      if (failed.length) log.warn('some news feeds failed', { feeds: failed.map((f) => `${f.key}: ${f.error}`) });
    });
  }

  loop('status', 5_000, async () => {
    const st = status();
    let state: FeedState;
    let message: string | null = null;
    if (!source.configured) {
      state = 'NOT_CONFIGURED';
      message = source.reason;
    } else if (!source.session) {
      state = 'WAITING_FOR_SESSION';
      message = source.reason;
    } else if (streamOn && streamState === 'OPEN') {
      state = 'STREAMING';
    } else if (st.isOpen) {
      state = restError ? 'ERROR' : 'DEGRADED';
      message = restError ?? `Live stream ${streamState.toLowerCase()}${streamDetail ? ` (${streamDetail})` : ''}; polling REST quotes every few seconds.`;
    } else {
      state = restError ? 'ERROR' : 'POLLING';
      message = restError ?? `${st.label}. Showing last-session values from SmartAPI REST quotes.`;
    }
    const info = {
      kind: 'market',
      streamState,
      streamOn,
      phase: st.phase,
      quotes: store.rows.size,
      universe: universe.length,
      instruments: instruments.size,
      demand: demand?.counts ?? null,
      universeActive: demand?.universeActive ?? false,
      subscriptions: manager.status(),
      /** Keys currently on the broker stream (≤ capacity) — lets the API label each price's live slot exactly. */
      streamingKeys: demand ? [...demand.desired.keys()] : [],
      rateLimits: { summary: rateLimits.summary(), lanes: rateLimits.snapshot(), websocket: wsPolicy ?? null, verifiedOn: rateLimits.policies.ANGEL_ONE.verifiedOn },
      restUsage: provider.usage,
      pnl: pnl?.status() ?? null,
      feeds: feedResults.map(({ key, source: s, ok, items, inserted, error, at }) => ({ key, source: s, ok, items, inserted, error, at })),
      universeRefresh: universeInfo,
      stats,
    } as unknown as Prisma.InputJsonValue;
    const data = {
      workerId,
      provider: source.configured ? provider.id : 'none',
      state,
      message,
      subscribedCount: provider.subscriptionCount(),
      lastTickAt: store.lastTickAt,
      lastRestAt: store.lastRestAt,
      lastNewsAt,
      startedAt,
      heartbeatAt: new Date(),
      info,
    };
    await db.marketFeedStatus.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
  });

  log.info('market-data worker started', { workerId, newsFeeds: cfg.MARKET_NEWS_ENABLED ? feeds.length : 0 });

  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    wake();
    log.info(`received ${sig}; stopping market-data worker`);
    await provider.stopStream().catch(() => undefined);
    await Promise.race([Promise.all(loops), sleep(10_000)]);
    await store.persist(db).catch(() => undefined);
    if (leader && pnl) await pnl.checkpoint().catch(() => undefined);
    if (leader) await db.marketFeedStatus.updateMany({ where: { id: 1, workerId }, data: { state: 'STOPPED', message: 'Market-data worker stopped', heartbeatAt: new Date() } }).catch(() => undefined);
    await lockClient.end().catch(() => undefined);
    await disconnectPrisma();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

main().catch((e) => {
  log.error('market-data worker failed to start', { err: (e as Error).message });
  process.exit(1);
});
