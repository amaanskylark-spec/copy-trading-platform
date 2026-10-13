# Implementation plan, status and test matrix

Legend:
- ✅ implemented **and** covered by an automated test or a scripted check;
- 🟡 implemented, but only validated against mocks or simulation;
- ⬜ not done (needs your infrastructure, your accounts or your decision).

Current test run: **79 tests in 8 files, all passing** (`pnpm test`). On top of that, a scripted headless-browser walk-through of the UI (`scripts/ui-smoke.mjs`) passes 18 of 18 steps.

## Phases (spec §14)

### Phase 1 — Project foundation
- ✅ pnpm workspace with apps/web, apps/api, apps/worker, packages/{shared, database, broker-adapter, engine}
- ✅ React + Vite + TypeScript + Tailwind + React Router + Axios + Socket.IO client + Lightweight Charts
- ✅ Express API under `/api/v1`, separate always-on worker
- ✅ PostgreSQL + Prisma, 2 migrations, demo seed
- ✅ Auth: register, login, refresh (rotation with reuse detection), logout, me; JWT + bcrypt; user-scoped authorisation — `api.test.ts › authentication`

### Phase 2 — Accounts and groups
- ✅ Broker account records (PAPER / ANGEL_ONE, MASTER / CHILD), encrypted credentials, masked client codes
- ✅ Group CRUD with no hard-coded groups, enable/disable, members add/remove, per-member overrides, priority, risk caps, allowlists — `api.test.ts › groups`
- ✅ Group defaults → account override → member override precedence — `core.test.ts`, `copy-engine.test.ts §13.2`
- ✅ Trading mode (AUTOMATE / MANUAL) and manual account selection on named copy configurations — `§13.3`, `§13.4`, `§13.5`
- ✅ UI: Groups, Group detail, Accounts, Configurations with the mode control and recipient previews (UI smoke test)

### Phase 3 — Broker adapter
- 🟡 Angel One SmartAPI login (PIN + TOTP), documented headers, order book, positions, place/modify/cancel, order-update WebSocket — `angel-adapter.test.ts` (mock SmartAPI server)
- ✅ Conservative error classification: timeout / 5xx / `status:false` without an error code on a mutating call → UNKNOWN
- ✅ Order tag shorter than 20 characters, MARKET → protected LIMIT, IOC → DAY, per-key token bucket
- ⬜ **Validation against the real SmartAPI.** No credentials or static IP were available. Do this in Phase 7.

### Phase 4 — Paper copy engine
- ✅ Simulated master events (paper simulator + UI page)
- ✅ Recipient resolution via a single service, shared by preview and execution
- ✅ Risk rules and quantity calculation (including daily loss from position snapshots) — `risk-snapshots.test.ts`
- ✅ Durable DB-backed queue (events and tasks), no Redis, no in-memory source of truth
- ✅ Simulated child execution with results in the dashboard and activity log (e2e + UI smoke)

### Phase 5 — Safety and recovery
- ✅ Deduplication (unique keys) and transactional claiming (SKIP LOCKED + leases) — `§13.1`, `§13.19`
- ✅ UNKNOWN-status reconciliation by order tag — `§13.9`
- ✅ Partial fills, rejections, modify/cancel propagation — `§13.10`, `§13.11`
- ✅ Pause and kill switch (no liquidation, no auto-resume) — `§13.14`
- ✅ No duplicate child execution under retries, restarts or concurrent workers — `§13.12`, `§13.19`

### Phase 6 — Cloud staging
- ✅ Nginx, systemd and PM2 configs, deploy and backup scripts written (`infra/`)
- ⬜ Deploy to your VPS, register the static IP with Angel One, obtain the TLS certificate
- ✅ Backup and restore drill run locally (`backup.sh` → `restore.sh` into a fresh DB, row counts match; restore refuses a non-empty target)
- ⬜ Repeat the backup/restore drill on the server, with off-site copies
- ⬜ Run the browser-closed and restart checks on the real server (the local e2e test covers the logic)

### Phase 7 — Controlled live validation
- ⬜ Review the current SmartAPI terms and the applicable SEBI/exchange retail-algo rules yourself; this project makes no compliance claim
- ⬜ Confirm ownership or authorisation for every child account
- ⬜ One tightly limited configuration: one child, `maxOrderQuantity` = 1 lot, an exchange allowlist, `LIVE_TRADING_ALLOWED=true` only for that session
- ⬜ Compare every local order with the broker's order book
- ⬜ Expand only after the recovery drills pass on the live setup

