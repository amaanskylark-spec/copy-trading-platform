# Smart live market data, real-time paper P&L and broker rate limits

This document covers how Copy Desk gets market data, values paper positions in real time, and keeps every broker API call within the documented limits. It also lists what was wasteful before this change and how each item was fixed.

Nothing here changes how orders are placed or copied. Market data stays informational and separate from order execution.

---

## 1. Process ownership (single connection owner)

The API and the workers are separate processes and **share no memory**. PostgreSQL is the only channel between them: tables for state, plus `LISTEN/NOTIFY` for wake-ups and pushes. There is no Redis and no in-memory queue that would be the only copy of anything.

| Process | Owns | Never does |
|---|---|---|
| **market-data worker** (`apps/worker/src/market-worker.ts`, advisory lock `872_341_002`) | The **only** broker market-data connection: Angel WebSocket 2.0 plus REST quote and candle polling. Also owns `MarketDataSubscriptionManager`, `QuoteStore` (in-memory quotes), `PaperPnLService`, market alerts and RSS. | Place, modify or cancel orders |
| **copy worker** (`apps/worker/src/worker.ts`, advisory lock `872_341_001`) | Master-order ingestion, the copy task queue, broker order calls, reconciliation | Open any market-data connection |
| **API** (`apps/api`) | REST, Socket.IO, `QuoteCacheService` (a read cache), `PnlLiveCache` (a read cache), authorization of rooms | Talk to the broker market feed (only on-demand historical candles, gated by the same rate limiter) |

**Events between processes:**

| Channel / table | Direction | Purpose |
|---|---|---|
| `market_subscriptions` (TTL 120 s) + `NOTIFY ct_market_demand` | API → market worker | Declares which instruments the open browser views need. The table is the source of truth; the NOTIFY only means "re-sync now". |
| `NOTIFY ct_market` `{t: CompactTick[]}` | market worker → API | Quote updates, coalesced. The API updates its `QuoteCacheService` and fans the ticks out to sockets. |
| `NOTIFY ct_pnl` (≤ 7 KB chunks) | market worker → API | P&L per user/account/group, already valued, carrying `(epoch, seq)` |
| `NOTIFY ct_realtime` | copy worker / API → API | Existing domain events. The market worker also listens, to reload paper fills immediately. |
| `market_data_snapshots`, `paper_pnl_snapshots`, `market_feed_status.info` | market worker → everyone | Periodic checkpoints and health. **Never written per tick.** |

If the API loses its LISTEN connection, `QuoteCacheService` falls back to reloading snapshots every second, and `/market/health` reports the bridge as down.

---

## 2. What was wasteful before (and what changed)

| # | Waste found in the previous build | Fix |
|---|---|---|
| 1 | The Stocks page sent `universe: true`. This streamed and REST-polled all ~500 index constituents while the page was open, and it re-fetched the full page every 30 s. | Virtualized table with metadata pages. Quotes only for the rows on screen. `universe` dropped (§4). |
| 2 | Every quote read in the API loaded **all** snapshot rows (1 s cache). | `QuoteCacheService`: in-memory, updated from `ct_market` ticks, reloaded at most every 15 s while LISTEN is up. |
| 3 | Search filtered an in-memory list on each keystroke (180 ms debounce, no abort). | Server-side indexed search (pg_trgm GIN on symbol and name), exact → prefix → partial ranking, result limit, 300 ms debounce, `AbortController`. |
| 4 | Dashboard index cards polled every 30 s on top of the stream. | One REST snapshot (refetched on reconnect) plus live ticks from the worker's permanent `system:index-cards` subscription. |
| 5 | The historical candle limiter allowed more than the official 2/s and 40/min. | Policy table from the official docs (§5). |
| 6 | HTTP 403 "exceeding rate limit" from SmartAPI was treated as an auth failure. | Rate-limit text is checked before the 401/403 → AUTH mapping (adapter and market provider). |
| 7 | One token bucket per adapter, shared by orders and reads. | Separate lanes per provider and endpoint group. Orders have their own budget. |
| 8 | The universe sweep (REST) also ran while the market was closed. | The REST poll only covers instruments in the manager's desired set, with backend consumers first. |
| 9 | `paper.ts` assumed a `?? 100` price when no quote existed. | P&L never invents a price: an unpriced position is reported as `PARTIAL` and excluded from unrealized. |
| 10 | Paper P&L existed only as per-request calculations, not in real time. | `PaperPnLService` (§6). |

---

## 3. MarketDataSubscriptionManager

File: `apps/worker/src/market-data/subscription-manager.ts`. It lives in the market worker, the only place that subscribes to the broker.

