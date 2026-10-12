# Repository inspection report

_Produced before any code was written (spec §16.1), then updated at the end of the build._

## Starting state

| Item | Finding |
|---|---|
| Repository | Empty. The only input was the specification `copy-trading-platform-full-prompt.md`. |
| Existing code / schema / migrations | None. No conflicting conventions to keep. |
| Runtime available | Node 20, PostgreSQL 17 (installed), pnpm 9. No Redis (and none is used, per spec §16.5). |
| Broker access | No Angel One credentials or static IP were available. All broker behaviour is tested against the PAPER simulator and a mock SmartAPI HTTP server. |

Because the repository was empty, the project was scaffolded from scratch (spec §16.2) with the required stack: pnpm workspace, React + Vite web app, Express API, a separate worker, PostgreSQL + Prisma.

## Broker facts checked before building (Angel One SmartAPI)

These were taken from current public Angel One / NSE material while building the project (October 2026). **Check them again before going live.** They are the reason for several design decisions.

| Topic | Finding | Effect on the design |
|---|---|---|
| Authentication | `loginByPassword` with client code, PIN and TOTP. Requests carry `X-PrivateKey`, `X-UserType`, `X-SourceID`, `X-ClientLocalIP`, `X-ClientPublicIP` and `X-MACAddress` headers. Sessions end at midnight. | The adapter logs in each day; a TOTP secret is optional and stored encrypted. Without it, the user types a 6-digit code to reconnect. |
| Static IP | From 1 April 2026, API order placement, modification and cancellation must come from a static IP registered per client. One IP serves one client; it can be shared within a SEBI-defined family only on written request. | Documented in the README and in the UI. `ANGEL_CLIENT_PUBLIC_IP` is a required setting for live trading. |
| Order rate | Angel caps order APIs at about 9 per second per API key. NSE requires algo registration above 10 orders per second. | Token bucket per API key (default 8 per second). A rate-limited order is re-queued with backoff and never duplicated (test §13.17). |
| Market orders | Market and IOC orders are restricted for API/algo use. SmartAPI converts market orders to limit orders with price protection. | `CONVERT_TO_LIMIT` policy (default 0.5% buffer, tick grid), or `BLOCK`. IOC is sent as DAY. |
| Order tag | `ordertag` must be shorter than 20 characters (error AB4008). | Deterministic tags of 18 characters, used to reconcile UNKNOWN orders. |
| Order updates | WebSocket `wss://tns.angelone.in/smart-order-update` with a Bearer JWT; up to 3 connections per client. Order-book polling is the backstop. | Stream plus polling, with deduplication across both (test §13.1). |
| Postback | Configured per API app. The payload carries order fields plus `clientcode`. **No authentication scheme is documented.** | No postback endpoint in V1 (spec §9: "do not invent an authentication scheme"). The stream plus polling replace it. |
| Market timing | SmartAPI order entry is rejected from 3:15 to 3:20 pm (closing auction). | Such rejections surface as REJECTED tasks with the broker's message. |

## Decisions that differ from the suggested folder layout (spec §11)

- Worker logic lives in `packages/engine` (ingestion, event processing, execution, reconciliation, recipient resolution, risk snapshots), not in `apps/worker/src/*`. The API and the tests reuse the **same** recipient-resolution and configuration services. A preview and an executed order can therefore never disagree. `apps/worker` only runs the loops and supervises them.
- Web pages are named by feature (`Configurations.tsx`, `ConfigurationDetail.tsx`, `Activity.tsx` with orders, positions, events and tasks tabs, `Risk.tsx`, `Alerts.tsx`). The spec allows this: "adjust the structure if needed".

## End-of-build status

See [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) for the phase checklist and the test matrix, and [ARCHITECTURE.md](ARCHITECTURE.md) for the design.
