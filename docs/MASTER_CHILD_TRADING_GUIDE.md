# Copy Desk — Master & Child Trading Guide

> **Last updated: 2026-12-03** · Applies to commit `c71765b` and later · Written from the actual source code and UI of this repository.

This guide explains, step by step and in simple English, how to use Copy Desk to copy orders from **one master account** to **many child accounts**. It covers paper (simulated) trading and live Angel One trading.

Every button name, page name and error code below was checked in the source code. Where a feature does **not** exist yet, the guide says so plainly. Do not rely on anything in this guide that is marked **Not Implemented**.

> [!WARNING]
> **Live trading uses real money.** A master order that succeeds does **not** guarantee that every child order succeeds. Each child order can be blocked, rejected by the broker or end up in an unknown state. You must check every child account after every live trade.

> [!IMPORTANT]
> Copy Desk is built for **personal use**: your own accounts, or accounts you are legally authorised to operate. Copying trades into other people's accounts (customers, clients, or family members who have not given you formal authority) can require registration, broker permission and legal review in India. Copy Desk does not do this for you, and **customer live copying is not enabled by default**. See [§12.1](#121-regulatory-broker-and-authorisation-requirements).

---

## Table of contents

1. [Project inspection: what was checked](#1-project-inspection-what-was-checked)
2. [Getting started](#2-getting-started)
3. [Master account setup](#3-master-account-setup)
4. [Child account setup](#4-child-account-setup)
5. [Groups](#5-groups)
6. [Copy Trading configuration](#6-copy-trading-configuration)
7. [Automate mode](#7-automate-mode)
8. [Manual Selection mode](#8-manual-selection-mode)
9. [Placing a trade from the Stocks page](#9-placing-a-trade-from-the-stocks-page)
10. [Trading from the Angel One app or website](#10-trading-from-the-angel-one-app-or-website)
11. [Paper trading walkthrough (Master + 3 children)](#11-paper-trading-walkthrough-master--3-children)
12. [Live trading walkthrough](#12-live-trading-walkthrough)
13. [Paper P&L dashboard](#13-paper-pl-dashboard)
14. [Exiting paper positions](#14-exiting-paper-positions)
15. [Order and position management](#15-order-and-position-management)
16. [Risk controls and the kill switch](#16-risk-controls-and-the-kill-switch)
17. [Market data features](#17-market-data-features)
18. [Troubleshooting](#18-troubleshooting)
19. [Diagrams](#19-diagrams)
20. [FAQ](#20-faq)
21. [Feature matrix](#21-feature-matrix)
22. [Glossary](#22-glossary)
23. [Source-code index](#23-source-code-index)

---

## 1. Project inspection: what was checked

This guide is based on a read-only inspection of the repository on 2026-12-03. Nothing was changed, and no orders were placed while writing it.

| Area | Files inspected |
|---|---|
| Routes and navigation | `apps/web/src/main.tsx`, `apps/web/src/components/Layout.tsx` |
| Accounts | `apps/web/src/pages/Accounts.tsx`, `apps/api/src/modules/accounts/routes.ts`, `packages/shared/src/brokers.ts`, `packages/engine/src/brokers.ts` |
| Groups | `apps/web/src/pages/Groups.tsx`, `GroupDetail.tsx`, `apps/api/src/modules/groups/routes.ts` |
| Copy configurations | `apps/web/src/pages/Configurations.tsx`, `ConfigurationDetail.tsx`, `components/ModeControl.tsx`, `components/ActivateDialog.tsx`, `apps/api/src/modules/copy-configurations/routes.ts`, `packages/engine/src/configuration-service.ts` |
| Copy engine | `packages/engine/src/master-watcher.ts`, `ingestion.ts`, `event-processor.ts`, `recipient-resolution.ts`, `executor.ts`, `reconciler.ts`, `simulator.ts`, `risk-snapshots.ts`, `apps/worker/src/worker.ts` |
| Quantity rules | `packages/shared/src/quantity.ts` |
| Paper broker | `packages/broker-adapter/src/paper.ts` |
| Orders, positions, activity | `apps/web/src/pages/Activity.tsx`, `apps/api/src/modules/orders/routes.ts` |
| Simulator | `apps/web/src/pages/Simulator.tsx`, `apps/api/src/modules/dashboard/routes.ts` |
| Risk and kill switch | `apps/web/src/pages/Risk.tsx`, `components/KillSwitch.tsx`, `apps/api/src/modules/risk/routes.ts` |
| Paper P&L | `apps/web/src/components/pnl/PaperPnlPanel.tsx`, `apps/api/src/modules/paper-pnl/*`, `packages/engine/src/paper-pnl.ts`, `packages/shared/src/pnl.ts` |
| Market data | `apps/web/src/pages/market/StockDetail.tsx`, `MarketDataSettings.tsx`, `apps/worker/src/market-worker.ts`, `docs/MARKET_DATA_PNL_RATE_LIMITS.md` |
| Schemas and enums | `packages/shared/src/schemas.ts`, `enums.ts`, `packages/database/prisma/schema.prisma` |
| Setup | `README.md`, `docs/DATABASE_AND_ACCOUNTS_SETUP.md`, `package.json`, `apps/*/package.json`, `.env.example` |

**The most important findings:**

| Topic | What the code actually does |
|---|---|
| Placing a master order inside Copy Desk | Only on **System → Paper simulator**, and only for a **Paper** master account. The Stocks pages have **no BUY/SELL ticket**. |
| Live master orders | You place them **at the broker** (Angel One app, website or another platform). The worker detects them by polling the master's order book (plus Angel One's order-update WebSocket). |
| Exiting positions | There is **no "Exit" button**. To exit, you place an opposite order on the master. It is copied to the children like any other order. |
| Kill switch | Pauses every configuration and blocks queued child orders. It **never cancels open orders and never squares off positions**. |
| Virtual capital, funds, margin | **Not implemented.** No field or display exists for them. |
| Paper P&L | Calculated on the server by the market-data worker from **fills**. It keeps running with the browser closed. |

---

## 2. Getting started

### 2.1 What runs where

Copy Desk has four processes. All of them talk only through PostgreSQL; there is no Redis.

| Process | Start command (development) | What it does | Must it run? |
|---|---|---|---|
| **API** | `pnpm dev:api` | REST API on `/api/v1`, Socket.IO, login | Yes |
| **Copy worker** | `pnpm dev:worker` | Detects master orders and places, modifies, cancels and reconciles child orders | **Yes. Without it nothing is copied.** |
| **Web UI** | `pnpm dev:web` | React app on http://localhost:5173 | Yes (or use single-port mode, below) |
| **Market-data worker** | `pnpm dev:market` | Live quotes, market alerts, news and **paper P&L valuation** | Optional, but needed for live prices and live unrealized P&L |

Without the watch mode, the commands are: `cd apps/api && pnpm start`, `cd apps/worker && pnpm start`, and `cd apps/worker && pnpm start:market`. Production uses the systemd units in `infra/systemd/` (`copy-desk-api`, `copy-desk-worker`, `copy-desk-market`).

### 2.2 First-time setup

**Prerequisites:** Node ≥ 20.10, pnpm 9 and PostgreSQL ≥ 14.

1. Copy the environment file:
   ```bash
   cp .env.example .env
   ```
2. In `.env`, fill in **`JWT_ACCESS_SECRET`** and **`CREDENTIALS_ENCRYPTION_KEY`**. The commands to generate them are in `.env.example`. Never share these values, and never commit `.env`.
3. Create the databases and run migrations. The quickest way is:
   ```bash
   ./scripts/setup-local-db.sh
   ```
   It installs PostgreSQL if needed, creates the `copytrader` and `copytrader_test` databases, migrates them and seeds demo data. To do it by hand instead:
   ```bash
   pnpm install
   pnpm db:generate
   pnpm db:migrate          # prisma migrate deploy on DATABASE_URL
   pnpm db:migrate:test     # same migrations on TEST_DATABASE_URL
   pnpm db:seed:demo        # optional demo data
   ```
4. Start the processes, each in its own terminal:
   ```bash
   pnpm dev:api
   pnpm dev:worker
   pnpm dev:web
   pnpm dev:market          # optional
   ```
5. Open http://localhost:5173.

**Single-port alternative:** run `pnpm --filter @ct/web build` and set `WEB_DIST_DIR=../web/dist` in `.env`. The API then serves the UI on **http://localhost:4000**, and you don't need `dev:web`.

For Supabase instead of local PostgreSQL, see `docs/DATABASE_AND_ACCOUNTS_SETUP.md`, Part 2B.

### 2.3 Important environment variables

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | — | PostgreSQL connection string |
| `JWT_ACCESS_SECRET` | — | Signs login tokens (secret) |
| `CREDENTIALS_ENCRYPTION_KEY` | — | Encrypts broker credentials (secret). If you lose it, every broker credential must be re-entered. |
| `ALLOW_REGISTRATION` | see `.env.example` | Set it to `false` once you have created your login |
| `LIVE_TRADING_ALLOWED` | **`false`** | Server-wide master switch for live orders. While it is `false`, no live order can ever be sent. |
| `MAX_COPY_DELAY_SECONDS` | `60` | A copy that cannot be sent within this many seconds is blocked as `STALE` |
| `MAX_TASK_ATTEMPTS` | `3` | Retries for clearly retryable broker errors |
| `ANGEL_MASTER_POLL_MS` | `3000` | How often an Angel One master's order book is polled |
| `PAPER_MASTER_POLL_MS` | `500` | Poll interval for a paper master |
| `PAPER_AUTO_FILL_MS` | `1500` | Paper **child** orders fill automatically after this many ms |
| `ANGEL_CLIENT_PUBLIC_IP` / `ANGEL_CLIENT_LOCAL_IP` / `ANGEL_MAC_ADDRESS` | — | Must match your registered static IP setup (Angel One) |
| `WEB_DIST_DIR` | unset | Single-port mode |
| `MARKET_*`, `PAPER_PNL_*` | see `.env.example` | Market-data and P&L tuning. All of them are explained in `docs/MARKET_DATA_PNL_RATE_LIMITS.md`. |

### 2.4 Log in

1. Open the app. You will see **Sign in**.
2. **First time:** click **Create one**, enter your email, a password (at least 10 characters, with a letter and a number) and an optional name, then click **Create account**.
3. **Demo data:** if you ran `pnpm db:seed:demo`, you can sign in as `demo@example.com` / `DemoPass#2026`. This is a local demo login only; never use it on a server that others can reach.
4. On a server, set `ALLOW_REGISTRATION=false` afterwards and restart the API.

### 2.5 Check that the worker is running

Look at the **header bar** at the top of every page:

| Header shows | Meaning |
|---|---|
| **Worker running** | The copy worker sent a heartbeat recently. Hover over it to see the last heartbeat time. |
| **Worker offline** | No recent heartbeat. **Nothing will be copied.** Start `pnpm dev:worker`. |
| **Live updates** / **Updates paused** | Whether the browser's real-time connection to the API is up |
| **Copying paused (no active configuration)** | No configuration is active |
| **N active configuration(s) · paper only** or **· N LIVE** | How many configurations are active, and whether any of them is live |
| **KILL SWITCH ACTIVE** | The global kill switch is on |

You can also check this from the command line: `curl http://localhost:4000/api/v1/readiness`. The response includes `worker.healthy`. The header polls the same endpoint every 10 seconds. The **Dashboard → Worker** panel lists every worker and when it was last seen.

### 2.6 Check market data

Market data is optional and separate from order execution.

1. Add and connect an **Angel One** account (master or child) on **Accounts**.
2. Go to **Settings → Market data source**. Under **Angel One account used for market data**, choose the account and click **Save**.
3. **Feed status** on the same panel shows the feed state, the last tick, the last REST call and how many instruments are subscribed.
4. From the command line: `curl -b <cookie> http://localhost:4000/api/v1/market/health`, or open **Markets → Market Overview**.

Without a market-data account, no prices are shown, and paper P&L shows **Partially priced** for open positions. Copy Desk never invents prices.

### 2.7 Market open or closed

Copy Desk follows NSE hours, **09:15–15:30 IST**, and a holiday calendar (you can add dates with `MARKET_EXTRA_HOLIDAYS`).

- Market pages show a market-status badge (open, pre-open or closed).
- Quotes are labelled **Live**, **Delayed**, **Last session** (market closed, last stored value) or **Stale** (market open, but the value stopped updating).
- **Paper trading works at any time.** The paper simulator does not check market hours. Live orders are subject to the broker's and the exchange's hours and rules.

---

## 3. Master account setup

The **master** is the account whose orders are copied. A configuration has exactly one master. A master can never be a child or a group member.

### 3.1 Paper master

1. Open **Trading → Accounts**. The page title is **Broker accounts**.
2. Click **Add account**. The **Add broker account** dialog opens.
3. Set **Broker** to **Paper (simulated)**.
4. Set **Role** to **Master (source of orders)**.
5. **Client code:** any label made of letters, numbers, `-` or `_`, 2–32 characters long. For example: `PMASTER`.
6. **Display name (optional):** for example `Master Paper`.
7. Click **Add account**.
8. **Check it:** the account appears in the table with Role **Master** and Connection **Connected**. Paper accounts are connected immediately and need no credentials.
9. Use the **Master** tab on the Accounts page to show only master accounts.

> **Virtual capital:** this is **Not Implemented**. Paper accounts have no starting capital, funds or margin. Paper orders are never rejected for lack of funds. Use the risk limits ([§16](#16-risk-controls-and-the-kill-switch)) to cap order size and exposure.

**Enabling a master:** a master has no "copying" switch. It becomes a source of copies when it is the master of a configuration that you **activate** ([§6](#6-copy-trading-configuration)). The worker only watches master accounts that belong to at least one configuration.

### 3.2 Live Angel One master

> [!WARNING]
> An Angel One master connected to an **active LIVE configuration** causes real orders in your child accounts whenever you trade in the master.

**Before you start, get these from Angel One, for each account:**

1. **Static IP.** From 1 April 2026, broker API orders must come from a static IP registered for that client in the broker's API app. A static IP may be shared only within a SEBI-defined family, on request to the broker. This is a broker and exchange rule, not a Copy Desk rule.
2. **SmartAPI key.** At smartapi.angelone.in → *My Profile → My APIs*, create a **Trading API** app and register your server's static IP as the primary IP. Copy the **API key**.
3. **TOTP.** At smartapi.angelbroking.com/enable-totp, enable TOTP and copy the **secret key** shown next to the QR code. Storing it is optional (see step 9 below).
4. Your **client ID** (client code) and **MPIN**.

Also set these in `.env` on the server: `ANGEL_CLIENT_PUBLIC_IP` (the registered static IP), `ANGEL_CLIENT_LOCAL_IP` and `ANGEL_MAC_ADDRESS`.

**In Copy Desk:**

1. Go to **Accounts → Add account**.
2. Set **Broker** to **Angel One (SmartAPI)**.
3. Set **Role** to **Master (source of orders)**.
4. **Client code:** your Angel One client ID.
5. **Display name (optional):** leave it empty to use the name from your broker profile. If you type a name, it is pinned and never overwritten by the broker.
6. **SmartAPI key:** paste the API key.
7. **PIN / MPIN:** your MPIN.
8. **TOTP secret (optional):** paste the secret if you want one-click reconnects. If you leave it empty, you will type a 6-digit code every time you connect.
9. Click **Add account**. The account appears with Connection **Not verified**.
10. Click **Connect** on the row. The **— connection** dialog opens.
11. If no TOTP secret is stored, type the code from your authenticator app into **TOTP code (6 digits)**.
12. Click **Connect & verify**.
13. **Check it:** Connection becomes **Connected**. Copy Desk checks that the broker profile's client code matches the one you entered. If you logged in to a different account, you get *"You logged in to a different Angel One account…"*.

Credentials are encrypted on the server (`CREDENTIALS_ENCRYPTION_KEY`) and are never sent back to the browser.

**Reconnecting an expired session:**

- Angel One sessions end every day (around midnight IST). When the worker sees an authentication error, the account becomes **Expired** and you get a critical alert, `BROKER_SESSION_EXPIRED`. While a master is not connected, its orders **cannot be detected** (alert `MASTER_DISCONNECTED`).
- To reconnect: **Accounts → Connection** (or **Connect**) **→ Reconnect**. Type a TOTP code if no secret is stored.
- **There is no automatic scheduled reconnect.** Storing the TOTP secret only saves you from typing the code. You must still click **Reconnect** each trading day. (The Dhan credential hint says "daily reconnects are automatic"; see [§21](#21-feature-matrix), *Discrepancies*.)
- **Disconnect** in the same dialog ends the stored session.
- **Settings → Replace … API credentials** replaces the key, PIN or secret, and ends the current session.

### 3.3 Other brokers as master

Zerodha (Kite Connect), Upstox, Fyers and Dhan are supported the same way. Zerodha, Upstox and Fyers use **Login with …** (a browser login at the broker) instead of a TOTP code. Fyers also has **Renew session**, which uses a stored refresh token. The details are in `docs/DATABASE_AND_ACCOUNTS_SETUP.md`, Part 4.

---

## 4. Child account setup

A **child** receives copies of the master's orders.

### 4.1 Adding a child

**Paper child:** **Accounts → Add account**. Set **Broker** to **Paper (simulated)** and **Role** to **Child (receives copies)**, enter a **Client code** (for example `PCHILDA`) and a **Display name** (for example `Child A`), then click **Add account**. It is connected immediately.

**Live child (Angel One):** the same steps as for the Angel master in [§3.2](#32-live-angel-one-master), with **Role** set to **Child (receives copies)**. Then click **Connect → Connect & verify**. Each Angel One child needs **its own** SmartAPI key, **its own** static-IP registration and its own session.

**Checkbox: "Eligible for “Automate — all enabled accounts”".** This is shown for children only and is **off by default**. Tick it if this child should receive copies when a configuration uses **Automate — all enabled accounts**. You can change it later under **Settings → Include in “all enabled accounts”**.

### 4.2 Child settings

Click **Settings** on the child's row.

| Setting | What it does |
|---|---|
| **Copying enabled** | The master switch for this child. When it is off, the child never receives copies. It is the same as the switch in the **Copying** column. |
| **Include in “all enabled accounts”** | Whether the child is used by *Automate — all enabled accounts* |
| **Risk block** + **Block reason** | Blocks all copies to this account, with a note explaining why |
| **Account quantity override → Rule** | **No override** / **Multiplier** / **Fixed lots**. Overrides the group default. A **group-member** override still wins over it. |
| **Account risk limits** | **Max qty per order**, **Max open exposure (₹)**, **Max daily loss (₹)** |
| **Replace … API credentials** | Real brokers only. Replacing the credentials ends the current session. |
| **Delete account…** → **Confirm delete** | Removes the account (see [§4.6](#46-removing-an-account)) |

For master accounts, Settings shows only the name and the credentials.

### 4.3 Eligibility: when a child can receive copies

The Accounts table shows **Eligible**, **Not eligible** or **Blocked** for each child, plus *in “all enabled”* if the child is opted in to Automate-all.

A child is **copy-eligible** only when **all four** of these are true (`apps/api/src/modules/accounts/routes.ts`):

1. Role is **Child**.
2. **Copying enabled** is on.
3. **Risk block** is off.
4. Connection is **Connected**.

When an order arrives, the engine also checks the order itself: group and member enabled, allowed exchange and product, quantity caps, order value, exposure and daily loss. See [§7.3](#73-who-is-skipped-and-why).

### 4.4 Multipliers and fixed lots

How the child quantity is calculated (`packages/shared/src/quantity.ts`):

- **Multiplier:** child quantity = `floor(master quantity × multiplier ÷ lot size) × lot size`.
- **Fixed lots:** child quantity = `lots × lot size`, whatever the master quantity is. For cash equity, 1 lot = 1 share.
- **Which rule applies** (the most specific one wins):
  1. the **member** override (this account inside the group);
  2. the **account** override (Accounts → Settings);
  3. the **group** default;
  4. the **system** default, which is 1×.
- **Caps are never overridden:** the strictest cap of member, account, group and configuration risk settings applies. If the calculated quantity is **above a cap, the copy is BLOCKED (`QTY_ABOVE_MAX`). It is never silently reduced.**
- If rounding gives 0 (for example 0.5 × 1 lot of 75), the copy is **BLOCKED (`QTY_ZERO_AFTER_ROUNDING`)**.

### 4.5 Funds, margin and connection status

| Item | Status |
|---|---|
| Funds or margin display | **Not Implemented.** Copy Desk does not read or show broker funds or margin. A live child order can be rejected by the broker for insufficient margin; you see this as **REJECTED** with the broker's message. |
| Connection status | Shown in the **Connection** column: **Not verified**, **Connected**, **Disconnected**, **Expired** or **Error**. The broker's message is shown under the badge. |

### 4.6 Removing an account

**Settings → Delete account… → Confirm delete.** This is a **soft delete**: the stored credentials and sessions are wiped, and the order and copy history is kept. The server refuses with **`ACCOUNT_IN_USE`** if the account is the master of any (not deleted) configuration, and with **`PAUSE_REQUIRED`** if it is a child selected in an active configuration. The error names the blocking configurations and links to them. A configuration's master cannot be changed, so to delete a master account: open each listed configuration → **Pause** (if active) → **Delete configuration → Delete…**, then delete the account. To delete a child, pausing the listed configurations is enough.

### 4.7 Example setup

| Display name | Broker | Role | Client code | Copying enabled | In "all enabled" | Rule (account override) |
|---|---|---|---|---|---|---|
| Master Paper | Paper (simulated) | Master | `PMASTER` | — | — | — |
| Child A | Paper (simulated) | Child | `PCHILDA` | On | On | No override (uses the group) |
| Child B | Paper (simulated) | Child | `PCHILDB` | On | On | Multiplier 2 |
| Child C | Paper (simulated) | Child | `PCHILDC` | On | On | Multiplier 0.5 |
| Child D | Paper (simulated) | Child | `PCHILDD` | **Off** | On | — (never receives copies while off) |

### 4.8 Settings that must be right for copying to work

| # | Requirement | Where |
|---|---|---|
| 1 | The copy worker is running (header shows **Worker running**) | Terminal / systemd |
| 2 | The master is **Connected** | Accounts |
| 3 | The child is **Connected**, **Copying enabled** is on and **Risk block** is off | Accounts |
| 4 | The child is in the configuration's recipient scope: opted in (Automate-all), or in a selected group/account (Automate-selected or Manual) | Accounts / Copy Trading |
| 5 | Any group that brings the child in is **enabled**, and the member is enabled in it | Groups |
| 6 | The configuration is **Active** and the kill switch is **off** | Copy Trading / Risk Management |
| 7 | The quantity rule gives at least 1 lot and stays within every cap | Accounts / Groups / Risk Management |
| 8 | **LIVE only:** `LIVE_TRADING_ALLOWED=true` on the server, a non-paper master and non-paper children | `.env` / Accounts |

---

## 5. Groups

Groups organise child accounts, for example **Family Group**, **Plan 1 Group** and **Plan 2 Group**. They are optional: you can also select accounts one by one. Group names, plans and members are never hard-coded; you create them yourself.

### 5.1 Create a group

1. Open **Trading → Groups**.
2. Click **New group** (or **Create a group** if you have no groups yet).
3. **Name:** for example `Family Group`, up to 80 characters. Names must be unique; a duplicate gives **`GROUP_NAME_TAKEN`**.
4. **Master account (optional):** restricts the group to one master. That master can never be a member.
5. **Description:** optional.
6. **Default quantity rule:** set **Mode** to **Multiplier of master qty** (then fill in **Multiplier**, for example `1`) or to **Fixed number of lots** (then fill in **Lots per order**).
7. **Priority:** a lower number wins when an account is in several groups. The default is 100.
8. **Risk limits (enforced on the server):** **Max quantity per child order**, **Max open exposure (₹)**, **Allowed exchanges**, **Allowed product types**. Leaving a list empty means everything is allowed.
9. **Group enabled:** leave it ticked.
10. **Members:** tick the child accounts that belong in the group.
11. Click **Create group**. The group's own page opens.

**Examples:**

| Group | Members | Default rule |
|---|---|---|
| Family Group | Child A, Child B, Child C | Multiplier 1 |
| Plan 1 Group | Child A, Child D | Multiplier 0.5 |
| Plan 2 Group | Child B | Fixed, 2 lots |

### 5.2 Add or remove members

- **Add:** on the group's page, go to **Members → Add members**, tick the accounts and click **Add N**. Accounts that are already members are skipped, so a member can never be added twice. Master accounts are refused (`NOT_A_CHILD_ACCOUNT`, `MASTER_AS_CHILD`).
- **Per-member settings:** click **Edit** on a member row to set a **Quantity rule for this member** (Multiplier or Lots per order) and **Max quantity per order (optional)**.
- **Disable one member:** use the switch on that member's row. The member stays in the group but receives nothing through it.
- **Remove:** **Edit → Remove from group → Confirm remove**.

### 5.3 Enable or disable a group

Use the switch in the group's row on **Groups**, or **Group enabled** on the group's page. A **disabled group never contributes recipients**. An account that is reached **only** through disabled groups is excluded with the reason `GROUP_DISABLED` (or `MEMBER_DISABLED`).

### 5.4 Use a group in a configuration

On **Copy Trading → (configuration)**, tick the group under **Groups** in either:

- **Manual account selection**, used in Manual mode, or
- **Automation recipients (selected scope)**, used in *Automate — selected groups/accounts*.

Click **Save selection**. Each group shows *"x/y members eligible"*.

### 5.5 Overlapping groups and duplicate prevention

An account can be in several groups. If Child A is in both Family Group and Plan 1 Group, and both are selected:

- Child A gets **exactly one** child order per master order. Recipients are de-duplicated by account ID.
- The recipient preview marks Child A as overlapping and warns: *"N account(s) are included through multiple groups — each will still receive exactly one copy."*
- The group-level settings (default rule, caps) come from the **primary group**: the lowest **Priority** number, then the oldest group, then the name.

Duplicates are also prevented in the database: each master change is stored once per configuration, and each child task once per account.

### 5.6 Delete a group

Click **Delete** on the group's page. This is refused with **`PAUSE_REQUIRED`** while an active configuration uses the group.

### 5.7 Group P&L

The **Dashboard → Paper P&L** panel can be filtered by group, and it has a **By group** table. An account in several groups appears in each group's row but is **counted once** in any total. See [§13](#13-paper-pl-dashboard). The group's page also shows **Recent copy tasks for members**.

---

## 6. Copy Trading configuration

A **configuration** links **one master** to its recipients and decides how orders are copied. Open **Trading → Copy Trading** (the page title is **Copy configurations**).

### 6.1 Create

1. Click **New configuration**.
2. **Name:** for example `Intraday equity`. Names must be unique (`NAME_TAKEN`).
3. **Master account:** choose the master.
4. **Initial trading mode:** **Manual account selection**, **Automate — selected groups/accounts** or **Automate — all enabled accounts**.
5. Click **Create (paused)**.

> New configurations are always created **paused** and in **paper** mode. Nothing is copied until you activate it.

### 6.2 Every field on the configuration page

| Panel / field | Values | Meaning |
|---|---|---|
| **Trading mode** | *Automate — all enabled accounts* / *Automate — selected groups/accounts* / *Manual account selection* | Who receives copies. The highlighted option is the mode saved on the server. Clicking another one opens **Switch to “…”?** with a server-computed recipient preview, and nothing changes until you click **Confirm switch**. **Keep current mode** cancels. |
| **Effective recipients (current mode)** | Table and summary | Computed by the server with **the same service the copy engine uses**. It lists each account as eligible or excluded with the reason, its rule and its quantity. |
| **Calculate quantities for a sample master order** | Symbol, Exchange, Master qty, Lot size, Price (opt.), **Calculate** | Shows the exact child quantity for each account, with lot rounding and caps applied |
| **Manual account selection** | Groups and individual accounts, **Save selection** | Used only in Manual mode |
| **Automation recipients (selected scope)** | Groups and individual accounts, **Save selection** | Used only in *Automate — selected groups/accounts* |
| **Order handling → Name** | Text | Rename the configuration |
| **Copy when** | **Master order accepted** (default) / **Master order filled** | *Accepted* copies as soon as the master order appears open at the broker. *Filled* waits until the master order is completely filled. |
| **Master MARKET orders** | **Convert to LIMIT with buffer** (default) / **Do not copy** | Exchanges do not allow MARKET orders from algos, so child orders are always sent as LIMIT. A master MARKET order is copied only after it has a fill price (that price ± buffer). |
| **Limit price buffer (%)** | 0–10, default **0.5** | BUY: reference × (1 + buffer). SELL: reference × (1 − buffer). Rounded to the tick (0.05). |
| **Copy master modifications** | On by default | Price or quantity changes to the master are applied to child orders that are still open, using the same rule that applied when the order was accepted |
| **Copy master cancellations** | On by default | Cancelling the master cancels child orders that are still open |
| **Save settings** | — | Saves the Order handling panel |
| **Delete configuration → Delete…** | — | Allowed only while paused. History is kept. |

### 6.3 Activate

1. Click **Activate…** (top right).
2. Choose **Execution mode**: **Paper (simulated)** or **LIVE (real orders)**.
3. Review the recipient list. Activation is refused if no account would receive copies.
4. **Paper:** click **Start paper copying**.
   **LIVE:** enter **Your account password**, type `ENABLE LIVE TRADING` exactly, then click **Enable LIVE copying**.
5. **Check it:** the page shows **Active — paper orders** (or **Active — LIVE orders**), and the header shows *N active configuration(s)*.

The server refuses activation if:
- the kill switch is on (`KILL_SWITCH_ACTIVE`);
- someone changed the configuration meanwhile (`VERSION_CONFLICT`);
- the recipients changed since your preview (`RECIPIENTS_CHANGED`; you are shown a new preview);
- nobody is eligible (`NO_ELIGIBLE_RECIPIENTS`).

For LIVE it also refuses when `LIVE_TRADING_ALLOWED=false` (`LIVE_DISABLED_BY_SERVER`), when the password is wrong (`REAUTH_REQUIRED`), when the phrase is wrong (`CONFIRMATION_PHRASE`), or when the master is a paper account (`PAPER_MASTER`).

### 6.4 Pause and resume

- **Pause:** click **Pause copying → Pause copying**. New master orders are no longer copied.
  - Open child orders **stay open**, and positions **stay as they are**.
  - Master modifications and cancellations are **not** copied while the configuration is paused.
- **Resume:** there is **no separate Resume button**. Click **Activate…** again; you review a fresh preview and confirm.
- **While active**, the selection that is in use is locked: *"This selection is driving live copying. Pause the configuration to change it…"*. Trying to change it anyway gives `PAUSE_REQUIRED`.
- **After a copy-worker restart, LIVE configurations are paused automatically** (alert `LIVE_PAUSED_ON_RESTART`), and you must re-activate them. Paper configurations stay active.

### 6.5 Verify a configuration

- **Copy Trading** card: shows **Active** or **Paused**, the mode, Paper or LIVE, the master, the number of selected groups and accounts, and when it was activated or why it was paused.
- **Effective recipients:** the eligible count and every exclusion reason.
- **Dashboard → Copy configurations:** eligible and excluded counts, plus warnings.
- **Alerts & audit → Audit log:** `configuration.activated_paper`, `configuration.mode_changed`, `configuration.paused`, and so on.

---

## 7. Automate mode

Automate copies every new master order to **every eligible account in scope**, with no further confirmation.

| Option | Candidates |
|---|---|
| **Automate — all enabled accounts** | Every child account that has **Include in “all enabled accounts”** ticked. Group defaults still apply to accounts that are in enabled groups. |
| **Automate — selected groups/accounts** | Members of the groups, plus the individual accounts, ticked under **Automation recipients (selected scope)** |

### 7.1 Worked example: BUY 100

Master: **BUY 100 SBIN-EQ, LIMIT ₹800**. Lot size 1. Every child is connected, enabled and in scope.

| Child | Effective rule | Calculation | Child order |
|---|---|---|---|
| Child A | 1× (group default) | floor(100 × 1) | **BUY 100** |
| Child B | 2× (account override) | floor(100 × 2) | **BUY 200** |
| Child C | 0.5× (account override) | floor(100 × 0.5) | **BUY 50** |
| Child D | — | Copying disabled | **No order.** Task BLOCKED, reason `ACCOUNT_COPY_DISABLED` |

Each child order is a **separate** order with its own status. Child A can fill while Child B is rejected.

### 7.2 Step by step: what happens

1. The worker polls the master's order book. A paper master is polled every 0.5 s and Angel One every 3 s; Angel One also has an order-update WebSocket.
2. The new order is stored once as a **master event** (deduplicated).
3. When **Copy when** is satisfied, the worker locks the configuration and checks, in order:
   - deleted?
   - kill switch?
   - paused?
   - LIVE allowed by the server?
   - event older than 60 s?
   - market-order policy.
4. Recipients are resolved and quantities calculated. Eligible accounts get a **QUEUED** task; excluded accounts get a **BLOCKED** task that records the reason.
5. Just before sending each order, the executor checks again:
   - kill switch, configuration still active, account still enabled, unblocked and connected;
   - the copy is under 60 s old;
   - quantity, value, exposure and daily-loss limits.
6. The order is sent: to the paper simulator in PAPER mode, or to the child's broker in LIVE mode.

### 7.3 Who is skipped, and why

| Reason code | Meaning |
|---|---|
| `ACCOUNT_COPY_DISABLED` | **Copying enabled** is off |
| `ACCOUNT_BLOCKED` | **Risk block** is on |
| `ACCOUNT_DISCONNECTED` | The child is not **Connected** |
| `NOT_AUTOMATION_ELIGIBLE` | Automate-all, but the child is not opted in |
| `GROUP_DISABLED` / `MEMBER_DISABLED` | The child is reached only through a disabled group or member |
| `EXCHANGE_NOT_ALLOWED` / `PRODUCT_NOT_ALLOWED` | Blocked by an allow-list |
| `QTY_ZERO_AFTER_ROUNDING` / `QTY_ABOVE_MAX` | Quantity rule problem |
| `ORDER_VALUE_ABOVE_MAX` / `EXPOSURE_LIMIT` / `DAILY_LOSS_LIMIT` | Risk limits |
| `LIVE_NOT_SUPPORTED_FOR_BROKER` | A paper account in a LIVE configuration |
| `IS_MASTER_ACCOUNT` / `NOT_A_CHILD_ACCOUNT` | The master, or another master account, can never be a recipient |

### 7.4 Special situations

| Situation | What happens |
|---|---|
| **A child is disabled after the order was queued** | The executor re-checks just before sending, and the task becomes **BLOCKED** (`ACCOUNT_COPY_DISABLED`) |
| **A risk limit is hit** | The task is BLOCKED with the limit's code. Orders that **reduce** exposure are still allowed for the exposure and daily-loss limits. |
| **Duplicates** | Impossible by design: unique keys on master events and child tasks, a deterministic order tag, and de-duplication of overlapping groups |
| **Pause** | New master orders are ignored (`CONFIG_PAUSED`); queued tasks are blocked before sending |
| **Resume** (Activate again) | Only master orders **received after** activation are copied. Orders placed while paused are not copied later. |
| **Browser closed** | **Copying continues.** The worker runs on the server, independent of the browser. |
| **Worker stopped** | Nothing is detected or copied. On restart, the first poll of each master is a **baseline**: orders already in the book are recorded but **never copied as new**, so a restart can never replay old orders. **Orders placed while the worker was down are not copied.** Master cancellations are still propagated. LIVE configurations are paused on restart. |
| **Worker killed in the middle of sending** | The task becomes **UNKNOWN**. The reconciler searches the child's order book for the order tag and **never resends blindly**. |

---

## 8. Manual Selection mode

Manual mode copies **only** to the groups and accounts you picked under **Manual account selection**. It **never** falls back to "all accounts". If nothing is selected, nothing is copied, and the preview warns *"No accounts or groups are selected for manual copying."*

### 8.1 Example: five children, only A and C selected

1. Open the configuration. Under **Trading mode**, click **Manual account selection**, review the preview, then click **Confirm switch**.
2. If the configuration is active, **Pause copying** first, because the manual selection is locked while it is in use.
3. In **Manual account selection → Individual accounts**, tick **Child A** and **Child C** only.
4. Click **Save selection**.
5. Check **Effective recipients**: A and C are eligible; B, D and E are not listed.
6. Click **Activate… → Start paper copying**.
7. Place **BUY 100** on the master (Simulator).

| Child | Selected? | Rule | Result |
|---|---|---|---|
| Child A | Yes | 1× | **BUY 100** |
| Child B | No | — | No task |
| Child C | Yes | 0.5× | **BUY 50** |
| Child D | No | — | No task |
| Child E | No | — | No task |

### 8.2 Before or after the master order?

**Before.** The selection is saved on the server **before** the master order is placed, and it is applied to **every** new master order received while the configuration is active.

There is **no per-order prompt** ("choose children for this trade"). To change the recipients for the next trade, pause the configuration, change the selection, then activate again. A mode or selection change applies only to master orders received **after** it; it never touches existing orders or positions.

---

## 9. Placing a trade from the Stocks page

### 9.1 What the Stocks page actually offers

> [!IMPORTANT]
> **Direct BUY/SELL from the Stocks page is Not Implemented.** **Markets → Stocks** and the stock detail page (`/market/stocks/:symbol`) have **no order ticket**: no BUY or SELL button, no quantity field, no order type. This was checked in `apps/web/src/pages/market/StockDetail.tsx`, where the only "buy/sell" text is the **Buy / sell qty** statistic and the market-depth table.

What the stock detail page does have:

- price, change and a freshness badge (**Live**, **Last session**, **Stale** or **Delayed**);
- a chart with ranges and overlays (SMA, EMA, VWAP, RSI, MACD and others);
- a **Today** panel and **Market depth (best 5)**, which streams while the page is open;
- **Company**, **Historical performance** and **Related news**;
- **+ Watchlist** and **+ Alert**. A market alert only notifies you; it never places an order.

### 9.2 How to place a master order today

| Master type | Where you place the order |
|---|---|
| **Paper master** | **System → Paper simulator**. This is the only order entry inside Copy Desk. |
| **Live master** (Angel One and the other brokers) | At the **broker**: Angel One app, website or terminal. Copy Desk detects it. See [§10](#10-trading-from-the-angel-one-app-or-website). |

**Supported order types and products** (from `simulateMasterOrderSchema` and the Simulator UI):

| UI value | Common name | Price field | Trigger field |
|---|---|---|---|
| `LIMIT` | Limit | **Price**, required | — |
| `MARKET` | Market | **Reference price**, used as the paper fill price and for MARKET→LIMIT conversion | — |
| `STOPLOSS_LIMIT` | SL | **Price**, required | **Trigger price** |
| `STOPLOSS_MARKET` | SL-M | — | **Trigger price** |

| Product (UI) | Meaning |
|---|---|
| `INTRADAY` | Intraday (MIS) |
| `DELIVERY` | Delivery (CNC) |
| `CARRYFORWARD` | F&O carry-forward (NRML) |
| `MARGIN` | Margin |

Exchanges: `NSE`, `BSE`, `NFO`, `BFO`, `MCX` and `CDS`.

### 9.3 The 15 steps (paper master, using the Simulator)

1. Make sure the header shows **Worker running**.
2. Make sure your configuration is **Active — paper orders** (**Trading → Copy Trading**).
3. Optionally, open **Markets → Stocks** and search for the stock to see its current price, for example SBIN. The symbol is just for reference; the simulator does not read it from there.
4. Open **System → Paper simulator**.
5. **Master account:** choose your paper master.
6. **Symbol:** type the trading symbol, for example `SBIN-EQ`.
7. **Exchange:** `NSE`.
8. **Side:** click **BUY** or **SELL**.
9. **Order type:** `LIMIT`, `MARKET`, `STOPLOSS_LIMIT` or `STOPLOSS_MARKET`.
10. **Quantity:** for example `100`.
11. **Lot size:** `1` for cash equity. For F&O, use the contract's lot size; the quantity must be a multiple of it.
12. **Price** (LIMIT or SL), **Reference price** (MARKET) or **Trigger price** (SL or SL-M). Always give MARKET a reference price: a paper MARKET order without one fills at ₹100.
13. **Product:** `INTRADAY`, `DELIVERY`, `CARRYFORWARD` or `MARGIN`.
14. Click **Place paper master BUY** (or **… SELL**). A toast shows *"Master order P… placed"*, and the order appears in **Master order book (paper)**.
15. Fill or manage it in the master order book:
    - **Fill** fills the whole order at its price;
    - **Modify** changes quantity or price, then **Save**;
    - **Cancel** cancels it.

    Then check the copies under **Trading → Orders** (or **Dashboard → Recent copy activity**).

### 9.4 How paper orders behave

| Order | Paper behaviour |
|---|---|
| Master **MARKET** | Fills **immediately** at the reference price |
| Master **LIMIT** | Stays **Open** until you click **Fill** or **Cancel** |
| Master **SL / SL-M** | Status **Trigger pending** until you click **Fill** or **Cancel**. Triggers are **not** simulated from market prices. |
| **Child** orders (any type) | Fill **automatically** after `PAPER_AUTO_FILL_MS` (1.5 s by default), **at the child order's own price**. Child fills do not look at live market prices. |
| Partial fills | Supported by the API (`FILL` with a quantity) but **not exposed in the Simulator UI**. **Fill** always fills the whole order. |

**How child order types are derived from the master** (`event-processor.ts`, `buildChildRequest`):

- `LIMIT` → `LIMIT`, at the same price.
- `STOPLOSS_LIMIT` → `STOPLOSS_LIMIT`, at the same price and trigger.
- `MARKET`:
  - with **Convert to LIMIT with buffer**: `LIMIT` at fill price × (1 ± buffer). It waits until the master has a fill price.
  - with **Do not copy**: the event is IGNORED (`MARKET_ORDER_BLOCKED`).
- `STOPLOSS_MARKET`:
  - with **Convert to LIMIT with buffer**: `STOPLOSS_LIMIT` at trigger × (1 ± buffer).
  - with **Do not copy**: IGNORED (`MARKET_ORDER_BLOCKED`).
- Duration is always `DAY`. The product is copied as is.

---

## 10. Trading from the Angel One app or website

**Status: Implemented in code. Requires verification with your own live account.**

The copy worker watches **every** order in the master account's order book, whatever placed it: the Angel One app, the website or another platform. This was checked in `packages/engine/src/master-watcher.ts`:

- **Order-book polling** every `ANGEL_MASTER_POLL_MS` (3 s by default). This is the authoritative source.
- **Angel One order-update WebSocket** (`ANGEL_ORDER_WS_URL`), for lower latency.
- Both feed the same deduplicated ingestion, so an order seen twice is copied once.

This path has automated tests with mocked brokers. It has **not** been verified against a real Angel One account in this repository. Test it first with a **PAPER** configuration on your real master (see [§12.4](#124-safe-rehearsal-live-master-with-paper-children)).

**For an app or website order to be copied, all of these must be true:**

1. The copy worker is running when you place the order.
2. The Angel One master is **Connected** (its session hasn't expired today).
3. The master belongs to an **active** configuration.
4. The order appears in the order book **after** the worker's baseline poll. Orders that already existed when the worker started are never copied.
5. **Copy when** is satisfied:
   - *Master order accepted:* the order is open, or filled.
   - *Master order filled:* the order is completely filled.
6. The copy can be placed within **60 s** (`MAX_COPY_DELAY_SECONDS`).
7. A **MARKET** order is copied only after it has a fill price, and is sent to children as a **LIMIT** order (when the policy is *Convert to LIMIT with buffer*).

Exits placed in the Angel One app are just orders, so they are copied like any other order (see [§14](#14-exiting-paper-positions)). Modifications and cancellations made in the app are copied while the child orders are still open, if those options are on.

---

## 11. Paper trading walkthrough (Master + 3 children)

**Goal:** copy one BUY and one SELL from **Master Paper** to **Child A (1×)**, **Child B (2×)** and **Child C (0.5×)**, using **Family Group** and **Automate — selected groups/accounts**.

Prices are **illustrative**. Paper fills happen at the order price you enter, not at the live market price.

| Step | Action | Expected result |
|---|---|---|
| 1 | Start the API, the copy worker, the web UI and (optionally) the market worker, then sign in | The header shows **Worker running** and **Live updates** |
| 2 | **Accounts → Add account:** Paper (simulated), Master, `PMASTER`, "Master Paper" → **Add account** | The row shows Master, Connected |
| 3 | Add three children: Paper, Child, `PCHILDA` / `PCHILDB` / `PCHILDC`, named "Child A" / "Child B" / "Child C" | Three child rows, each Connected, **Eligible** |
| 4 | **Groups → New group:** Name `Family Group`, Mode **Multiplier of master qty**, Multiplier `1`, tick A, B and C → **Create group** | Group page shows *Members 3*, *Default rule 1×* |
| 5 | On the group page, **Edit** Child B → Multiplier `2` → **Save**. **Edit** Child C → Multiplier `0.5` → **Save**. | Member rules: A = group default 1×, B = 2×, C = 0.5× |
| 6 | **Copy Trading → New configuration:** Name `Family paper`, Master "Master Paper", **Automate — selected groups/accounts** → **Create (paused)** | Page shows *Paused — not copying* |
| 7 | **Automation recipients (selected scope):** tick **Family Group** → **Save selection** | Effective recipients: 3 eligible |
| 8 | **Order handling:** set **Copy when** to **Master order filled** → **Save settings** | Children are copied only after the master fills. This is easiest to follow. |
| 9 | **Calculate quantities for a sample master order:** Symbol `SBIN-EQ`, Exchange `NSE`, Master qty `100`, Lot size `1` → **Calculate** | A = 100, B = 200, C = 50 |
| 10 | **Activate… → Paper (simulated) → Start paper copying** | **Active — paper orders**; header shows *1 active configuration(s) · paper only* |
| 11 | **Paper simulator:** `SBIN-EQ`, NSE, **BUY**, LIMIT, Quantity `100`, Lot size `1`, Price `800`, INTRADAY → **Place paper master BUY** | Master order **Open** in the master order book. No child orders yet, because Copy when is "filled". |
| 12 | Click **Fill** on that master order | Master **Filled** 100 @ 800. Within about 2 s, **Orders** shows child BUY orders A 100, B 200 and C 50, each LIMIT @ 800 and **Filled** after about 1.5 s. Each has "↳ master P…". **Positions:** Master +100, A +100, B +200, C +50. |
| 13 | **Dashboard → Paper P&L**, Today. Illustrative LTP ₹805. | Unrealized: Master +₹500, A +₹500, B +₹1,000, C +₹250. Total unrealized +₹2,250; Realized ₹0. Status **Live** with market data, **Partially priced** without it. |
| 14 | Exit: **Paper simulator:** `SBIN-EQ`, **SELL**, LIMIT, Quantity `100`, Price `812` → **Place paper master SELL** → **Fill** | Children SELL A 100, B 200, C 50 @ 812, all filled. **Positions:** all flat. **Realized:** Master +₹1,200, A +₹1,200, B +₹2,400, C +₹600. Total +₹5,400; Unrealized ₹0; status **No open positions**. |

**Notes:**

- With **Copy when = Master order accepted** (the default), the children are copied at step 11 and auto-fill after about 1.5 s, **even though the master LIMIT order is still open**. This is a limitation of the paper simulator.
- The master account's own fills also count in "All accounts" P&L, because the master is a paper account.
- If you used **MARKET** with a reference price of ₹800, the children would get **LIMIT ₹804.00** for BUY (800 × 1.005, rounded to 0.05), so their average would differ slightly from the master's.

---

## 12. Live trading walkthrough

> [!WARNING]
> Real money. Live child orders are placed automatically, even with your browser closed. A successful master order does not guarantee any child order succeeds. Check every child account after every trade.

### 12.1 Regulatory, broker and authorisation requirements

Copy Desk makes **no compliance claims**. Before using it live, check the current rules yourself.

- **Your accounts, or authorised accounts only.** Placing orders in someone else's demat or trading account needs their formal authorisation and the broker's permission. Copying trades for **customers or clients** as a service can require SEBI registration (for example as an investment adviser or research analyst) and broker empanelment of the algo under the retail-algo framework. Copy Desk does not provide any of these. **Do not enable customer live copying** without proper legal and broker review.
- **Static IP:** from 1 April 2026, API orders must originate from a static IP registered per client in the broker's API app. One IP can be shared only within a SEBI-defined family, on request to the broker. A server placing orders for several children therefore needs either broker-approved family sharing or separate IPs.
- **Order rate:** broker and exchange limits apply. For Angel One: orders at most 9/s, 500/min and 1000/h per client code. Copy Desk enforces these with `ANGEL_MAX_ORDERS_PER_SECOND` and its rate-limit manager. Retail algos without registration are limited to a maximum of 10 orders per second.
- **No MARKET orders from algos.** Copy Desk always sends LIMIT orders, converting MARKET orders with a buffer.
- **Session expiry:**
  - Angel One sessions end every day.
  - Zerodha tokens expire at around 6:00 AM IST.
  - Upstox tokens expire at around 3:30 AM IST.
  - Fyers tokens last a day, with a refresh window of about 15 days.
  - Dhan tokens last 24 h.

  Reconnect each trading day before the market opens.
- **Exchange order-entry windows:** for example, from 3 August 2026 order entry is rejected 15:15–15:20 (closing auction session), as published by the exchange. Rules change; always check the latest broker and exchange circulars.

**Never** try to bypass static-IP, authentication, rate-limit or order-type rules. The broker or exchange will reject the orders, and it may breach your agreement with them.

### 12.2 Server prerequisites

1. Copy Desk runs on a VPS whose static public IPv4 is registered in each Angel One SmartAPI app.
2. `.env` has `ANGEL_CLIENT_PUBLIC_IP`, `ANGEL_CLIENT_LOCAL_IP` and `ANGEL_MAC_ADDRESS` set.
3. `.env` has **`LIVE_TRADING_ALLOWED=true`**. It is `false` by default; change it deliberately and restart the API and the worker.
4. The server clock is in sync (`timedatectl set-ntp true`). A wrong clock causes TOTP failures.

### 12.3 Steps (only features that are implemented)

1. **Accounts:** add your **Angel One master** ([§3.2](#32-live-angel-one-master)) → **Connect & verify** → **Connected**.
2. Add each **Angel One child** (Role: Child) with its own SmartAPI key, MPIN and optional TOTP secret → **Connect & verify** → **Connected**.
3. **Settings** for each child: set **Account quantity override** and **Account risk limits** (Max qty per order, Max open exposure, Max daily loss).
4. **Groups:** create the group (for example Family Group) and set the rules.
5. **Risk Management:** set limits on the configuration and the group ([§16](#16-risk-controls-and-the-kill-switch)).
6. **Copy Trading → New configuration** with the Angel master. Choose the mode and the recipients.
7. **Rehearse in PAPER first** ([§12.4](#124-safe-rehearsal-live-master-with-paper-children)).
8. **Activate… → LIVE (real orders)**. Read the **Real money** warning and review the recipients. Paper accounts are excluded in LIVE (`LIVE_NOT_SUPPORTED_FOR_BROKER`).
9. Enter **Your account password**, type `ENABLE LIVE TRADING` → **Enable LIVE copying**.
10. The header now shows **· 1 LIVE**.
11. Place a **small** LIMIT order in the Angel One app on the master.
12. Within a few seconds, check **Orders → Child orders** and **Child copy tasks**: every child should be **Acknowledged**, then **Filled**. Confirm in each child's Angel One app too.
13. If anything is **Rejected**, **Unknown** or **Blocked**, open the task to see the reason ([§15](#15-order-and-position-management)).
14. At the end of the day: **Pause copying**. Remember that after any worker restart, LIVE configurations are paused and must be re-activated.

### 12.4 Safe rehearsal: live master with paper children

**Status: Implemented.** A configuration in **PAPER** execution mode always routes child orders to the **paper simulator**, even when the children are Angel One accounts (`brokers.forAccount`: *"PAPER execution mode ALWAYS uses the simulator"*).

So you can:

1. Activate your Angel master configuration in **Paper (simulated)** mode.
2. Trade in the Angel One app on the master; the master order is real.
3. Watch the simulated child orders appear under **Orders**, marked **Paper**.

**Notes:**

- The children must still be **Connected**, because the executor checks the connection status.
- These simulated child fills appear in **Paper P&L**. The real master's fills do not, because only paper fills are valued.
- The master order is real. Only the child orders are simulated.

---

## 13. Paper P&L dashboard

Open **Dashboard**. The **Paper P&L** panel (badge **Paper**) appears at the top.

### 13.1 Metrics

| Metric | Meaning |
|---|---|
| **Net P&L** | Realized − Charges + Unrealized |
| **Realized** | Profit or loss from **closing fills** whose IST date falls inside the selected range |
| **Unrealized** | Mark-to-market of positions **open now** at the latest price |
| **Charges (est.)** | Estimated charges: `PAPER_CHARGES_BPS` of traded value plus `PAPER_CHARGES_PER_ORDER`. Both are **0 by default**. |
| **Status** | **Live**, **Market closed**, **Stale**, **Partially priced** or **No open positions**, plus the number of accounts and open positions |
| **Valuation as of** | When the server last valued positions |

The table below shows one row per account (**Realized, Unrealized, Charges, Net, Open, Valuation**), then a **By group** table. If you choose a single account, you see its **Open positions** (Symbol, Qty, Avg, LTP, Unrealized, Price freshness).

### 13.2 Filters

| Filter | Options |
|---|---|
| **Scope** (dropdown) | **All accounts**; **Account** → any account, **including the master** (pick it to see master-only P&L); **Group** → any group |
| **Range** (tabs) | **Today**, **7 days**, **30 days**, **Custom** (From / To dates) |

There is **no dedicated "Master only" option**: pick the master account in the Account list. There is **no "Yesterday" tab**: use **Custom** with the same From and To date. There is **no P&L trend chart** on the dashboard.

### 13.3 How the backend handles date ranges

From `packages/shared/src/pnl.ts` (`pnlRangeDates`) and `apps/api/src/modules/paper-pnl/service.ts`:

- All dates are **IST calendar dates**.
- **Today:** from today to today.
- **7 days:** today − 6 to today.
- **30 days:** today − 29 to today.
- **Custom:** `from` is required (YYYY-MM-DD). `to` defaults to today, and a `to` earlier than `from` is rejected.
- **Realized** and **charges** are summed for fills dated inside the range.
- **Unrealized** is always "open positions **now**", whatever the range.
- An account in several groups is **counted once** in every total.

### 13.4 Live updates

- The **market-data worker** values every paper position on the server, from **fills** (filled quantity × average fill price), never from requested quantities.
- It pushes updates at most once per second (`PAPER_PNL_PUBLISH_MS`) and saves checkpoints every 30 s (`PAPER_PNL_SNAPSHOT_SECONDS`).
- **The browser can be closed.** Valuation continues and the figures are there when you come back.
- If the market worker is stopped, you see **Valuation engine offline** and the last saved valuation.
- If the browser loses its connection, you see *"Live connection lost — figures are the last ones received…"*.
- Live-broker P&L is **never** mixed in.

### 13.5 Examples

**Long:** BUY 100 @ ₹800.
- Unrealized at LTP 805 = (805 − 800) × 100 = **+₹500**.
- SELL 100 @ ₹812 → Realized = (812 − 800) × 100 = **+₹1,200**.

**Short:** SELL 50 @ ₹812 with no prior position (a paper short).
- Unrealized at LTP 805 = (812 − 805) × 50 = **+₹350**.
- BUY 50 @ ₹800 → Realized = (812 − 800) × 50 = **+₹600**.

**Partial close:** BUY 100 @ ₹800, then SELL 40 @ ₹810.
- Realized = 10 × 40 = **+₹400**.
- 60 shares remain at an average of ₹800.

**Reversal:** long 100 @ ₹800, then SELL 150 @ ₹810.
- Realized +₹1,000 on the 100.
- A new **short 50 @ ₹810** is opened.

Average-cost method: adding to a position re-weights the average; reducing it realizes P&L at the unchanged average.

---

## 14. Exiting paper positions

| Exit feature | Status |
|---|---|
| "Exit" or "Square off" button on a position | **Not Implemented** |
| Bulk exit (exit all, or exit selected) | **Not Implemented** |
| Exiting a child position on its own | **Not Implemented** for paper children. The simulator only drives **master** accounts. |
| **Master-to-child exit** (an opposite order on the master, copied to the children) | **Implemented.** It is the normal copy path. |
| Partial exit through the master | **Implemented**, with the caveats below |

### 14.1 How to exit: place the opposite order on the master

- A **long** position is exited with a **SELL**.
- A **short** position is exited with a **BUY**.
- Use the same **Symbol**, **Exchange** and **Product** as the entry.

**Full exit:** in the Simulator, **SELL 100** → **Fill**. Children get SELL A 100, B 200, C 50 → flat.

**Partial exit (100 → exit 50 → 50 left):**

1. Simulator: `SBIN-EQ`, **SELL**, LIMIT, Quantity `50`, Price `810` → **Place paper master SELL** → **Fill**.
2. Master: 100 − 50 = **50 left**.
3. Children use the same multipliers: A SELL 50 (50 left), B SELL 100 (100 left), C SELL 25 (25 left).
4. Realized at ₹810 on an average of ₹800: Master +₹500, A +₹500, B +₹1,000, C +₹250.

> [!WARNING]
> **The exit is a new order. It is not linked to the child's position.**
>
> - **Fixed lots:** a child with *Fixed 2 lots* sells 2 lots on every master order, whatever it holds. A partial master exit can therefore close the child's whole position, or more than it holds.
> - **Rule or eligibility changed after entry:** a child whose rule changed, or that was blocked or disabled at entry but eligible at exit, can end up with the wrong quantity, or **open a new short** in paper.
> - **Rounding:** with 0.5× and an odd quantity (for example SELL 75 → 37), rounding can leave a small remainder.
>
> Always check **Positions** after an exit.

### 14.2 Exiting is not cancelling

| Action | What it does | Where |
|---|---|---|
| **Cancel** | Withdraws an order that is **still open** (not filled). It does not touch positions. | Simulator → **Cancel** on an open master order. It propagates to open child orders if **Copy master cancellations** is on. |
| **Exit** | Places a **new, opposite** order that closes a filled position | Simulator → a new SELL or BUY order |

Paper child orders usually fill within about 1.5 s, so cancelling a master order after that point finds nothing open to cancel in the children: the CANCEL task is **BLOCKED** with `CHILD_ORDER_NOT_OPEN`. To test cancellations, raise `PAPER_AUTO_FILL_MS` (for example to `600000`, which is 10 minutes) and restart the worker.

Pausing a configuration, switching its mode or activating the kill switch **never** exits or cancels anything.

---

## 15. Order and position management

### 15.1 Where to look

**Trading → Orders** and **Trading → Positions** open the same page, **Orders & copy log**, which has four tabs:

| Tab | Shows |
|---|---|
| **Child copy tasks** | One row per child order attempt. Filters: From, To, Symbol, Account, Group, Status, Configuration. Click a row to open **Copy task details**. |
| **Master events** | Each master change (NEW, MODIFY, CANCEL), stored once, with the configuration version, the mode at acceptance and the decision |
| **Orders** | Master and child orders (filter: **Master and child**, **Master orders**, **Child orders**), with **Paper** and **Master**/**Child** badges |
| **Positions** | Net quantity and average price per account, read live from the broker or the paper simulator. *"This app never closes positions automatically."* Click **Refresh** to reload. |

### 15.2 Copy task statuses

| Status | Meaning | What to do |
|---|---|---|
| `RECEIVED` / `VALIDATED` / `QUEUED` | Created and waiting to be sent | Nothing. If a task stays here, check the worker is running. |
| `SUBMITTING` | The order is being sent now | Wait |
| `ACKNOWLEDGED` | The broker (or simulator) accepted the order | Wait for the fill |
| `PARTIALLY_FILLED` | Part of the order has filled | Watch it. Manage the rest at the broker if needed. |
| `FILLED` | Completely filled | Done |
| `REJECTED` | The broker refused the order (margin, price band, instrument and so on) | Read the message. Fix the cause at the broker. Not retried. |
| `CANCELLED` | Cancelled, for example because the master was cancelled before the child order was sent | None |
| `EXPIRED` | The order expired at the broker | None |
| `FAILED` | Provably **not** accepted (for example a validation error) | Read the error |
| `UNKNOWN` | The broker's response was ambiguous (timeout or 5xx) | **Never resent blindly.** The reconciler searches the child's order book for the order tag and adopts the order if it finds it. If the problem persists, check the order manually in the broker app. |
| `BLOCKED` | Stopped by Copy Desk before sending | Read the reason code ([§7.3](#73-who-is-skipped-and-why)). Fix it for future orders. Blocked orders are not sent later. |

Retryable errors (rate limit, temporary network failure) are retried up to `MAX_TASK_ATTEMPTS` (3), with back-off.

### 15.3 Order statuses (Orders tab)

The order statuses are: `PENDING`, `OPEN`, `TRIGGER_PENDING`, `PARTIALLY_FILLED`, `FILLED`, `CANCELLED`, `REJECTED`, `EXPIRED` and `UNKNOWN`. A rejected order shows its rejection reason under the status.

### 15.4 Trace a child order back to its master

1. **Orders** tab: a child order shows "**↳ master <master order ID>**" under its broker ID.
2. **Child copy tasks:** each row shows the configuration and the group. In **Copy task details** you see:
   - the broker order ID and the **order tag**;
   - the **quantity rule**, where it came from and **Rule from group**;
   - **Included via**: the group name, direct selection or "all enabled";
   - **Order sent**, and the full **State history** with timestamps.
3. **Master events:** find the master order and look at its **Child tasks** counts per status.
4. Through the API: `GET /api/v1/copy-tasks?…` returns `masterOrderId` and `masterQuantity`, and `GET /api/v1/orders` returns `masterOrderReference`.

---

## 16. Risk controls and the kill switch

### 16.1 Where limits are set

| Level | Where | Limits |
|---|---|---|
| Account | **Accounts → Settings → Account risk limits** | Max qty per order, Max open exposure (₹), Max daily loss (₹), Risk block |
| Group | **Groups → New group / Edit settings** | Max quantity per child order, Max open exposure (₹), Allowed exchanges, Allowed product types |
| Group member | **Group page → Edit** | Max quantity per order |
| Configuration or group | **Trading → Risk Management → Edit** | Max quantity per child order, Max order value (₹), Max open exposure per account (₹), Max daily loss per account (₹), Allowed exchanges, **Enforce these limits** |

When several limits apply, **the strictest wins**. Limits are enforced on the server when the order is accepted and again just before it is sent.

**Limitations:**

- **Exposure** is approximated from **today's** copied child orders that are open or filled.
- **Daily loss** uses the realized and unrealized P&L that the worker reads from each child's broker position book about once a minute (`RISK_SNAPSHOT_SECONDS`). **The paper simulator does not report P&L**, so the daily-loss limit **cannot be checked for paper accounts**. In that case orders are **not** blocked, and you get a "daily loss unverifiable" alert.
- Orders that reduce exposure are still copied when the exposure or daily-loss limit has been reached.

### 16.2 Kill switch: what it really does

You can find it under **Risk Management → Global kill switch**, and as a **Kill switch** button in the header.

**Activating it** (**Kill switch → Stop all copying now**, with an optional reason). No password is needed, so stopping is quick.

| It does | It does NOT |
|---|---|
| Pause **every** configuration (paused reason `KILL_SWITCH`) | Cancel open child orders |
| Block queued child orders before they are sent (`KILL_SWITCH`) | Cancel open master orders |
| Ignore new master events (`KILL_SWITCH_ACTIVE`) | Square off or exit any position |
| Show **KILL SWITCH ACTIVE** in the header | Propagate master modifications or cancellations while it is on |

**Releasing it** (**Kill switch ON — release… → Your account password → Release**) needs your password. It **does not resume anything**: every configuration stays paused until you activate it again. While the kill switch is on, activation is refused with `KILL_SWITCH_ACTIVE`.

> [!WARNING]
> To get out of positions in an emergency, use the **broker app**, or place exit orders on the master **before** turning on the kill switch.

---

## 17. Market data features

Market data is **informational only**. It is never on the order path: a market-data outage never blocks or alters copying. All of this is documented in detail in `docs/MARKET_DATA_PNL_RATE_LIMITS.md`.

| Feature | How it works |
|---|---|
| **Single connection owner** | Only the **market-data worker** (`apps/worker/src/market-worker.ts`) connects to the broker feed: Angel SmartAPI WebSocket 2.0 plus REST quote and candle calls. The API and the copy worker never open a market-data stream. |
| **On-demand loading** | **Markets → Stocks** loads **metadata only** in pages (virtualized table). Prices are requested **only for rows that are actually visible**, and subscriptions are released when rows scroll away (after a grace period). Search is server-side, and only visible results are priced. |
| **Shared subscriptions** | One broker subscription per instrument, shared and reference-counted by all consumers: positions, alerts, index cards, the detail page and visible rows. Instruments with open paper positions or active alerts are **never** dropped. |
| **Capacity and priority** | At most 1000 tokens per Angel session. Whatever doesn't fit is **DEFERRED** and shown as *Stale*, never as Live. The priority order is `POSITION, ALERT, INDEX, DETAIL, VISIBLE, WATCHLIST`. |
| **Cache** | The API keeps a read cache of the latest quotes. `/market/quotes` serves from the cache and never calls the broker. Snapshots are saved periodically, never per tick. |
| **Rate limits** | A shared rate-limit manager with the documented broker limits. Angel One: quote/LTP 10/s, 500/min, 5000/h, 50 tokens per request; candles 2/s; orders 9/s, 500/min, 1000/h. Environment variables can only make these limits **tighter**. |
| **Background valuation** | The market worker values paper positions continuously, even with no browser open ([§13](#13-paper-pl-dashboard)) |
| **Freshness labels** | Every price shows **Live**, **Delayed**, **Last session** or **Stale** |
| **Other pages** | Market Overview, Indices, Stocks, Top Gainers & Losers, Market Heatmap, Sector Analysis, Watchlists, Market News (RSS headlines), Market Alerts. They are all read-only, with no order entry. |

Health endpoints: `GET /api/v1/market/health` and `GET /api/v1/market/subscription-status`.

---

## 18. Troubleshooting

Places to check:

- the **header bar**;
- **System → Alerts & audit** (tabs **Alerts** and **Audit log**);
- **Trading → Orders → Child copy tasks** (click a row);
- the worker's terminal log (`pnpm dev:worker`), or `journalctl -u copy-desk-worker`;
- the API log;
- `GET /api/v1/readiness`.

### 18.1 Worker offline

- **Cause:** the copy worker is not running, has crashed or cannot reach the database.
- **Identify:** the header shows **Worker offline**; the Dashboard shows *"Copy worker is offline"*; `/api/v1/readiness` returns `worker.healthy: false`.
- **Steps:**
  1. Run `pnpm dev:worker` or `systemctl start copy-desk-worker`.
  2. Check the log for database errors.
- **Expected:** the header shows **Worker running** within about 10 s.
- **Check:** the worker log, and the Dashboard → **Worker** panel.

### 18.2 Master order not detected

- **Cause:** the master is not connected; the master is in no active configuration; the order was placed while the worker was down (baseline); or the worker is not running.
- **Identify:** nothing appears under **Master events**; there is a `MASTER_DISCONNECTED` alert.
- **Steps:**
  1. Reconnect the master.
  2. Activate the configuration.
  3. Keep the worker running, then place a **new** order.
- **Expected:** a NEW event appears within one poll interval (0.5 s for paper, 3 s for Angel One).
- **Check:** Alerts, Master events, the worker log (`master poll failed`).

### 18.3 Child did not receive the order

- **Cause:** the child is not in scope, is disabled, blocked or disconnected, or a limit applies.
- **Identify:** the child's task is **BLOCKED** with a reason code, or there is no task at all (not in scope).
- **Steps:**
  1. Open the configuration's **Effective recipients** and fix the exclusion it shows.
  2. Place a new order.
- **Expected:** the child shows **Eligible** in the preview, and the next order creates a task.
- **Check:** Child copy tasks, the configuration's preview.

### 18.4 `NO_ELIGIBLE_RECIPIENTS` when activating

- **Cause:** nobody would receive copies.
- **Identify:** the error appears in **Activate…**, with the preview showing exclusions.
- **Steps:** fix the exclusions (connect, enable or opt in the children; select groups or accounts).
- **Expected:** **Start paper copying** becomes enabled.
- **Check:** Effective recipients.

### 18.5 `RECIPIENTS_CHANGED` / `VERSION_CONFLICT`

- **Cause:** an account, group or configuration changed between your preview and your confirmation.
- **Identify:** a warning in the dialog, with a refreshed preview.
- **Steps:** review the new list and confirm again (or reload the page).
- **Expected:** the switch or activation succeeds.
- **Check:** Audit log.

### 18.6 `PAUSE_REQUIRED`

- **Cause:** you tried to change the selection that is in use, delete a group used by an active configuration, or delete an active configuration.
- **Identify:** the error message names the configuration.
- **Steps:** **Pause copying**, make the change, review the preview, then **Activate…**.
- **Expected:** the change is saved.
- **Check:** Copy Trading.

### 18.7 Session expired (`BROKER_SESSION_EXPIRED`, Connection = Expired)

- **Cause:** the daily broker session ended.
- **Identify:** Connection shows **Expired**; there is a critical alert.
- **Steps:** **Accounts → Connection → Reconnect** (type a TOTP code if no secret is stored).
- **Expected:** **Connected**.
- **Check:** Accounts, Alerts.

### 18.8 `TOTP_REQUIRED`

- **Cause:** no TOTP secret is stored (Angel One or Dhan).
- **Identify:** the connection dialog asks for **TOTP code (6 digits)**.
- **Steps:** type the current code, or store the secret via **Settings → Replace … API credentials**.
- **Expected:** **Connected**.
- **Check:** the connection dialog.

### 18.9 `BROKER_CONNECT_FAILED` (for example "Invalid totp and client combination")

- **Cause:** a wrong client code, MPIN, API key or TOTP secret, or the server clock is wrong.
- **Identify:** the error in the connection dialog; Connection shows **Error** or **Expired**, with a message.
- **Steps:**
  1. Re-check the credentials.
  2. Run `timedatectl set-ntp true`.
  3. Replace the credentials if needed.
- **Expected:** **Connected**.
- **Check:** Audit log (`account.connect_failed`).

### 18.10 Orders rejected for IP reasons (`BROKER_IP_NOT_ALLOWED`)

- **Cause:** the request did not come from the static IP registered in the SmartAPI app.
- **Identify:** an alert `BROKER_IP_NOT_ALLOWED`; Connection shows **Error**.
- **Steps:**
  1. Run the worker on the server whose IP is registered.
  2. Set `ANGEL_CLIENT_PUBLIC_IP`.
  3. Register the IP for **each** client.
- **Expected:** orders are accepted.
- **Check:** Alerts, the worker log.

### 18.11 Task BLOCKED: `STALE`

- **Cause:** the copy could not be sent within `MAX_COPY_DELAY_SECONDS` (60 s), for example because the worker was busy, stopped or rate-limited.
- **Identify:** the task reason `STALE`, or the event decision `STALE_EVENT (…s old)`.
- **Steps:** keep the worker healthy and check broker reachability. Late copies are never placed, by design.
- **Expected:** new orders are copied on time.
- **Check:** the worker log, Child copy tasks.

### 18.12 BLOCKED: `QTY_ZERO_AFTER_ROUNDING`

- **Cause:** multiplier × quantity is less than one lot (for example 0.5 × 75 with a lot size of 75).
- **Identify:** the task reason.
- **Steps:** use a larger multiplier, a **Fixed lots** rule, or a larger master quantity. Check with **Calculate quantities…**.
- **Expected:** a quantity of at least 1 lot.
- **Check:** Effective recipients with a sample order.

### 18.13 BLOCKED: `QTY_ABOVE_MAX`

- **Cause:** the calculated quantity is above the strictest cap. Copies are never reduced.
- **Identify:** the task reason, e.g. "computed 200 > max 150".
- **Steps:** raise the cap or lower the multiplier.
- **Expected:** the task is queued.
- **Check:** Accounts, Groups, Risk Management.

### 18.14 BLOCKED: `EXPOSURE_LIMIT` / `ORDER_VALUE_ABOVE_MAX` / `DAILY_LOSS_LIMIT`

- **Cause:** a risk limit was reached.
- **Identify:** the task reason and detail.
- **Steps:** review the limits on **Risk Management** and the account Settings. Exposure-reducing orders still go through.
- **Expected:** orders within the limits are copied.
- **Check:** Risk Management.

### 18.15 Event IGNORED: `MARKET_ORDER_BLOCKED` / `NO_REFERENCE_PRICE`

- **Cause:** the master placed a MARKET order, and the policy is **Do not copy**, or there is no fill or reference price yet.
- **Identify:** **Master events → Decision**.
- **Steps:** use LIMIT orders on the master, or set the policy to **Convert to LIMIT with buffer**. Give paper MARKET orders a reference price.
- **Expected:** the next order is copied as LIMIT.
- **Check:** Master events.

### 18.16 Task `UNKNOWN`

- **Cause:** a timeout or server error from the broker, or the worker stopped mid-submission.
- **Identify:** the status UNKNOWN; alert `ORDER_STATUS_UNKNOWN`.
- **Steps:**
  1. Wait for the reconciler, which checks the order book by order tag.
  2. If it is still unknown, check the child's broker app manually.
  3. Do **not** place the order again by hand until you have checked.
- **Expected:** the task resolves to ACKNOWLEDGED or FILLED (adopted), or it is safely re-queued after the grace window (`UNKNOWN_RECONCILE_GRACE_SECONDS`).
- **Check:** Copy task details → State history.

### 18.17 Task `REJECTED` (`CHILD_ORDER_REJECTED`)

- **Cause:** the broker refused the order (margin, price band, freeze quantity, instrument).
- **Identify:** the status REJECTED with the broker message.
- **Steps:** fix the cause in that child account. Rejected orders are not retried.
- **Expected:** later orders succeed.
- **Check:** Alerts, Copy task details.

### 18.18 `LIVE_DISABLED_BY_SERVER` / `LIVE_DISABLED`

- **Cause:** `LIVE_TRADING_ALLOWED=false`, which is the default.
- **Identify:** the error on activation, or tasks blocked with `LIVE_DISABLED`.
- **Steps:** only if you really intend to trade live, set `LIVE_TRADING_ALLOWED=true` and restart the API and the worker.
- **Expected:** LIVE activation is possible.
- **Check:** `.env`.

### 18.19 Cannot activate: `KILL_SWITCH_ACTIVE`

- **Cause:** the global kill switch is on.
- **Identify:** the header shows **KILL SWITCH ACTIVE**.
- **Steps:** **Risk Management → Kill switch ON — release… → password → Release**, then **Activate…** each configuration.
- **Expected:** the configuration becomes active.
- **Check:** Risk Management, Audit log.

### 18.20 LIVE configuration paused after a restart (`LIVE_PAUSED_ON_RESTART`)

- **Cause:** a safety rule: live trading never resumes automatically after a worker restart.
- **Identify:** a critical alert; Paused reason "Worker restart".
- **Steps:** review the preview, then **Activate… → LIVE**.
- **Expected:** the configuration is active again.
- **Check:** Alerts.

### 18.21 Master modification or cancellation not copied

- **Cause:** the copy option is off; the configuration was paused or the kill switch was on; or the child order had already filled (`CHILD_ORDER_NOT_OPEN`). The last case is common in paper, because children auto-fill after 1.5 s.
- **Identify:** the event decision `MODIFICATIONS_NOT_COPIED` / `CANCELLATIONS_NOT_COPIED`, or the task reason.
- **Steps:**
  1. Turn on **Copy master modifications** / **cancellations**.
  2. For paper tests, raise `PAPER_AUTO_FILL_MS`.
- **Expected:** MODIFY or CANCEL tasks are acknowledged.
- **Check:** Master events, Child copy tasks.

### 18.22 Paper master LIMIT order never fills

- **Cause:** by design, paper master LIMIT and SL orders stay open until you fill them.
- **Identify:** the master order book shows **Open** or **Trigger pending**.
- **Steps:** click **Fill** in the Simulator.
- **Expected:** **Filled**, and children are copied (if Copy when = filled).
- **Check:** Paper simulator.

### 18.23 No prices / P&L "Partially priced" / "Valuation engine offline"

- **Cause:** the market worker is not running, there is no market-data account, or the Angel session expired.
- **Identify:**
  - the P&L status is **Partially priced**, or the callout says *Valuation engine offline*;
  - **Settings → Market data source** shows the feed state.
- **Steps:**
  1. Start `pnpm dev:market`.
  2. Choose and connect an Angel One account under **Settings → Market data source**.
  3. Reconnect it daily.
- **Expected:** the status is **Live** during market hours and **Market closed** after.
- **Check:** `/api/v1/market/health`, the market-worker log.

### 18.24 Header shows "Updates paused" / figures not updating

- **Cause:** the browser lost its Socket.IO connection to the API, or the API is down. With Supabase, using the transaction pooler (port 6543) also breaks this.
- **Identify:** the header shows **Updates paused**; *"Live connection lost"* callouts.
- **Steps:**
  1. Check that the API is running.
  2. Reload the page.
  3. On Supabase, use the session pooler on port 5432.

  Copying continues on the server either way.
- **Expected:** **Live updates**.
- **Check:** the API log, the browser console.

---

## 19. Diagrams

### 19.1 Master → child flow (real architecture)

```mermaid
flowchart LR
  subgraph Broker["Broker / Paper simulator"]
    MB[(Master order book)]
    CB[(Child order books)]
  end
  subgraph Worker["Copy worker (apps/worker/src/worker.ts)"]
    W[MasterWatcher<br/>poll + Angel order WS] --> I[Ingestion<br/>master_order_updates → orders]
    I --> E[(copy_events<br/>dedup per config)]
    E --> P[Event processor<br/>locks config, checks kill switch / paused / stale]
    P --> R[Recipient resolution<br/>same service as UI preview]
    R --> T[(copy_tasks<br/>QUEUED / BLOCKED)]
    T --> X[Executor<br/>re-checks, then place / modify / cancel]
    X --> RC[Reconciler<br/>fills, UNKNOWN by order tag]
  end
  MB --> W
  X --> CB
  RC --> CB
  DB[(PostgreSQL)] --- E
  DB --- T
  API[API + Socket.IO] -->|NOTIFY| UI[Browser UI]
  DB --- API
```

### 19.2 Paper flow

```mermaid
sequenceDiagram
  participant U as You (Paper simulator page)
  participant API as API
  participant PB as Paper broker (paper_broker_orders)
  participant W as Copy worker
  participant MW as Market-data worker
  U->>API: POST /simulator/master-orders (NEW)
  API->>PB: placeSimulated (master)
  W->>PB: poll master order book (every 0.5 s)
  W->>W: event → recipients → tasks
  W->>PB: placeOrder for each child (LIMIT)
  PB-->>W: child auto-fills after PAPER_AUTO_FILL_MS
  W->>W: reconciler marks child FILLED
  MW->>MW: reload paper fills, value positions
  MW-->>API: NOTIFY ct_pnl
  API-->>U: live P&L via Socket.IO
```

### 19.3 Automate vs Manual

```mermaid
flowchart TD
  M[New master order] --> Q{Trading mode}
  Q -->|Automate — all enabled accounts| A1[All CHILD accounts with<br/>“Include in all enabled accounts”]
  Q -->|Automate — selected groups/accounts| A2[Groups + accounts in<br/>Automation recipients]
  Q -->|Manual account selection| A3[Groups + accounts in<br/>Manual account selection<br/>never falls back to all]
  A1 --> D[De-duplicate by account]
  A2 --> D
  A3 --> D
  D --> F{Eligible?<br/>enabled, connected, not blocked,<br/>group enabled, caps, limits}
  F -->|yes| Y[QUEUED task with quantity<br/>member > account > group > 1×]
  F -->|no| N[BLOCKED task with reason]
```

### 19.4 Market-data flow

```mermaid
flowchart LR
  B[Browser<br/>visible rows, detail page] -->|market:subscribe| API[API<br/>QuoteCacheService]
  API -->|market_subscriptions + NOTIFY ct_market_demand| MW[Market-data worker<br/>SubscriptionManager]
  POS[Open paper positions] --> MW
  AL[Market alerts] --> MW
  MW -->|single WS 2.0 + rate-limited REST| ANG[Angel SmartAPI]
  ANG --> MW
  MW -->|NOTIFY ct_market ticks| API
  MW -->|NOTIFY ct_pnl| API
  API -->|Socket.IO| B
  MW -.->|never| ORD[Order execution]
```

---

## 20. FAQ

1. **Can I place a BUY or SELL from the Stocks page?**
   No. That is not implemented. Use **Paper simulator** for a paper master, or your broker's app for a live master.

2. **Does copying stop if I close the browser?**
   No. The copy worker runs on the server.

3. **What happens if the worker stops?**
   Nothing is copied while it is down. Orders placed during the downtime are **not** copied after a restart (baseline rule), and LIVE configurations are paused on restart.

4. **Are orders I place in the Angel One app copied?**
   Yes, if the worker is running, the master is connected and in an active configuration, and the copy can be sent within 60 s. This is implemented, but verify it yourself with a paper configuration first.

5. **Will a child ever get the same order twice?**
   No. Events and tasks are deduplicated, and overlapping groups still give one copy per account.

6. **If a child is in two selected groups, which multiplier is used?**
   The member override, then the account override, then the default of the primary group (lowest Priority number, then oldest, then name), then 1×.

7. **Does the kill switch close my positions?**
   No. It pauses copying and blocks queued orders. It never cancels orders or squares off positions.

8. **Does pausing a configuration close positions or cancel orders?**
   No.

9. **How do I resume a paused configuration?**
   Click **Activate…** again and confirm the fresh preview.

10. **Can I give paper accounts virtual capital?**
    No. That is not implemented, and paper orders are never rejected for lack of funds.

11. **How do I exit a paper position?**
    Place the opposite order (SELL for a long, BUY for a short) on the master in the Simulator. It is copied to the children. There is no Exit button.

12. **Why did my child fill before the master?**
    With **Copy when = Master order accepted**, children are copied while the master LIMIT order is still open, and paper children auto-fill after 1.5 s. Choose **Master order filled** if you want the children to wait for the master fill.

13. **Why is my 0.5× child getting nothing?**
    Rounding gave 0 (`QTY_ZERO_AFTER_ROUNDING`). Use a larger multiplier or Fixed lots.

14. **Does a larger-than-allowed quantity get reduced to the cap?**
    No. It is blocked (`QTY_ABOVE_MAX`).

15. **Can I test my real Angel master without risking child accounts?**
    Yes. Activate the configuration in **Paper (simulated)** mode, and the child orders go to the simulator ([§12.4](#124-safe-rehearsal-live-master-with-paper-children)).

16. **Does the daily-loss limit work for paper accounts?**
    No. The paper simulator does not report P&L, so the limit cannot be checked, and you get an "unverifiable" alert.

17. **Can I copy trades into my clients' accounts?**
    Only with their formal authorisation, the broker's permission and whatever registration the law requires. Copy Desk does not provide any of that and makes no compliance claims.

18. **Is the paper P&L based on the price I asked for, or the price I got?**
    The price you got: P&L is calculated from **fills** (filled quantity × average fill price), on the server.

---

## 21. Feature matrix

| Feature | Paper | Live | Status | Limitations |
|---|---|---|---|---|
| Add master and child accounts | ✔ | ✔ (Angel One, Zerodha, Upstox, Fyers, Dhan) | Implemented | Live needs the broker's API app and a static IP per client |
| Angel One connect with MPIN + TOTP | — | ✔ | Implemented | Daily session. **No automatic scheduled reconnect**; you must click Reconnect. |
| Virtual capital / funds / margin display | ✘ | ✘ | Not Implemented | — |
| Groups (create, members, per-member rules, enable/disable, priority) | ✔ | ✔ | Implemented | — |
| Overlap de-duplication | ✔ | ✔ | Implemented | Group settings come from one primary group |
| Multiplier / fixed-lots quantity rules | ✔ | ✔ | Implemented | Caps block the copy, never reduce it. Rounding can give 0. |
| Automate — all enabled / selected | ✔ | ✔ | Implemented | — |
| Manual selection | ✔ | ✔ | Implemented | Saved **before** the order. No per-order picker. |
| Recipient preview with hash confirmation | ✔ | ✔ | Implemented | — |
| Paper master order entry (Simulator) | ✔ | — | Implemented | Paper masters only. No partial-fill button. No trigger simulation. |
| BUY/SELL ticket on the Stocks / stock detail page | ✘ | ✘ | Not Implemented | — |
| Detecting orders placed in the Angel One app/website | — | ✔ | Implemented — Requires Verification | Polling every 3 s plus order WS. Not copied when stale (> 60 s) or placed while the worker was down. |
| Copy modifications / cancellations | ✔ | ✔ | Implemented | Only while the child order is open and the configuration is active |
| MARKET → LIMIT conversion with buffer | ✔ | ✔ | Implemented | Waits for the master fill price. Tick 0.05 is assumed. |
| Order types LIMIT / MARKET / SL / SL-M | ✔ | ✔ | Implemented | Child orders are never MARKET |
| Products INTRADAY / DELIVERY / CARRYFORWARD / MARGIN | ✔ | ✔ | Implemented | Copied as given by the master |
| Live master → paper children rehearsal | ✔ | (real master) | Implemented | Children must be Connected |
| LIVE activation (password + phrase + server flag) | — | ✔ | Requires Configuration | `LIVE_TRADING_ALLOWED=false` by default. LIVE is paused on every worker restart. |
| Exit button / square off | ✘ | ✘ | Not Implemented | — |
| Bulk exit | ✘ | ✘ | Not Implemented | — |
| Master-to-child exit (opposite order) | ✔ | ✔ | Implemented | Not position-aware. Fixed lots or changed rules can over- or under-exit. |
| Partial exit via the master | ✔ | ✔ | Partially Implemented | Proportional only for multiplier rules |
| Orders & copy log, positions, child→master trace | ✔ | ✔ | Implemented | Positions are read-only |
| UNKNOWN reconciliation by order tag | ✔ | ✔ | Implemented | — |
| Paper P&L (realized, unrealized, charges, filters, live updates) | ✔ | ✘ | Implemented | Live P&L is not shown. No trend chart, no "Yesterday" tab, no "Master only" option (pick the master account). |
| Risk limits (qty, value, exposure, daily loss, allow-lists) | ✔ | ✔ | Implemented | Daily loss can't be checked on paper. Exposure is approximated from today's orders. |
| Kill switch | ✔ | ✔ | Implemented | Does not cancel orders or exit positions |
| Market data (quotes, charts, depth, alerts, news) | ✔ | ✔ | Requires Configuration | Needs a connected Angel One market-data account and the market worker |
| Static-IP / regulatory compliance | — | — | Requires Verification | Your responsibility. Copy Desk makes no compliance claims. |

### UI and backend discrepancies found

1. **Dhan credential hint:** it says "PIN (+ TOTP secret, so daily reconnects are automatic)". The backend has **no scheduled reconnect**; `connectAccount` is called only from the API's Connect/Reconnect endpoints. A stored secret only removes the need to type a code. The same applies to the Angel One TOTP secret.
2. **Resume:** the UI has no "Resume" button. Resuming is done with **Activate…**, which is correct, but users looking for "Resume" may not find it.
3. **"Master" P&L filter:** the panel has no Master option. The master appears as an ordinary account in the Account list.
4. **Paper child fills ignore market prices:** child orders fill at their own price after `PAPER_AUTO_FILL_MS`, so the paper P&L of children reflects order prices, not the market.
5. **`autoResumeOnRestart`:** it exists in the API (`PATCH` with `confirmAutoResume` for LIVE) but has **no UI control**.
6. **Partial fills:** supported by the simulator API (`FILL` with a quantity) but not exposed in the Simulator page.

---

## 22. Glossary

| Term | Meaning |
|---|---|
| **Master** | The account whose orders are copied |
| **Child** | An account that receives copies |
| **Configuration** | Links one master to its recipients, mode and order-handling rules |
| **Execution mode** | **PAPER** (simulated child orders) or **LIVE** (real child orders) |
| **Trading mode** | **AUTOMATE** or **MANUAL** recipient selection |
| **Master event** | One stored change of a master order (NEW, MODIFY or CANCEL) |
| **Copy task** | One child order action (PLACE, MODIFY or CANCEL) for one account |
| **Order tag** | A deterministic tag on each child order, used for reconciliation |
| **Baseline** | The worker's first poll after starting. Those orders are never copied as new. |
| **Kill switch** | A global stop for new copying |
| **Fill** | An executed quantity at a price |

---

## 23. Source-code index

| Topic | File |
|---|---|
| Routes / sidebar / header | `apps/web/src/main.tsx`, `apps/web/src/components/Layout.tsx` |
| Accounts UI / API | `apps/web/src/pages/Accounts.tsx`, `apps/api/src/modules/accounts/routes.ts` |
| Broker connect / session | `packages/engine/src/brokers.ts` |
| Groups UI / API | `apps/web/src/pages/Groups.tsx`, `GroupDetail.tsx`, `apps/api/src/modules/groups/routes.ts` |
| Configuration UI | `apps/web/src/pages/ConfigurationDetail.tsx`, `components/ModeControl.tsx`, `components/ActivateDialog.tsx` |
| Configuration API / service | `apps/api/src/modules/copy-configurations/routes.ts`, `packages/engine/src/configuration-service.ts` |
| Master detection | `packages/engine/src/master-watcher.ts`, `packages/engine/src/ingestion.ts` |
| Event → tasks, order building | `packages/engine/src/event-processor.ts` |
| Recipients and exclusions | `packages/engine/src/recipient-resolution.ts` |
| Quantity rules | `packages/shared/src/quantity.ts` |
| Sending orders | `packages/engine/src/executor.ts` |
| Reconciliation | `packages/engine/src/reconciler.ts` |
| Paper broker / simulator | `packages/broker-adapter/src/paper.ts`, `packages/engine/src/simulator.ts`, `apps/web/src/pages/Simulator.tsx` |
| Orders & copy log | `apps/web/src/pages/Activity.tsx`, `apps/api/src/modules/orders/routes.ts` |
| Risk / kill switch | `apps/web/src/pages/Risk.tsx`, `components/KillSwitch.tsx`, `apps/api/src/modules/risk/routes.ts`, `packages/engine/src/risk-snapshots.ts` |
| Paper P&L | `apps/web/src/components/pnl/PaperPnlPanel.tsx`, `apps/api/src/modules/paper-pnl/service.ts`, `packages/engine/src/paper-pnl.ts`, `packages/shared/src/pnl.ts` |
| Market data | `apps/worker/src/market-worker.ts`, `apps/web/src/pages/market/*`, `docs/MARKET_DATA_PNL_RATE_LIMITS.md` |
| Enums / schemas | `packages/shared/src/enums.ts`, `packages/shared/src/schemas.ts`, `packages/database/prisma/schema.prisma` |
| Setup | `README.md`, `docs/DATABASE_AND_ACCOUNTS_SETUP.md`, `.env.example` |
