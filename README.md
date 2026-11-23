# Copy Desk — personal copy-trading platform

Copy Desk copies orders from **your own** master account (Angel One, Zerodha, Upstox, Fyers or Dhan) to child accounts at any of those brokers that you own or are authorised to operate. You choose the children through named groups, or by picking accounts individually.

- **Automate** mode copies to every eligible account in scope. **Manual** mode copies only to the accounts you selected.
- Recipients are resolved on the server. The engine is idempotent and never duplicates an order, even when groups overlap, events are retried or a worker restarts.
- Every child order is tracked separately and mapped to its master order.
- Kill switch, pause controls, risk limits, reconciliation and a full audit trail.

> **Personal use only.** This is not an advisory, signal or managed-account service. It makes no regulatory or compliance claims. Before any live use, read the current API terms of each broker you use and the SEBI/exchange rules for retail algorithmic trading, and confirm you are authorised for every child account. See [Live trading](#live-trading-off-by-default) and [Known limitations](#known-limitations).

**Setting up? Start with [the complete setup guide](docs/DATABASE_AND_ACCOUNTS_SETUP.md)**: database (local PostgreSQL or Supabase), your login, broker accounts, groups, configurations, backups and troubleshooting.

Further documents: [Repository inspection](docs/REPOSITORY_INSPECTION.md) · [Architecture](docs/ARCHITECTURE.md) · [Plan, status and test matrix](docs/IMPLEMENTATION_PLAN.md)

---

## Stack

| Layer | Technology |
|---|---|
| Web | React 18, TypeScript, Vite, React Router, Axios, Socket.IO client, Tailwind CSS, Lightweight Charts |
| API | Node 20, Express (`/api/v1`), Socket.IO, JWT + bcrypt, zod, Winston, Helmet |
| Worker | Separate always-on Node process: ingestion, event processing, execution, reconciliation, alerts, risk snapshots, heartbeat |
| Market data | A second, independent worker process (`market-worker`): Angel SmartAPI quotes (WebSocket 2.0 + REST), latest-value snapshots, backend market alerts, RSS headlines. Informational only — never on the order path |
| Data | PostgreSQL 14+ with Prisma. The database also holds the durable task queue (`SKIP LOCKED` + leases); there is no Redis. |
| Broker | `BrokerAdapter` interface: Angel One (SmartAPI), Zerodha (Kite Connect v3), Upstox (v2/v3), Fyers (API v3) and Dhan (DhanHQ v2) adapters, a shared instrument directory for cross-broker copies, plus a PAPER simulator |
| Deploy | VPS behind Nginx (HTTPS), run by systemd or PM2 |

```
apps/web        React SPA (UI only — no trading logic)
apps/api        REST + Socket.IO
apps/worker     always-on worker process
packages/shared         enums, zod schemas, state machine, quantity maths (browser-safe)
packages/database       Prisma schema, migrations, demo seed
packages/broker-adapter Broker adapters (Angel One, Zerodha, Upstox, Fyers, Dhan, paper), instrument directory
packages/engine         all trading logic (shared by API, worker and tests)
packages/market-data    market-data provider adapters (Angel SmartAPI, "not configured"), WS parser, RSS, alert rules
infra/          nginx, systemd, PM2, deploy / backup / restore scripts
tests/          unit, integration, failure-recovery, e2e
```

## Local setup

Prerequisites: Node ≥ 20.10, pnpm 9 (`npm i -g pnpm@9`) and PostgreSQL ≥ 14.

Quickest path: `cp .env.example .env`, fill in the secrets, then run `./scripts/setup-local-db.sh`. It installs PostgreSQL if needed, creates the databases, migrates and seeds. For Supabase, see the [setup guide, Part 2B](docs/DATABASE_AND_ACCOUNTS_SETUP.md#part-2b--database-option-b-supabase). The manual steps:

```bash
# 1. Databases (one for development, one used only by tests)
sudo -u postgres psql -c "create role copytrader login password 'copytrader_dev' createdb;"
sudo -u postgres psql -c "create database copytrader owner copytrader;"
sudo -u postgres psql -c "create database copytrader_test owner copytrader;"

# 2. Install and configure
pnpm install
cp .env.example .env
# Fill in .env: JWT_ACCESS_SECRET and CREDENTIALS_ENCRYPTION_KEY (generate with the commands in .env.example)

# 3. Migrate and seed
pnpm db:generate
pnpm db:migrate            # applies the migrations to DATABASE_URL
pnpm db:migrate:test       # applies the same migrations to TEST_DATABASE_URL
pnpm db:seed:demo          # optional: demo@example.com / DemoPass#2026, one PAPER master and 5 PAPER children

# 4. Run (three terminals, plus an optional fourth for market data)
pnpm dev:api               # http://localhost:4000/api/v1
pnpm dev:worker
pnpm dev:web               # http://localhost:5173 (proxies /api and /socket.io to the API)
pnpm dev:market            # optional: market-data worker (quotes, market alerts, news)
```

**Single-port alternative.** Run `pnpm --filter @ct/web build` and set `WEB_DIST_DIR=../web/dist` in `.env`. The API then serves the UI, `/api` and `/socket.io` together on **http://localhost:4000**, and you don't need `dev:web`. This suits a remote or embedded preview. Add `FRAME_ANCESTORS="'self' https:"` only if the preview shows the app inside a frame. Both settings are for development; in production, Nginx serves the UI.

Then sign in. To try it end to end:
1. Create a group (for example "My Family") and add children.
2. Create a configuration on the paper master and choose Automate or Manual.
3. Review the recipient preview and activate in **PAPER**.
4. Open **Simulator** and place a master order.
5. Watch the child tasks fill in the **Dashboard** or **Activity**. You can close the browser; the worker keeps copying.

### Commands

| Command | Purpose |
|---|---|
| `pnpm dev:api` / `dev:worker` / `dev:web` / `dev:market` | Development processes (tsx / Vite) |
| `node scripts/refresh-market-reference.mjs` | Re-download NSE index constituents / industries (niftyindices.com) into the bundled reference file |
| `pnpm typecheck` | TypeScript check of every package |
| `pnpm build` | Production builds (`apps/api/dist`, `apps/worker/dist`, `apps/web/dist`) |
| `pnpm db:migrate` | `prisma migrate deploy` (production-safe) |
| `pnpm db:migrate:dev` | Create a new migration after changing `schema.prisma` |
| `pnpm db:migrate:test` | Migrate the test database |
| `pnpm db:seed:demo` | Demo user and paper accounts |
| `pnpm test` | Whole automated suite |
| `pnpm test:unit` / `pnpm test:integration` | Subsets |

## Environment variables

All variables are listed with comments in [`.env.example`](.env.example). For production, start from [`infra/deployment/copy-desk.env.example`](infra/deployment/copy-desk.env.example). The important ones:

| Variable | Default | Notes |
|---|---|---|
| `DATABASE_URL` / `TEST_DATABASE_URL` | — | The tests refuse to run unless the test URL points to a separate database. |
| `JWT_ACCESS_SECRET` | — | At least 32 characters. |
| `CREDENTIALS_ENCRYPTION_KEY` | — | 32 bytes (base64). Encrypts broker credentials and sessions with AES-256-GCM. **Back it up separately.** Without it, stored credentials cannot be recovered. |
| `CORS_ORIGINS`, `COOKIE_SECURE`, `ALLOW_REGISTRATION` | dev-friendly values | In production: your HTTPS origin, `true`, and `false` after you have registered. |
| `API_HOST` | `0.0.0.0` | Use `127.0.0.1` in production behind Nginx. |
| `LIVE_TRADING_ALLOWED` | `false` | Server-wide master switch for live orders. Both the API and the worker enforce it. |
| `MAX_COPY_DELAY_SECONDS` | `60` | A copy that could not be placed within this many seconds of the master order is blocked as `STALE`, never placed late. |
| `UNKNOWN_RECONCILE_GRACE_SECONDS`, `MAX_TASK_ATTEMPTS` | `60`, `3` | Control how UNKNOWN orders are reconciled. |
| `ANGEL_CLIENT_PUBLIC_IP` | — | Your **registered static IP**. Angel One requires one for API orders since 1 April 2026. |
| `ANGEL_MAX_ORDERS_PER_SECOND` | `8` | Extra cap on Angel order placement, below the documented limit of 9 per second. It can only tighten the `BrokerRateLimitManager` policy. |
| `BROKER_RATE_LIMITS` | official docs | Optional JSON overrides of per-provider, per-endpoint limits. Defaults and sources are in [`docs/MARKET_DATA_PNL_RATE_LIMITS.md`](docs/MARKET_DATA_PNL_RATE_LIMITS.md#rate-limits). |
| `PUBLIC_BASE_URL` | derived from request | Public origin, e.g. `https://copy.example.com`. Browser-login redirect URLs for Zerodha/Upstox/Fyers are `<PUBLIC_BASE_URL>/api/v1/broker-auth/callback/<broker>`. |
| `BROKER_MAX_ORDERS_PER_SECOND` | `8` | Token bucket per API key for Zerodha, Upstox, Fyers and Dhan. |
| `BROKER_MASTER_POLL_MS` | `3000` | Order-book polling interval for non-Angel masters. |
| `INSTRUMENT_MASTERS_ENABLED` / `INSTRUMENT_REFRESH_HOURS` | `true` / `12` | Download the brokers' public instrument files for cross-broker symbol mapping. |
| `RISK_SNAPSHOT_SECONDS` | `60` | How often broker positions are read for the daily-loss limit. |
| `WEB_DIST_DIR` | unset | Development only: the API also serves the built SPA on its own port (see Local setup). |
| `FRAME_ANCESTORS` | unset (same-origin only) | Development only: origins allowed to show the app in a frame (CSP `frame-ancestors`). Never set it in production. |
| `MARKET_DATA_ENABLED` / `MARKET_NEWS_ENABLED` | `true` / `true` | Market-data worker and RSS collection. All `MARKET_*` tunables are listed in `.env.example`. |
| `PAPER_PNL_ENABLED` | `true` | Server-side real-time paper P&L in the market worker. Related settings: `PAPER_PNL_*` and `PAPER_CHARGES_*`. |

The frontend bundle contains no secrets. The browser only talks to `/api` and `/socket.io` on its own origin.

## Tests

```bash
pnpm db:migrate:test && pnpm test        # 222 tests in 18 files
```

Everything runs against the PAPER simulator or a mock SmartAPI server. **No test places a live order**: `tests/setup-env.ts` forces the test database and `LIVE_TRADING_ALLOWED=false`. The 20 required scenarios from spec §13 each map to a named test; see the [test matrix](docs/IMPLEMENTATION_PLAN.md#test-matrix-spec-13).

| Suite | Covers |
|---|---|
| `tests/unit` | Quantity rules, state machine, error classification, order building, security helpers, the Angel adapter against a mock SmartAPI, the Zerodha/Upstox/Fyers/Dhan adapters, instrument mapping and broker metadata against mock servers |
| `tests/integration/copy-engine.test.ts` | Deduplication, overlapping groups, Manual and Automate scopes, disabled or disconnected accounts, risk, rejections, partial fills / modify / cancel, expired credentials, rate limiting, configuration changes after acceptance |
| `tests/integration/api.test.ts` | Auth, secret handling, groups, cross-user isolation, mode-switch races, kill switch, LIVE safeguards |
| `tests/integration/multi-broker-accounts.test.ts` | Display name from the broker vs user-set names, Dhan PIN+TOTP connect, client-code mismatch, Zerodha browser login with single-use hashed state (replay, forgery, cross-user) |
| `tests/integration/risk-snapshots.test.ts` | Daily-loss limit from position snapshots |
| `tests/integration/web-static.test.ts` | Optional same-origin SPA hosting, frame-embedding and CSP headers |
| `tests/failure-recovery` | Unknown order status, worker crash and restart, database outage, expired leases, concurrent workers |
| `tests/e2e/paper-flow.test.ts` | Starts the real worker **process** and copies with no browser connected; graceful SIGTERM |
| `tests/unit/market-data.test.ts`, `tests/integration/market-api.test.ts` | Market pages, indicators, alerts (no duplicates), demand, isolation from copy trading |
| `tests/unit/rate-limit-manager.test.ts` | Documented limits, separate order budget, priorities, bounded queues, 429/Retry-After, safe-only retries, circuit breaker |
| `tests/unit/paper-pnl.test.ts`, `tests/unit/subscription-manager.test.ts` | P&L math (long/short, partial fills, reversals, multipliers, charges, decimals, overlapping groups); ref-counted subscriptions, grace release, priority cap |
| `tests/unit/live-store.test.ts` | Browser coordination: visible-only quotes, quote cache reuse, abort, no duplicate subscribe, reconnect, stale on disconnect, paging |
| `tests/integration/realtime-pnl.test.ts` | Tick → P&L → NOTIFY → checkpoint → `/paper/pnl/*`; restart recovery; authorization; metadata/search/quote endpoints |
| `tests/perf/api-usage.test.ts` | Measured request counts for a 2,500-row Stocks session (writes `docs/measurements/api-usage.json`) |

Additional checks against running servers (demo seed required):

```bash
./scripts/smoke.sh                               # API-level paper flow: groups, overlap, Manual/Automate, fills
npm i -D playwright && npx playwright install chromium
WEB_URL=http://127.0.0.1:5173 node scripts/ui-smoke.mjs   # 18-step browser walk-through of the UI
```

Both scripts leave paused "Smoke …" and "UI Test …" configurations in the database they run against. Run them only on development data.

## How it works (short version)

1. The worker watches the master account through the order-update WebSocket **and** order-book polling. Duplicate observations are dropped by unique keys.
2. Each master order becomes a `copy_event`. One service (`resolveRecipients`) decides who receives it: mode, scope, groups, overlaps, eligibility, quantity and risk. The result is saved as a snapshot. The UI preview calls the same service.
3. One `copy_task` is created per child, with a unique `(event, child)` pair. Tasks are claimed with `SKIP LOCKED` and leases. `SUBMITTING` is committed before the broker is called.
4. If the outcome is ambiguous (timeout or 5xx), the task becomes `UNKNOWN`. The reconciler then finds the order by its deterministic order tag. It never resubmits blindly.
5. Fills, partial fills, rejections, modifications and cancellations are synced for each child order. Modifications and cancellations of master orders are propagated.

See [ARCHITECTURE.md](docs/ARCHITECTURE.md) for the state machine, overlap and precedence rules, and the safety invariants.

### Controls and their exact behaviour

- **Pause / mode switch**: stops *new* copies at once and atomically. Positions and open orders are **never** liquidated or cancelled. Close them yourself in the broker if you want to.
- **Kill switch**: pauses every configuration, needs your password to release, and resumes nothing automatically.
- **Mode switch and activation**: you confirm a server-computed recipient preview. If recipients or the configuration changed after you loaded the preview, the request is rejected (`RECIPIENTS_CHANGED` / `VERSION_CONFLICT`).
- **Quantity**: member override > account override > group default > 1×. Quantities round down to whole lots. The strictest cap wins, and an order above a cap is **blocked, not shrunk**.

## Market data (informational)

Market pages: **Market Overview, Indices, Stocks, Top Gainers & Losers, Market Heatmap, Sector Analysis, Watchlists, Market News, Market Alerts**, plus market cards on the Dashboard. They are informational: nothing on these pages places, modifies or cancels orders, and indicators never trigger trades.

**Source.** Quotes and candles come from the Angel One SmartAPI market feed of **one Angel One account you choose in Settings → Market data**. Any role works (master or child), and the account only reads market data. Until a connected account is chosen, every market page says *Market data source not configured* and shows no prices. Nothing is simulated or hardcoded.

**What SmartAPI provides, and what is shown as "not available":**

| Data | Provider | Notes |
|---|---|---|
| LTP, OHLC, prev close, volume, VWAP (avg traded price), buy/sell qty | SmartAPI WebSocket 2.0 (QUOTE mode) and Market Data API (FULL) | Streamed while needed; REST refresh as fallback |
| Best-5 depth, circuits, 52-week high/low | SnapQuote stream (detail page open) / FULL REST refresh | |
| Historical candles (1m … 1D) | SmartAPI historical API | Fetched on demand and cached in memory (`MARKET_CANDLE_CACHE_SECONDS`); **not stored** |
| Index constituents, NSE industry | Bundled NSE Indices Ltd. constituent lists (`scripts/refresh-market-reference.mjs`) | Sector analysis uses the NSE sectoral indices |
| Market cap, fundamentals | — | Not provided by SmartAPI → shown as *not available*. Heatmap tiles are equal-sized for that reason |
| News | Publisher and exchange RSS feeds (ET, Mint, Business Standard, RBI, NSE, BSE) | Headline, source, time and link only; no article text is copied |

**Freshness labels** (every quote shows its received time):
- **Live** — received recently while the market is open (≤ 30 s for stream ticks, ≤ 2 min for REST).
- **Stale** — older than that, or from a previous session while the market is open. Panels also show a banner when the feed stops or degrades.
- **Cached** — the market is closed; the values are the last ones received.
The market calendar is the bundled NSE 2026 holiday list (`MARKET_EXTRA_HOLIDAYS` adds more).

**Architecture.** Full design, limits table and process ownership: [`docs/MARKET_DATA_PNL_RATE_LIMITS.md`](docs/MARKET_DATA_PNL_RATE_LIMITS.md).
```
Angel SmartAPI ──WS 2.0 / REST (BrokerRateLimitManager)──▶ market-worker  ← single connection owner
   MarketDataSubscriptionManager (ref-counted, grace release, priority cap) · QuoteStore (memory)
   ├─ PaperPnLService: quote → open paper positions → account → group → NOTIFY ct_pnl
   ├─ market alerts (server-side; browser can be closed) · RSS headlines
   ├─ market_data_snapshots / paper_pnl_snapshots (periodic checkpoints, never per tick)
   └─ NOTIFY ct_market ──▶ API: QuoteCacheService + Socket.IO rooms market:NSE:SYM, pnl:user|account|group:ID
API ── market_subscriptions rows + NOTIFY ct_market_demand ──▶ market-worker   (no shared memory)
```
- The market worker is a **separate process** from the copy worker, with its own advisory lock and heartbeat. Stopping it never affects copy trading, and it never pauses LIVE configurations. It is the **only** process that connects to the broker's market feed.
- **One subscription registry.** Every consumer — rows on screen, a stock's detail page, watchlists, index cards, active alerts, open paper positions — registers with the worker's `MarketDataSubscriptionManager`. One broker subscription serves all consumers of an instrument. When the last consumer leaves it is released after `MARKET_UNSUBSCRIBE_GRACE_SECONDS`. Instruments needed by an open position or an active alert are never dropped. Over the provider cap (Angel: 1000 per session), lower-priority instruments are *deferred* and shown as "live data unavailable", never as live.
- **Visible-only Stocks page.** The list is virtualized and loads instrument metadata page by page (`/market/instruments`). Quotes are fetched and streamed only for the rows actually on screen (`/market/quotes`, ≤ 100 keys). Rows that scroll away keep their cached price and stop streaming after a short grace period. Search is server-side (pg_trgm), debounced, and aborts obsolete requests. Measured on a 2,500-row session, the browser asked for 64 quotes in total and the broker set went from ~525 to 36 instruments; see `docs/measurements/api-usage.json`.
- **Broker rate limits.** All broker REST calls go through `BrokerRateLimitManager`, using the officially documented per-endpoint limits (Angel: orders ≤ 9/s, quote 10/s, candles 2/s and 40/min, …), configurable via `BROKER_RATE_LIMITS`. Orders have their own budget, so market data can never consume it. Unknown order outcomes are never retried.
- Storage: one latest-value row per instrument (no tick history), headlines for 7 days, watchlists and alerts. Candles are not persisted.

**Real-time paper P&L.** Paper positions are marked to market on the server, from **fills** (filled quantity × average fill price, not requested quantity), with decimal arithmetic:
- Long: (LTP − avg) × qty. Short: (avg − LTP) × qty. Total = realized + unrealized.
- Handles partial fills, reversals, multipliers and optional estimated charges.

Valuation runs in the market worker whether or not a browser is open. The Dashboard's **Paper P&L** panel filters by all accounts, one account or one group, and by Today / 7 days / 30 days / custom dates. Changing a filter only re-reads `/paper/pnl/*`; it never subscribes to market data. An account in several groups is counted once in every total. Live-broker P&L is never mixed in. If a quote stops updating, the last valuation is shown and marked **Stale**. If the worker is down, the panel says so and shows the last checkpoint.

**Market alerts.** The supported alert types are:
- price above / below;
- % move from previous close (up, down or either);
- day-high breakout / day-low breakdown (optional % buffer);
- index level crossing;
- volume above.

Each alert fires **at most once per trading session per arming**, enforced by a unique key, so a worker restart cannot duplicate it. *Once* alerts stop after firing and can be re-armed. *Daily* alerts re-arm each session. Alerts are evaluated only on fresh quotes from the current session and expire automatically. They are delivered in-app (toast, history, unread badge).

**Endpoints** (all under `/api/v1`, authenticated):
- `/market/indices[/:symbol[/history]]`
- `/market/stocks`, `/market/stocks/search`, `/market/stocks/:symbol[/quote|/history]`
- `/market/gainers`, `/market/losers`, `/market/most-active`, `/market/heatmap`, `/market/sectors`, `/market/news`, `/market/status`, `/market/settings`
- `/watchlists[/:id[/stocks[/:stockId]]]`
- `/market-alerts[/:id]`, `/market-alerts/history`
- `/market/instruments`, `/market/instruments/search`, `/market/quotes?keys=…`, `/market/subscription-status`, `/market/health`
- `/paper/pnl/summary|accounts|groups|history` (`scope=all|account|group`, `accountId`, `groupId`, `range=today|7d|30d|custom`, `from`, `to`), `/paper/pnl/accounts/:id/positions`

## Deployment (VPS)

Use the files in `infra/`:

1. **Server**: Ubuntu/Debian with Node 20, pnpm 9, PostgreSQL and Nginx. PostgreSQL listens on localhost only and port 5432 is **not** opened in the firewall. Open only 22, 80 and 443 (`ufw`).
2. **Static IP**: register the VPS's public IP with Angel One (primary, plus an optional secondary) and set `ANGEL_CLIENT_PUBLIC_IP`.
3. **User and code**:
   ```bash
   sudo useradd --system --create-home copydesk
   sudo git clone <repo> /opt/copy-desk
   sudo chown -R copydesk /opt/copy-desk
   ```
4. **Environment**: `sudo install -m 600 -o copydesk infra/deployment/copy-desk.env.example /etc/copy-desk/copy-desk.env`, then fill it in.
5. **Nginx**:
   - copy `infra/nginx/copy-desk.conf` to `sites-available` and `copy-desk-proxy.conf` to `/etc/nginx/snippets/`;
   - set your domain;
   - run `certbot --nginx`;
   - run `mkdir -p /var/www/copy-desk`.
6. **systemd**: copy `infra/systemd/*.service` and `*.timer` to `/etc/systemd/system/`, then:
   ```bash
   systemctl daemon-reload
   systemctl enable --now copy-desk-api copy-desk-worker copy-desk-backup.timer
   systemctl enable --now copy-desk-market   # optional: market data (independent of copy trading)
   ```
   PM2 is an alternative: `infra/deployment/ecosystem.config.cjs`.
7. **Deploy and update**: `./infra/deployment/deploy.sh` installs, runs the tests (if `TEST_DATABASE_URL` is set), builds, backs up, migrates, publishes the SPA, restarts the services and checks `/api/v1/readiness`.

Production processes run the built bundles with plain Node (`node dist/server.js`, `node dist/worker.js`); tsx is not needed. `GET /api/v1/health` reports liveness. `GET /api/v1/readiness` returns 503 when the database is down or the worker heartbeat is stale; point an uptime monitor at it.

## Backup and recovery

- **Backups**: `infra/deployment/backup.sh` writes a `pg_dump` custom-format archive with a checksum and retention. The systemd timer runs it twice a day. **Copy backups off the server.** Keep `CREDENTIALS_ENCRYPTION_KEY` and `JWT_ACCESS_SECRET` in a password manager; they are not in the dump.
- **Restore** (`infra/deployment/restore.sh`, tested locally):
  1. stop the worker and the API;
  2. restore into an **empty** database (the script refuses a non-empty one);
  3. run `pnpm db:migrate`;
  4. start the services;
  5. compare the Orders page with each broker's order book before re-activating anything. Orders placed after the backup are not in the restored data.

**Automatic recovery behaviour**

| Event | What happens |
|---|---|
| Browser closed | Nothing changes; the worker keeps copying. |
| Worker crash or restart | Durable tasks resume. Expired `SUBMITTING` leases become `UNKNOWN` and are reconciled by order tag, never resubmitted blindly. **LIVE configurations are paused** (`WORKER_RESTART`) with a critical alert. Master orders placed while the worker was down are **baselined, not copied**. |
| Database outage | Loops back off and retry. An order accepted by the broker just before the outage is reconciled from the broker afterwards. |
| Broker timeout or 5xx | The task becomes `UNKNOWN`. It is looked up by order tag; if the order is still absent after the grace period it is retried once, up to `MAX_TASK_ATTEMPTS`, then fails with an alert. |
| Expired or invalid Angel credentials | The account is marked `EXPIRED` and a critical `BROKER_SESSION_EXPIRED` alert is raised. The task that hit the error fails (the broker refused it, so no order exists). Later copies to that account are blocked (`ACCOUNT_DISCONNECTED`), not queued forever, while the other children continue. Reconnect from **Accounts**. With a TOTP secret stored, the adapter generates the code at login; without one, you type it in. |

The `autoResumeOnRestart` option lets a LIVE configuration keep running across worker restarts. It is off by default, is available only through the API (not the UI), needs `confirmAutoResume: true` while the configuration is LIVE, and is cleared whenever a configuration enters LIVE.

## Live trading (off by default)

All of the following are required:
1. `LIVE_TRADING_ALLOWED=true` on the server, then restart the API and the worker.
2. Angel One master and child accounts connected from the static-IP server (API key, client code, PIN and TOTP), each child marked **copy-enabled** and opted in for automation where relevant.
3. In the UI, activate a configuration with **LIVE** selected. This requires your password again, the typed phrase `ENABLE LIVE TRADING`, a non-paper master, and confirmation of the LIVE recipient preview (paper children are excluded).

Recommended first run (spec §14, Phase 7):
- one child account and `maxOrderQuantity` = 1 lot;
- an exchange and product allowlist, and a daily-loss limit;
- a LIMIT-order master trade during normal market hours;
- compare the result with the broker's order book;
- turn `LIVE_TRADING_ALLOWED` off again when you finish.

## Known limitations

- **Market data has only been tested against recorded packet layouts and mocks.** The WebSocket 2.0 binary parser follows Angel's published layout; the best-5 buy/sell side flag is sanity-checked (bids below asks) because SDK samples label it inconsistently. Verify against a live SnapQuote once you connect an account.
- **Market data uses one Angel One account's market feed.** The session expires daily like trading sessions; reconnect it on **Accounts**. Check Angel's API terms for personal use of market data.
- **Market cap, fundamentals and news are not available from SmartAPI.** The UI shows them as unavailable rather than estimating them. News comes from public RSS feeds as headline + link only.
- **The Zerodha, Upstox, Fyers and Dhan adapters have only been tested against mock servers** built from their public documentation (October 2026). Verify each with one small LIVE order before relying on it.
- **Cross-broker copies** match instruments by exchange token using each broker's public instrument file. Only NSE, BSE, NFO and BFO are supported across brokers; anything that can't be mapped is rejected for that child (never guessed).
- **Zerodha, Upstox and Fyers require a browser login every trading day** (broker rule: no password/TOTP login for apps). Fyers can renew for ~15 days with a stored PIN. Masters at these brokers stop being watched once their session expires, so log in before market open.
- **Master orders at Zerodha/Upstox/Fyers/Dhan are detected by order-book polling** (`BROKER_MASTER_POLL_MS`, default 3 s), not a push stream, so copies can lag the master by up to that interval.
- **The Angel One adapter has only been tested against a mock SmartAPI.** No real credentials or static IP were available while building it. Endpoints, payloads and error codes follow the public documentation as of October 2026. Check them, and run Phase 7, before trusting it with money.
- **Static IP:** Angel One maps one static IP to one client. It can be shared only within a SEBI-defined family, on written request. Several children on one server may therefore need broker approval or separate IPs. This is an operational constraint, not something the code can solve.
- **No broker postback endpoint.** Angel does not document an authentication scheme for postbacks, so V1 uses the order-update WebSocket plus order-book polling.
- **Market orders** are converted to protected LIMIT orders (or blocked, depending on the configuration), and IOC is sent as DAY, in line with Angel's restrictions on algo orders.
- **Paused or killed configurations do not propagate master modifications or cancellations** to child orders that are already open. Manage those orders in the broker. This follows from "pause means stop sending orders".
- **Daily-loss limit** relies on broker P&L. It cannot be enforced for PAPER accounts, or when the broker's positions response has no P&L. In those cases it fails open and raises a `DAILY_LOSS_UNVERIFIABLE` alert, so you know it is not active. The other limits still apply.
- **Open exposure** is estimated from today's copied orders (quantity × price), not from broker margin data.
- Single API instance (Socket.IO rooms are in-process). Several workers can run safely, but one is enough.
- Rate limits: 20 requests per minute per IP on `/auth/*` (plus Nginx `limit_req`), and 600 per minute per user on the other authenticated routes.
- Not done yet: deployment on your server, a restore drill there, and live validation (Phases 6–7 in the [plan](docs/IMPLEMENTATION_PLAN.md)).