- **Registry key** `provider|exchange|token`. Each entry tracks:
  - its consumers (id → kind and mode);
  - its state: `ACTIVE`, `GRACE` or `DEFERRED`;
  - `createdAt` and `lastAccessAt`.

  The latest quote, received time and quality live next to it in `QuoteStore`.
- **Consumer kinds:**
  - `POSITION`: `position:<accountId>`, from open paper positions.
  - `ALERT`: `alert:<id>`.
  - `INDEX`: `system:index-cards`.
  - `DETAIL`: the stock detail page (SNAP mode).
  - `VISIBLE`: rows on screen and searched/selected instruments.
  - `WATCHLIST` and `UNIVERSE`: legacy views.
- **Shared and ref-counted.** One broker subscription per instrument. Its mode is the highest mode any consumer needs (SNAP > QUOTE > LTP), and it drops back when that consumer leaves. SmartAPI counts each token×mode pair separately.
- **Grace release.** When the last consumer leaves, the entry is unsubscribed only after `MARKET_UNSUBSCRIBE_GRACE_SECONDS` (default 30). The browser adds its own grace (15 s) and ignores rows that only flashed past during a fast scroll.
- **Never dropped.** An entry with a POSITION or ALERT consumer stays subscribed whatever the browser does.
- **Capacity.** The cap is `min(MARKET_STREAM_MAX_SUBSCRIPTIONS, provider WebSocket policy)`; for Angel that is 1000 tokens per session. Entries are ranked by `MARKET_SUBSCRIPTION_PRIORITY` (default `POSITION,ALERT,INDEX,DETAIL,VISIBLE,WATCHLIST,UNIVERSE`). Whatever does not fit is **DEFERRED**:
  - it is not streamed;
  - `/market/quotes` reports `liveSlot: "DEFERRED"`;
  - the UI says "Live data unavailable" or shows the cached price as **Stale**, never as Live.
- **Diff-based sync.** Sources (`indices`, `alerts`, `positions`, `frontend`) are re-synced every 500 ms when woken by NOTIFY, and every 5 s otherwise. An unchanged set costs nothing.
- **Status.** Exposed through `market_feed_status.info.subscriptions`, readable at `GET /market/subscription-status`.

---

## 4. Visible-only Stocks page and search

- `GET /market/instruments?index&sector&q&sort&dir&page&pageSize≤200` returns **metadata only** (no price fields).
- The page is a virtualized table (`useVirtualRange`, fixed 40 px rows, overscan `VITE_STOCKS_OVERSCAN`, default 8) that loads pages through `InstrumentPager`:
  - a page is never requested twice;
  - changing a filter aborts obsolete requests;
  - pages are cached per filter, so revisiting is free.
- An `IntersectionObserver` sentinel loads the next page on demand. Another observer, plus `visibilitychange`, treats the table as invisible when it is scrolled away or the tab is hidden.
- The page makes **one** registration with the client `LiveStore` for the rows that are **actually visible** (not overscan). The `LiveStore`:
  - fetches `/market/quotes?keys=` (≤ 100 keys, cache only, never calls the broker) for visible rows missing from its cache;
  - declares the union of visible instruments over the single socket (`market:subscribe`, debounced and sent only when it changes);
  - pushes ticks to the affected rows only (`useSyncExternalStore` per key, memoized rows, no page re-render).
- Each row shows a skeleton until its quote arrives, then the price with its own time and a Live / Stale / Last session / Delayed badge.
- **Search** is server-side and indexed. The Stocks page passes `q` to `/market/instruments`; the typeahead uses `/market/stocks/search`, and `/market/instruments/search` returns ranked metadata. Input is debounced 300 ms, the previous request is aborted, and only visible results are priced. Release follows the same grace rules.
- **Reconnect:** the socket re-declares the visible set once (the server treats a new socket id as new), visible quotes are refetched, and P&L rooms are re-joined. Duplicates are impossible because the declared set is a set.
- **Disconnect:** every price that was Live is shown as **Stale** ("live connection lost") until the connection returns.

**Measured** (`tests/perf/api-usage.test.ts` → `docs/measurements/api-usage.json`). Session: first screen → fling through 2,500 rows → read 3 screens at the bottom → back to the top → 2 searches.

| Metric | New | Old |
|---|---|---|
| Quote keys requested by the browser | **64** | 50 rows × every page visited, plus a 30 s refetch |
| Max instruments declared to the server | **64** | ~500 (universe) |
| Broker subscriptions (Stocks + index cards + 5 positions) | **36** | ~525 |
| Broker REST quote calls per poll cycle | **1** | 11 |

---

## 5. Rate limits

`BrokerRateLimitManager` (`packages/broker-adapter/src/rate-limit-manager.ts`) handles **every** broker REST call: orders, order details, order book, positions, quotes, candles, login and profile.

