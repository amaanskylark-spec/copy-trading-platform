# Architecture

## Components

```
 Browser (React/Vite SPA)                 VPS
 ───────────────────────     ┌──────────────────────────────────────────────────────────┐
  REST /api/v1  ───────────► │ Nginx (HTTPS) ──► API (Express, :4000)                   │
  Socket.IO /socket.io ◄───► │                    │  auth, CRUD, previews, mode switch, │
                             │                    │  kill switch, read models           │
                             │                    │  LISTEN ct_realtime → Socket.IO     │
                             │                    ▼                                     │
                             │               PostgreSQL (private)  ◄── single source of │
                             │                    ▲                    truth + queue    │
                             │                    │  NOTIFY ct_realtime                 │
                             │               Worker (always on, systemd/PM2)            │
                             │                ingestion → events → execution →          │
                             │                reconciliation, alerts, risk snapshots    │
                             └────────────────────┼─────────────────────────────────────┘
                                                  ▼
                                   Angel One SmartAPI (from the registered static IP)
                                   or the PAPER simulator (stored in Postgres)
```

| Package | Responsibility |
|---|---|
| `packages/shared` | Browser-safe enums, zod request schemas, the task state machine, quantity maths and labels. Used by the API, the worker and the web app. |
| `packages/database` | Prisma schema, migrations and the demo seed. |
| `packages/broker-adapter` | The `BrokerAdapter` interface; the `AngelOneAdapter` (REST plus order-update WebSocket, TOTP, rate limiter, conservative error classification); the `PaperBrokerAdapter`. |
| `packages/engine` | All trading logic: recipient resolution, ingestion, event processing, executor, reconciler, master watcher, configuration service (mode switch, activate, pause, kill switch), risk snapshots, simulator, crypto. |
| `apps/api` | HTTP and Socket.IO. No trading decisions beyond calling engine services. |
| `apps/worker` | Runs the engine loops. Takes a Postgres advisory lock so only one instance runs ingestion. Graceful shutdown. |
| `apps/web` | UI only. It never decides who receives a copy; it shows server-computed previews and server-confirmed state. |

The browser is not part of the trading path. Closing it changes nothing: the worker reads master orders from the broker and writes child orders. The e2e test (§13.13) starts the real worker process and checks this.

## Pipeline (one master order → N child orders)

1. **Ingestion** (leader worker). The master order book is polled; the Angel order stream is also used. Each observation is normalised and written to `master_order_updates` with a content hash, then turned into `copy_events`. Duplicates from the stream, polling or retries hit unique keys and are dropped. When the worker starts, orders that already exist are **baselined**: recorded but never copied.
2. **Event processing.** `SELECT … FOR UPDATE SKIP LOCKED` on the event and `FOR SHARE` on the configuration row. This serialises with mode switches, which take `FOR UPDATE`. Each event is therefore processed entirely under one configuration version. The processor:
   - calls `resolveRecipients()` (one service: mode, scope, groups, overlaps, eligibility, quantity, risk);
   - stores the recipient **snapshot**: `config_version`, `trading_mode_at_accept` and `execution_mode_at_accept` on the event, and the resolution on each task;
   - creates one `copy_task` per recipient. Unique `(event_id, child_account_id)`. Eligible recipients get QUEUED tasks; ineligible ones get BLOCKED tasks with the reason.
3. **Execution.** Tasks are claimed with `SKIP LOCKED` and a lease. Eligibility and risk are re-checked just before submission (an account may have disconnected). **SUBMITTING is committed before the broker call.** Then:
   - broker acceptance → ACKNOWLEDGED;
   - provable refusal → REJECTED;
   - anything ambiguous (timeout, 5xx, dropped connection after send) → **UNKNOWN**.
4. **Reconciliation.**
   - UNKNOWN tasks are looked up in the child's order book by their deterministic `ordertag`. If found, the task is linked and continues. If the order is still absent after the grace window, the task is re-queued **once**; attempts are bounded. If the book cannot be read, the task stays UNKNOWN and escalates.
   - Open child orders are synced for fills, partial fills, rejections and cancellations.
   - Expired leases on SUBMITTING tasks become UNKNOWN, never a blind retry.
5. **Modify / cancel.** Master modifications and cancellations become MODIFY or CANCEL tasks against the child order linked through `order_mappings`. They reuse the quantity rule recorded when the original order was accepted. A cancel that arrives before the child order was submitted cancels the queued task locally.