## Test matrix (spec §13)

| # | Scenario | Test file › describe | Status |
|---|---|---|---|
| 1 | Duplicate master event delivery | `integration/copy-engine.test.ts › §13.1` (stream, poll and repeat → 1 event, 1 task per child; DB rejects a second task) | ✅ |
| 2 | Two selected groups containing the same child | `copy-engine.test.ts › §13.2` (exactly one order; priority group settings; member override) | ✅ |
| 3 | Manual mode, one account selected | `copy-engine.test.ts › §13.3` | ✅ |
| 4 | Automation reaches only eligible accounts in scope | `copy-engine.test.ts › §13.4` (ALL_ENABLED and SELECTED) | ✅ |
| 5 | Switching modes while events arrive | `integration/api.test.ts › §13.5` (version + hash required; racing switches never mix modes within one event) | ✅ |
| 6 | Disabled group or child account | `copy-engine.test.ts › §13.6 / §13.7` | ✅ |
| 7 | Disconnected broker account | `copy-engine.test.ts › §13.6 / §13.7` (including disconnection after the event was accepted) | ✅ |
| 8 | Risk limit breach | `copy-engine.test.ts › §13.8`; `integration/risk-snapshots.test.ts` (daily loss) | ✅ |
| 9 | Broker timeout, unknown status | `failure-recovery/recovery.test.ts › §13.9` (4 cases, never resubmitted blindly) | ✅ |
| 10 | Rejected child while others succeed | `copy-engine.test.ts › §13.10` | ✅ |
| 11 | Partial fills, modifications, cancellations | `copy-engine.test.ts › §13.11` | ✅ |
| 12 | Worker crash and restart | `recovery.test.ts › §13.12` (lease expiry → reconcile; durable queue; LIVE paused; baseline) | ✅ |
| 13 | Browser closed, worker continues | `e2e/paper-flow.test.ts` (real worker **process**, no browser connected) | ✅ |
| 14 | Kill switch and pause | `api.test.ts › §13.14` | ✅ |
| 15 | Unauthorised cross-user access | `api.test.ts › §13.15` | ✅ |
| 16 | Invalid or expired credentials | `copy-engine.test.ts › §13.16`; `unit/angel-adapter.test.ts` | ✅ |
| 17 | Broker rate limiting | `copy-engine.test.ts › §13.17`; `unit/core.test.ts` token bucket | ✅ |
| 18 | Database unavailable or recovered | `recovery.test.ts › §13.18` | ✅ |
| 19 | Stale tasks and expired leases | `recovery.test.ts › §13.19` (including two concurrent workers) | ✅ |
| 20 | Configuration or membership changed after acceptance | `copy-engine.test.ts › §13.20` | ✅ |

All of these use the PAPER broker or a mock SmartAPI. No automated test places a live order. `tests/setup-env.ts` forces `LIVE_TRADING_ALLOWED=false` and a separate test database.

## Definition of done (spec §17)

| Item | Status |
|---|---|
| Secure sign-in | ✅ |
| Connect and manage authorised Angel One accounts | 🟡 UI, API and adapter are done; not yet tried against the real broker |
| Create, edit, enable, disable and manage multiple groups | ✅ |
| Three family accounts in one group; Plan 1 and Plan 2 in separate groups | ✅ Free-form groups (the smoke script creates exactly this kind of overlap) |
| Switch between Automate and Manual | ✅ |
| Automation copies only to eligible accounts in scope; Manual only to selected | ✅ |
| Overlapping groups never duplicate orders | ✅ |
| Every child order independently tracked and mapped to its master order | ✅ |
| Dashboard shows server-confirmed mode, groups, recipients, orders, errors and alerts | ✅ |
| Backend keeps running with the browser closed | ✅ |
| Restart recovery never blindly duplicates unknown orders | ✅ |
| Risk limits, pause, kill switch, audit logs and reconciliation work | ✅ |
| Paper and failure-recovery tests pass | ✅ 79 of 79 |
| Deployment, backup and recovery documented | ✅ README + `infra/`, drill run locally; ⬜ to repeat on the server |
| Live trading off by default; enabled only with explicit authenticated confirmation | ✅ |