- **Lanes** are keyed `provider | endpoint group | client code`. Orders and market data are different lanes, so a flood of UI quote requests can never use the order budget.
- **Priorities:** CRITICAL (orders) > HIGH (reconciliation, backend quotes for positions and alerts) > NORMAL > LOW (UI). LOW may use only `lowPriorityShare` of a window, so reconciliation always has headroom.
- **Bounded queues:** a full queue evicts lower-priority waiters; waits are capped (`maxWaitMs`). Concurrency is capped per lane. Quotes are batched up to the documented 50 tokens per request.
- **Retries:** reads use `retry: 'safe'` with jittered exponential backoff that honours `Retry-After`. Order mutations use `retry: 'never'`. An order with an unknown outcome is reconciled, **never resubmitted**.
- **429 or "Access denied because of exceeding rate limit" (HTTP 403):** the lane pauses for Retry-After (or a backoff) and the event is counted.
- **Circuit breaker:** 5 consecutive failures open the circuit for 15 s, then one trial request is allowed (half-open). It applies only to market-data and read lanes, never to orders.
- **Metrics:** usage per window, 429 count, retries, rejections, queue depth, in-flight requests and circuit state. Exposed through `/market/health` (worker and API lanes); client codes are masked.
- **WebSocket limits** (Angel: 3 connections, 1000 token×mode subscriptions, 10 s heartbeat) are enforced centrally by the subscription manager's capacity.

### Default limits (official documentation)