### Task state machine

`RECEIVED → VALIDATED → QUEUED → SUBMITTING → ACKNOWLEDGED → PARTIALLY_FILLED → FILLED`, plus the terminal states `REJECTED`, `CANCELLED`, `EXPIRED`, `FAILED` and `BLOCKED`, and the special state `UNKNOWN`. Allowed transitions are defined in `packages/shared/src/state-machine.ts`. Every transition is written to `task_transitions` (and `order_status_history` for orders) with a reason.

## Recipient resolution rules

- **AUTOMATE + ALL_ENABLED**: every child account of the user that is copy-enabled, automation-eligible (opt-in), connected and not blocked.
- **AUTOMATE + SELECTED**: members of the selected AUTOMATION groups plus directly selected AUTOMATION accounts.
- **MANUAL**: only the MANUAL-scope groups and accounts. The AUTOMATION selections are ignored.
- Never included: the master itself, non-child accounts, other users' accounts, disabled groups or members, deleted accounts.
- **Overlap**: a child is a candidate once, whatever the number of groups. When several groups reach it, its settings come from the group with the lowest priority number (then the oldest). The overlap is shown in the preview.
- **Quantity**: member override > account override > group default > 1×. Multiplier rounds down to whole lots; FIXED means a number of lots. The strictest cap among member, account, group and risk settings applies. An order above the cap is **blocked, not shrunk**.
- **Risk** (orders that increase exposure): exchange and product allowlists, max order value, max open exposure, and the daily loss limit. The daily loss limit uses `daily_risk_snapshots`, which the worker fills from broker positions about every 60 s. It only applies when the P&L is reliable; otherwise a `DAILY_LOSS_UNVERIFIABLE` alert is raised.

`recipientHash` is a stable hash of the mode, the scope and the eligible accounts with their rules. Set-mode and activate must send the hash of the preview the user confirmed, plus the `expectedVersion`. If anything changed, the server returns 409 `RECIPIENTS_CHANGED` with the new preview, or `VERSION_CONFLICT`.

## Safety invariants (and where they are enforced)

| Invariant | Enforcement |
|---|---|
| At most one child order per (master event, child) | DB unique constraint plus deterministic order tag |
| Never resubmit an order whose outcome is unknown | SUBMITTING committed before the call; UNKNOWN goes to reconcile by tag |
| A mode switch is atomic for every event | `FOR UPDATE` (switch) against `FOR SHARE` (event processing) on the configuration row |
| Pause or kill never liquidates anything | No code path creates closing orders; tests check that open child orders are untouched |
| Kill switch never auto-resumes | Activation pauses every configuration; release needs the password and resumes nothing |
| No auto-resume of LIVE after a restart | Worker start pauses LIVE configurations (`WORKER_RESTART`) and raises a critical alert |
| LIVE needs explicit authenticated confirmation | `LIVE_TRADING_ALLOWED` env var, password, the typed phrase "ENABLE LIVE TRADING", a non-paper master; the worker also refuses LIVE when the env var is false |
| Users only see their own data | Every query is scoped by `userId`; other users' records return 404 (§13.15) |

## Realtime

The API and the worker call `notify(userId, kind)`, which runs Postgres `NOTIFY ct_realtime`. The API LISTENs and emits `update` to the Socket.IO room `user:<id>`, authenticated with the access JWT. The browser treats each update as a hint and **refetches over REST**. It also refetches everything after a reconnect. A lost socket message therefore never leaves the UI wrong.

## Security

- Passwords: bcrypt.
- Access JWT: 15 minutes, held in memory only.
- Refresh token: httpOnly cookie scoped to `/api/v1/auth`. It is rotated and hashed, grouped in token families, and **reuse revokes the whole family**.
- Broker credentials and session tokens: AES-256-GCM using `CREDENTIALS_ENCRYPTION_KEY`. Never returned to the browser; client codes are masked.
- Winston logs pass through a redactor (keys such as password, pin, totp, token, secret, apikey).
- Helmet, CORS allowlist, rate limiting (20 per minute on auth, 600 per minute per user elsewhere), zod validation on every input, consistent `{error:{code,message,details?}}` error responses.
- Every state change is written to `audit_logs` with sanitised metadata.