**Angel One SmartAPI** (verified against https://smartapi.angelone.in/docs/RateLimit). Limits are per client code; going over returns HTTP 403 *"Access denied because of exceeding rate limit"*.

| Group | Endpoints | /s | /min | /h | Notes |
|---|---|---|---|---|---|
| `orders` | placeOrder, modifyOrder, cancelOrder (cumulative) | 9 | 500 | 1000 | CRITICAL; never retried; no circuit |
| `orderDetails` | order/v1/details | 10 | 500 | 5000 | Reconciliation (HIGH) |
| `orderBook`, `tradeBook`, `positions`, `holdings` | getOrderBook, getTradeBook, getPosition, getHolding | 1 | – | – | |
| `ltp`, `quote` | getLtpData, market/v1/quote | 10 | 500 | 5000 | Quote batch ≤ 50 tokens; LOW share 60 % |
| `candles` | getCandleData | 2 | 40 | 2000 | LOW share 75 % |
| `login`, `session` | loginByPassword, generateTokens | 1 | – | 1000 (tokens) | |
| `profile`, `funds` | getProfile, getRMS | 3, 2 | – | 1000 (profile) | |
| WebSocket 2.0 | smart-stream | 3 connections | 1000 subscriptions | | Each token×mode counts separately |

Separately, Indian regulations from 1 April 2026 require a registered static IP and allow at most 10 orders per second for API orders. `ANGEL_MAX_ORDERS_PER_SECOND` (default 8) can only **tighten** the order lane.

| Provider | Orders | Source |
|---|---|---|
| Zerodha Kite | 10/s, 400/min, 5000/day | kite.trade docs (API rate limit) |
| Fyers | 10/s, 200/min | Fyers API v3 docs |
| Dhan | 10/s, 250/min, 1000/h, 7000/day | DhanHQ docs |
| Upstox | 10/s | Not verified in detail; set `BROKER_RATE_LIMITS` if your plan differs |

Overrides use JSON, for example `BROKER_RATE_LIMITS={"ANGEL_ONE":{"quote":{"perSecond":5}}}`. They are validated at start-up: unknown providers or fields, and non-positive numbers, fail loudly.

---

## 6. Real-time paper P&L

**Pipeline**, inside the market worker for each accepted quote:

1. `QuoteStore.apply` validates the instrument identity and exchange timestamp; older data is rejected.
2. `PaperPnLService.onQuote(key)` is an O(1) lookup: instrument → accounts with an **open** position in it. A tick nobody holds costs nothing.
3. The affected accounts are revalued, coalesced every `PAPER_PNL_PUBLISH_MS` (default 1 s).
4. User totals are built over **distinct** accounts; group totals over distinct members.
5. `NOTIFY ct_pnl`; the API fans out to `pnl:user:<id>`, `pnl:account:<id>` and `pnl:group:<id>`.

**Math** (`packages/engine/src/paper-pnl.ts`), all in `Prisma.Decimal`:
- Positions are rebuilt from paper **fills** (`orders.filled_quantity × average_fill_price`, `is_paper = true`), never from requested quantities.
- Average-cost method. Adding re-weights the average. Reducing realizes (exit − avg) × qty for longs, or (avg − exit) × qty for shorts. A fill that crosses zero closes the old side and opens the remainder at the fill price (reversal).
- Unrealized: long (LTP − avg) × qty × multiplier; short (avg − LTP) × |qty| × multiplier. Total = realized + unrealized − charges.
- Realized P&L and charges are bucketed by the IST date of the fill. Charges are optional estimates (`PAPER_CHARGES_BPS`, `PAPER_CHARGES_PER_ORDER`; 0 by default).

**Valuation status:**

| Status | Meaning |
|---|---|
| `LIVE` | Every open position is priced by a live quote |
| `CLOSE` | Market closed; priced at the last traded price |
| `STALE` | A quote stopped updating; the last valuation is kept and marked |
| `PARTIAL` | A position has no price yet and is excluded; no price is invented |
| `FLAT` | No open positions |

**Persistence:** a checkpoint every `PAPER_PNL_SNAPSHOT_SECONDS` (default 30), plus one on shutdown, into `paper_pnl_snapshots`. There is one row per account per IST trading date, written only when its content hash changed. Fills stay the source of truth: realized P&L is always recomputable, and a checkpoint can never lose a fill.

**Restart recovery** (`apps/worker/src/recovery/restore.ts`) runs **before** the stream connects, so the first subscribe request already covers positions and alerts:
1. Last quotes are loaded from snapshots.
2. Positions are rebuilt from fills, giving POSITION consumers.
3. Active alerts give ALERT consumers.
4. Index cards give INDEX consumers.
5. Still-valid browser rows give VISIBLE and DETAIL consumers.

**Read models** (`/paper/pnl/summary|accounts|groups|history`, `/paper/pnl/accounts/:id/positions`) combine the checkpoints with the API's `PnlLiveCache` (the latest `ct_pnl` push). Filters are pure reads: they never subscribe and never request market data. Group rows overlap by design (an account can be in two groups), but **totals never double count**. `engineOffline` is true when the market worker's heartbeat is older than 20 s or P&L is disabled; the UI then shows the last checkpoint with a warning.

---

## 7. Socket rooms

| Room | Joined by | Authorization | Payload |
|---|---|---|---|
| `market:<EXCHANGE>:<SYMBOL>` | `market:subscribe {keys, snap}` (one call for the whole visible set) | Authenticated socket; market data is not user-private | `market:quotes {e, s, t}`: one batch per socket every 250 ms with the newest tick per instrument |
| `pnl:user:<userId>` | Automatically on connect | The socket's own user | `pnl:update` (`PnlUserMessage`, may be split into parts) |
| `pnl:account:<id>` | `pnl:join {scope:'account', id}` | The account must belong to the user (DB check) | `pnl:account`, `pnl:positions` |
| `pnl:group:<id>` | `pnl:join {scope:'group', id}` | The group must belong to the user (DB check) | `pnl:group` |

Every message carries `e` (engine epoch) and `s` (sequence). Clients drop anything older than what they already have.

---

## 8. Configuration reference

| Variable | Default | Effect |
|---|---|---|
| `BROKER_RATE_LIMITS` | – | JSON overrides of §5 |
| `MARKET_QUOTE_RATE_PER_SEC` | 2 | REST quote poll ceiling for the market worker |
| `MARKET_STREAM_MAX_SUBSCRIPTIONS` | 1000 | Subscription cap (also limited by the provider WebSocket policy) |
| `MARKET_UNSUBSCRIBE_GRACE_SECONDS` | 30 | Release grace after the last consumer leaves |
| `MARKET_SUBSCRIPTION_PRIORITY` | `POSITION,ALERT,INDEX,DETAIL,VISIBLE,WATCHLIST,UNIVERSE` | Order kept when over capacity |
| `PAPER_PNL_ENABLED` | true | Real-time paper valuation in the market worker |
| `PAPER_PNL_PUBLISH_MS` | 1000 | Push coalescing interval |
| `PAPER_PNL_SNAPSHOT_SECONDS` | 30 | Checkpoint interval |
| `PAPER_PNL_RELOAD_SECONDS` | 10 | Fallback check for new fills (NOTIFY wakes it sooner) |
| `PAPER_CHARGES_BPS` / `PAPER_CHARGES_PER_ORDER` | 0 / 0 | Optional estimated charges |
| `VITE_STOCKS_OVERSCAN` / `VITE_STOCKS_RELEASE_GRACE_MS` | 8 / 15000 | Build-time Stocks page tuning |

---

## 9. Limitations

- Live-broker P&L is not part of this module. Only paper fills are valued, so paper and live never mix.
- Stocks page sorting is by symbol or name. Sorting by price would need quotes for the whole list, which is exactly what this design avoids; use Top Gainers & Losers for price ranking.
- Charges are estimates only when configured. Exact statutory charges depend on the broker and the segment.
- Without an Angel One market-data account, no prices are shown, and P&L is `PARTIAL` (positions unpriced). Nothing is simulated.
