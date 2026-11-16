# Copy Desk — Complete setup guide: database, login, accounts, groups and copying

This one document takes you from an empty machine to a working copy setup:

| Part | You will… | Time |
|---|---|---|
| [1. Prepare `.env` and secrets](#part-1--prepare-env-and-secrets) | Create the config file and generate two secret keys | 5 min |
| [2A. Database: local PostgreSQL](#part-2a--database-option-a-local-postgresql) | One command on your laptop or VPS | 5 min |
| [2B. Database: Supabase](#part-2b--database-option-b-supabase) | Hosted PostgreSQL, locked down | 20 min |
| [3. Start the app and create your login](#part-3--start-the-app-and-create-your-login) | Sign in for the first time | 5 min |
| [4. Add broker accounts](#part-4--add-broker-accounts) | Master and child accounts: paper, Angel One, Zerodha, Upstox, Fyers, Dhan | 10 min per account |
| [5. Set child account rules](#part-5--set-rules-for-each-child-account) | Quantity, limits, eligibility | 5 min |
| [6. Create groups](#part-6--create-groups) | e.g. *My Family*, *Plan 1*, *Plan 2* | 5 min |
| [7. Create a copy configuration and test it](#part-7--create-a-copy-configuration-and-test-it-in-paper) | Choose recipients, activate in PAPER, test | 10 min |
| [8. Risk limits and kill switch](#part-8--risk-limits-and-the-kill-switch) | Server-enforced safety | 5 min |
| [8B. Market data (optional)](#part-8b--market-data-optional) | Live index/stock prices, watchlists, market alerts, news | 5 min |
| [9. Backups](#part-9--backups-and-restore) | Local or Supabase | 5 min |
| [10. Troubleshooting](#part-10--troubleshooting) | Common errors and fixes | — |
| [Appendix A: do it all through the API](#appendix-a--do-everything-through-the-api) | One script, or curl commands | — |
| [Appendix B: what is stored where](#appendix-b--what-is-stored-in-the-database) | Tables and how they connect | — |

> **Safety first.** Everything in this guide runs in **PAPER** (simulated) mode. Live trading stays off (`LIVE_TRADING_ALLOWED=false`) until you deliberately enable it. Adding and connecting broker accounts **does not place orders**. See README → *Live trading* only after Part 7 works in paper mode.

---

## How everything fits together

```
Your login (user)
 ├── Broker accounts ──── MASTER  (where you trade; orders are copied FROM here)
 │                    └── CHILD   (receive copies; each has its own rules and limits)
 ├── Groups ───────────── named sets of child accounts ("My Family", "Plan 1 Customer"…)
 │                         each with a default quantity rule, limits and a priority
 └── Copy configurations ─ "copy master X to …"
                            • Trading mode: AUTOMATE (all eligible / selected) or MANUAL (hand-picked)
                            • Execution: PAPER (simulated) or LIVE
                            • Recipients come from groups and/or individual accounts
```

A child that belongs to two selected groups still gets **one** order. When groups overlap, the group with the **lower priority number** decides its rules. Rules set on a single account or group member take precedence over the group default.

---

## Part 1 — Prepare `.env` and secrets

```bash
cd copy-trading-platform
cp .env.example .env
```

Generate the two secrets and paste them into `.env`:

```bash
node -e "console.log('JWT_ACCESS_SECRET=' + require('crypto').randomBytes(48).toString('base64url'))"
node -e "console.log('CREDENTIALS_ENCRYPTION_KEY=' + require('crypto').randomBytes(32).toString('base64'))"
```

| Setting | What it's for | Must-know |
|---|---|---|
| `DATABASE_URL` | The main database | Set in Part 2A or 2B |
| `TEST_DATABASE_URL` | A separate database **only for automated tests** | Tests **erase** it. Always point it at a local throwaway DB, never Supabase or production |
| `JWT_ACCESS_SECRET` | Signs login tokens | 32+ characters |
| `CREDENTIALS_ENCRYPTION_KEY` | Encrypts broker API keys/secrets, PINs, TOTP secrets and session tokens in the database (AES-256-GCM) | **Back it up in a password manager.** If you lose or change it, stored broker credentials can't be decrypted and you must re-enter them for every account. It is *not* included in database backups |
| `LIVE_TRADING_ALLOWED` | Server-wide master switch for real orders | Keep it `false` during setup |
| `ALLOW_REGISTRATION` | Whether new logins can be created | Set it to `false` after you've created yours (Part 3) |

---

## Part 2A — Database option A: local PostgreSQL

Use this for development, or on your VPS. It is the simplest and lowest-latency option, because the database sits next to the worker.

### One command (Debian/Ubuntu)

```bash
./scripts/setup-local-db.sh
```

The script reads the user, password and database names from your `.env`, so set them first, for example:

```env
DATABASE_URL=postgresql://copytrader:CHOOSE_A_STRONG_PASSWORD@localhost:5432/copytrader?schema=public
TEST_DATABASE_URL=postgresql://copytrader:CHOOSE_A_STRONG_PASSWORD@localhost:5432/copytrader_test?schema=public
```

It then does the following:
1. installs PostgreSQL 17 if missing, and starts it;
2. creates the database user and both databases (or updates the password if they exist);
3. installs dependencies, generates the Prisma client and applies all migrations to both databases;
4. loads demo data: `demo@example.com` / `DemoPass#2026`, with one paper master and 5 paper children. Skip this with `SEED_DEMO=0`.

It is safe to re-run at any time; existing data is kept. It refuses to run if `DATABASE_URL` points at a non-local host.

### Manual steps (other systems, or if you prefer)

```bash
# macOS: brew install postgresql@17 && brew services start postgresql@17
sudo -u postgres psql -c "CREATE ROLE copytrader LOGIN CREATEDB PASSWORD 'CHOOSE_A_STRONG_PASSWORD';"
sudo -u postgres createdb -O copytrader copytrader
sudo -u postgres createdb -O copytrader copytrader_test
pnpm install
pnpm db:generate
pnpm db:migrate            # main database
pnpm db:migrate:test       # test database
pnpm db:seed:demo          # optional demo data
```

### On a VPS: keep the database private

- PostgreSQL on Debian/Ubuntu listens on `localhost` only by default. Keep it that way, and don't open port 5432 in the firewall (`ufw allow` only 22, 80 and 443).
- Use a long random password, and turn on the backup timer (Part 9).

---

## Part 2B — Database option B: Supabase

Supabase is hosted PostgreSQL, so the app works with it unchanged. Two things are essential: the **right connection string**, and **locking down Supabase's automatic public API**.

### Step 1 — Create the project

1. In the Supabase dashboard, click **New project**.
2. **Region:** choose the one closest to your VPS. For a VPS in India, use **Mumbai**. Every copied order makes several database round-trips, so a distant region slows copying down.
3. **Database password:** generate a long one and save it in your password manager.
4. If the creation screen offers it, choose **Postgres only / disable the Data API**. Copy Desk doesn't use it.
5. For live trading, use a paid plan, and check its backup and point-in-time-recovery terms.

### Step 2 — Get the correct connection string (important)

In the project, click **Connect** and copy the **Session pooler** string (port **5432**):

```env
DATABASE_URL="postgresql://postgres.<project-ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres?sslmode=require"
```

| Connection option | Use it? | Why |
|---|---|---|
| **Session pooler**, port 5432 | ✅ **Yes** | Supports everything the app needs and works over IPv4 |
| Direct, `db.<ref>.supabase.co` | Only if your server has IPv6 | Works, but direct connections are IPv6-only unless you buy Supabase's IPv4 add-on. Without IPv6 they time out |
| **Transaction pooler**, port 6543 | ❌ **No** | Breaks two features the app relies on: **LISTEN/NOTIFY** (live updates in the UI) and the worker's **advisory lock** (which stops two workers reading the same master orders). Many Prisma guides recommend 6543; that advice is for serverless apps, not this one |

Notes:
- If your password contains special characters (`@ : / # ? &`), URL-encode them, for example `@` becomes `%40`.
- Optional, for small Supabase plans: add `&connection_limit=5` to cap how many connections each process opens.
- Keep `TEST_DATABASE_URL` pointing at a **local** database (Part 2A). The tests erase their database.

### Step 3 — Lock it down (do all four)

1. **Disable the Data API.** In the dashboard's **Data API** settings, switch **Enable Data API** off. Supabase otherwise publishes your tables over REST and GraphQL to anyone with the project's public anon key. Copy Desk never uses that API.
2. **Network Restrictions.** Under **Database → Settings → Network Restrictions**, allow only your VPS's static IP (e.g. `203.0.113.10/32`). Add your own IP temporarily if you run migrations from your laptop, then remove it.
3. **SSL enforcement.** Under **Database → Settings → SSL Configuration**, turn on *Enforce SSL*.
4. **Run the hardening script** (Step 5) as a second layer, in case the Data API is ever switched back on.

### Step 4 — Create the tables

From your laptop or the VPS, with `DATABASE_URL` set as in Step 2:

```bash
pnpm install
pnpm db:generate
pnpm db:migrate
```

Don't run `scripts/setup-local-db.sh` for Supabase; it only sets up local servers.

### Step 5 — Run the hardening SQL (after every migration)

```bash
psql "postgresql://postgres.<project-ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres?sslmode=require" \
     -f infra/database/supabase-hardening.sql
```

Alternatively, paste the contents of [`infra/database/supabase-hardening.sql`](../infra/database/supabase-hardening.sql) into the Supabase **SQL editor**.

The script does two things:
- turns on Row Level Security for every table, with **no policies**, which denies all access to Supabase's API roles;
- removes every privilege the `anon` and `authenticated` roles have, including on tables created later.

The app connects as the table owner, which bypasses RLS, so it keeps working normally. This was tested: with RLS on all 24 tables, all 79 automated tests pass, and the `anon` role gets `permission denied`.

The script ends with a check that must return **0 rows**. Re-run it after each `pnpm db:migrate`, because new tables need it too.

### Step 6 — Verify

- Supabase **Security Advisor**: no "RLS disabled in public" warnings.
- After starting the app (Part 3): `curl http://127.0.0.1:4000/api/v1/readiness` returns `"status":"ready"`.
- In the UI top bar, **Live updates** is green. If it isn't, you are probably on port 6543 (see Part 10).

### What not to use from Supabase

Copy Desk has its own login, live updates and file handling. **Supabase Auth, Realtime and Storage are not used.** Supabase is only the PostgreSQL host here.

---

## Part 3 — Start the app and create your login

**Development** (three terminals):

```bash
pnpm dev:api        # API on :4000
pnpm dev:worker     # the copy engine; must always be running
pnpm dev:web        # UI on http://localhost:5173
```

**Single-port alternative:** run `pnpm --filter @ct/web build`, set `WEB_DIST_DIR=../web/dist` in `.env`, and open **http://localhost:4000**. You won't need `dev:web`.

**Production:** use the systemd services in `infra/` (README → *Deployment*).

**Create your login:**
1. Open the app and choose **Create account**.
2. Enter your email, a password (at least 10 characters, with a letter and a number) and an optional display name.
3. Then, on a server, set `ALLOW_REGISTRATION=false` in `.env` and restart the API, so nobody else can register. Each login only ever sees its own accounts and data.

If you loaded the demo data, you can sign in as `demo@example.com` / `DemoPass#2026` instead.

---

## Part 4 — Add broker accounts

Open **Accounts** and click **Add account**. Every setup needs **one master** and **one or more children**.

### 4.1 Paper accounts (for testing; start here)

| Field | Value |
|---|---|
| Broker | **Paper (simulated)** |
| Role | **Master (source of orders)** or **Child (receives copies)** |
| Client code | Any label of letters, numbers, `-` or `_` (e.g. `PMASTER`, `PWIFE`) |
| Display name | e.g. *My master*, *Wife*, *Dad* |
| Eligible for "Automate — all enabled accounts" | Children only. Tick it if this child should receive copies in Automate-all mode |

Paper accounts are connected immediately. You can test the whole flow with them, using the **Paper simulator** to place fake master orders (Part 7).

### 4.2 Angel One accounts (real broker)

#### Before you start: get the credentials from Angel One

Do this **for each Angel One account** (master and every child). Each client needs its own SmartAPI key.

1. **Static IP (mandatory for API orders since 1 April 2026).** Your VPS must have a static public IPv4 address. Angel One maps **one static IP to one client**. It can be shared only within a SEBI-defined family, on written request to the broker. Several children placing orders from one server therefore need either family approval or separate IPs. This is a broker rule, not an app limitation.
2. **Create a SmartAPI app (API key).** Sign up or sign in at `smartapi.angelone.in` (also reachable as `smartapi.angelbroking.com`) and create an app:
   - API type: **Trading API**;
   - App name: anything, without spaces;
   - Redirect URL: any URL (e.g. `http://127.0.0.1`), since Copy Desk doesn't use it;
   - **Primary static IP:** your VPS's public IPv4 address. A backup IP is optional.

   Copy the generated **API key**.
3. **Enable TOTP.** Go to `smartapi.angelbroking.com/enable-totp`, enter your client ID and MPIN, then the OTP sent by SMS or email. You'll see a **QR code** and a **secret key**:
   - scan the QR code into an authenticator app, for your own manual logins;
   - **copy the secret key**, which you'll paste into Copy Desk.
4. Note your **client code** (Angel One client ID) and your **MPIN**.

Also set these in `.env` on the server, matching what you registered with Angel One:

```env
ANGEL_CLIENT_PUBLIC_IP=203.0.113.10     # the registered static IP
ANGEL_CLIENT_LOCAL_IP=10.0.0.5          # the server's private IP
ANGEL_MAC_ADDRESS=aa:bb:cc:dd:ee:ff     # the server's MAC address
```

#### Add the account in Copy Desk

**Accounts → Add account**:

| Field | Value |
|---|---|
| Broker | **Angel One (SmartAPI)** |
| Role | Master or Child |
| Client code | Your Angel One client ID |
| Display name (optional) | Leave empty to use the name from Angel One (see 4.5), or type e.g. *Brother (Angel)* |
| SmartAPI key | The API key from step 2 |
| PIN / MPIN | Your MPIN |
| TOTP secret (optional) | The secret key from step 3 (recommended) |
| Eligible for "Automate — all enabled accounts" | Children only |

The account starts as **Not verified**. On its row, click **Connect**, then **Connect & verify**:
- **With a TOTP secret:** Copy Desk generates the 6-digit code itself, so it can log in automatically each day. Angel One ends every session at midnight.
- **Without one:** type the current code from your authenticator into **TOTP code (6 digits)**, every time you connect (at least daily).
- **On success** the status turns **Connected**.
- **On failure** the broker's own message is shown, e.g. *"Invalid totp and client combination"*. See Part 10.

Verifying only logs in; it never places an order.

**How credentials are stored:**
- They are encrypted with `CREDENTIALS_ENCRYPTION_KEY` and **never sent back to the browser**. The API reports only whether credentials exist (`hasCredentials`) and shows a masked client code such as `A1•••67`.
- To change them, use **Settings → Replace … API credentials**. Fields you leave blank keep their stored value. The account then needs connecting again.

### 4.3 Zerodha, Upstox and Fyers (log in on the broker's page)

These three brokers don't let an app log in with your password. Instead you click **Login with …** in Copy Desk, sign in on the broker's own page (password, TOTP — Copy Desk never sees them), and the broker sends you back with a one-time code that Copy Desk exchanges for the day's session.

**One-time setup per account** (master and every child — each client needs its own API app):

| | Zerodha (Kite Connect) | Upstox | Fyers |
|---|---|---|---|
| Create the app at | `developers.kite.trade` | `account.upstox.com/developer/apps` | `myapi.fyers.in/dashboard` |
| You get | API key + API secret | API key + API secret | App ID (looks like `XXXXXXXX-100`) + secret |
| Client code to enter | Kite user ID, e.g. `AB1234` | Upstox UCC, e.g. `7AB123` | Fyers ID, e.g. `XA12345` |
| Session lasts until | ~6:00 AM next day | ~3:30 AM next day | ~6:30 AM next day; **renewable for ~15 days** without the browser if you store your 4-digit PIN |

When creating the app:
1. **Redirect URL** — paste the exact URL shown in Copy Desk's *Add account* dialog. It is
   `https://<your-domain>/api/v1/broker-auth/callback/zerodha` (or `/upstox`, `/fyers`). Set `PUBLIC_BASE_URL=https://<your-domain>` in `.env` so this URL is stable; it must be **HTTPS** in production (`http://localhost:4000/…` works for local testing where the broker allows it).
2. **Static IP** — enter your server's static public IPv4 (mandatory for API orders since 1 April 2026, same family-sharing rules as Angel One).
3. Check the broker's current API pricing/plan on its developer site; this app doesn't change it.

**Add the account in Copy Desk:** Accounts → Add account → pick the broker → client code → API key + secret (Fyers: optional PIN for renewals) → leave **Display name** empty to take the name from the broker → **Add account**.

**Connect (each trading day):** on the account row click **Connect → Login with Zerodha/Upstox/Fyers**. A new tab opens on the broker's login page; after you sign in it returns to `/accounts` and shows *"Broker login complete"*. The status becomes **Connected** and the display name fills in.
- The login link is single-use and expires after 10 minutes. The server stores only a SHA-256 hash of it, tied to your user and that account.
- If you sign in to a **different** broker account than the client code you added, Copy Desk refuses it (*"You logged in to a different Zerodha account…"*).
- Fyers with a stored PIN: **Renew session** extends the session without the browser until the refresh token expires (~15 days).

### 4.4 Dhan (PIN + TOTP, like Angel One)

1. On `web.dhan.co` → **My Profile → DhanHQ Trading APIs**: set your **static IP**, and enable **TOTP** for API login (save the secret shown with the QR code).
2. Add the account: Broker **Dhan (DhanHQ)**, client code = your **Dhan Client ID** (10 digits), **PIN** = your Dhan login PIN, **TOTP secret** = the secret from step 1 (optional but recommended).
3. **Connect & verify**. With a stored TOTP secret the daily reconnect needs no typing; without it, type the 6-digit code. Sessions last 24 hours.
4. Alternative: instead of PIN/TOTP paste a 24-hour **access token** generated on the same Dhan page. You must paste a new one every day.

Dhan returns the account holder's name with the token, so the display name fills in on connect.

### 4.5 Display names — automatic from the broker, or your own

- **Leave Display name empty** when adding a real broker account → it shows a temporary name (e.g. *Zerodha AB••34*) and, on the first successful connect, takes the **account holder's name from the broker** (Angel One/Zerodha/Upstox/Fyers profile, Dhan token response). It keeps following the broker name on later connects. The table shows *"name from broker"* under it.
- **Type a name** (when adding, or later in **Settings**) → that name is **yours and is never overwritten** by the broker. The broker's name is still recorded and shown in the Connection dialog.
- **Switch back:** Settings → **Use name from <broker>**.

### 4.6 Copying between different brokers

A master at one broker can be copied to children at any other supported broker (e.g. Zerodha master → Angel One, Upstox and Dhan children).
- Instruments are matched by **exchange + exchange token** (the same number at every broker). Copy Desk downloads each broker's public instrument file (cached 12 h, `INSTRUMENT_REFRESH_HOURS`) to find the child broker's symbol. Dhan uses the exchange token directly.
- Supported in this version: **NSE, BSE, NFO, BFO** (equity and equity/index F&O). MCX and currency copies across brokers are **refused** (copy task REJECTED with `UNSUPPORTED_EXCHANGE`), never guessed.
- If an instrument can't be found at the child broker, that child's copy is **REJECTED** (`INSTRUMENT_NOT_FOUND`) and nothing is sent; other children are unaffected.
- Products map as: Intraday → MIS / I / INTRADAY; Delivery → CNC / D / CNC; Carry-forward (F&O) → NRML / D / MARGIN. Order types: LIMIT, MARKET (converted to LIMIT by default), SL, SL-M.
- Live behaviour against the real Zerodha, Upstox, Fyers and Dhan APIs is **untested**: the adapters are verified against documented request/response formats with mock servers only. Run in PAPER first, then try LIVE with one small order per broker.

**Rules the server enforces:**
- the same client code can't be added twice;
- a master can't be a child in its own configuration;
- only children can be automation-eligible;
- removing an account keeps its history (re-adding the same client code restores it).

---

## Part 5 — Set rules for each child account

On **Accounts**, open a child's **Settings**:

| Setting | Meaning |
|---|---|
| **Copying enabled** | Master switch for this child. When off, it receives nothing from any configuration |
| **Include in "all enabled accounts"** | Opt-in for *Automate — all enabled accounts* mode |
| **Quantity override → Rule** | *No override* (use the group's rule), *Multiplier* (× the master's quantity) or *Fixed lots* (always N lots) |
| **Max qty per order** | Hard cap. Orders above it are **blocked, never shrunk** |
| **Max open exposure (₹)** | Blocks new exposure above this amount. Estimated from today's copied orders |
| **Max daily loss (₹)** | Blocks new orders once today's loss reaches this amount. Uses broker P&L read about every 60 s. If the broker reports no P&L (and always for paper accounts), it can't be enforced and a `DAILY_LOSS_UNVERIFIABLE` alert tells you so |
| **Risk block** + **Block reason** | Manually stop this child from receiving copies |

**Quantity precedence** (the first one set wins): group-member override > account override > group default > 1× the master. Quantities round **down** to whole lots, and the strictest cap among member, account, group and risk settings applies.

---

## Part 6 — Create groups

Open **Groups** and click **New group** (or **Create a group**). Groups are free-form; nothing is hard-coded. Typical examples:

| Group | Default quantity rule | Priority |
|---|---|---|
| My Family | Multiplier × 1 | 10 |
| Plan 1 Customer | Fixed number of lots: 1 | 20 |
| Plan 2 Customer | Multiplier × 2 | 30 |

| Field | Meaning |
|---|---|
| Name / Description | Anything |
| Master account (optional) | Tie the group to one master, or leave it as *Any master* |
| Default quantity rule | *Multiplier of master qty* or *Fixed number of lots* (plus "Lots per order") |
| Max quantity per child order | Cap for every member |
| Allowed exchanges / Allowed product types | Allowlists (e.g. `NSE`, `NFO`; `INTRADAY`). Empty means all are allowed |
| Priority | When a child is in several selected groups, the **lower number** decides its settings. It still receives **one** order |
| Group enabled | Turning a group off removes its members from every configuration that uses it, unless they are selected some other way |

Then open the group:
1. Click **Add members** and pick child accounts. A child can be in several groups; a master can't be added.
2. Use **Quantity rule for this member** for per-person overrides, e.g. *Wife: Fixed 2 lots*.
3. **Remove from group** takes a member out without deleting the account.

Every change is written to the audit log (**Alerts & audit**).

---

## Part 7 — Create a copy configuration and test it in PAPER

### 7.1 Create

Open **Copy configurations**, click **New configuration**, then:
- **Name:** e.g. *Family copy*;
- **Master account:** the master to copy from;
- **Initial trading mode:** Manual or Automate.

Click **Create (paused)**. New configurations are always **paused** and in **PAPER**.

### 7.2 Choose recipients

On the configuration page:

| Trading mode | Who receives copies | Where to choose |
|---|---|---|
| **Automate — all enabled accounts** | Every child that is copy-enabled, opted in to "all enabled accounts", connected and not blocked | Account settings (Part 5) |
| **Automate — selected groups/accounts** | Members of the groups and accounts you select | **Automation recipients (selected scope)** → Groups / Individual accounts → **Save selection** |
| **Manual account selection** | Only the groups and accounts you hand-pick | **Manual account selection** → **Save selection** |

**Effective recipients (current mode)** shows exactly who would receive the next copy, and why anyone is excluded (disabled, disconnected, blocked, over a limit…). The engine uses the same server-side check for every real order.

Optionally, use **Calculate quantities for a sample master order** to see each child's quantity before any trading.

### 7.3 Order handling (optional)

| Setting | Options |
|---|---|
| Copy when | *Master order accepted* or *Master order filled* |
| Master MARKET orders | *Convert to LIMIT with buffer* (default 0.5%, see **Limit price buffer (%)**) or *Do not copy*. Angel One restricts market orders sent by algorithms |
| Copy master modifications / cancellations | Propagate the master's changes to the child orders |

### 7.4 Activate in PAPER

1. Click **Activate…**.
2. Check the recipient preview in the dialog.
3. Choose **PAPER** and confirm.

If the recipients changed since you opened the dialog, the server refuses and shows the new list. It never activates on stale information.

### 7.5 Test with the Paper simulator

1. Open **Paper simulator**, choose your **paper** master, and place an order (e.g. `SBIN-EQ`, BUY, LIMIT, 800 × 10).
2. Within a few seconds, **Dashboard** and **Orders & copy log** show one copy per child, e.g. *Wife: FILLED qty 2* (her 2-lot override) and *Dad: FILLED qty 10* (1× the master).
3. Try **Modify**, **Fill** and **Cancel** on the simulator row, and watch the children follow.

The worker keeps copying even with the browser closed.

### 7.6 Pause and switch modes

- **Pause copying** stops *new* copies at once.
- Switching mode shows the new recipient list and needs your confirmation.

Neither one closes positions or cancels open orders. Manage those in the broker.

---

## Part 8 — Risk limits and the kill switch

**Risk controls** page:
- **Limits per configuration and group:** pick a scope, then set *Max qty / order*, *Max order value*, *Max open exposure*, *Max daily loss* and *Allowed exchanges*, tick **Enforce these limits**, and click **Save limits**. The server enforces these on every order, on top of the account limits from Part 5.
- **Global kill switch:** also available as the red button in the top bar. It immediately pauses **every** configuration. Releasing it needs your password, and nothing resumes by itself; you re-activate each configuration. It never cancels open orders and never squares off positions.

---

## Part 8B — Market data (optional)

The **Markets** pages work alongside copy trading but never touch it:
- Market Overview, Indices, Stocks, Top Gainers & Losers, Heatmap, Sector Analysis, Watchlists, Market News and Market Alerts;
- market cards on the Dashboard.

1. **Start the market-data worker.**
   - Development: `pnpm dev:market`.
   - VPS: `systemctl enable --now copy-desk-market`.
   - PM2: the entry is in `ecosystem.config.cjs`.

   It is a separate process. Stopping it doesn't affect copy trading.
2. **Connect an Angel One account** on **Accounts** (Part 4). Any role works. It only *reads* market data with it.
3. **Settings → Market data source**: pick that account and click **Save**. Within a few seconds, the feed badge changes to **Streaming**.
4. Open **Market Overview**. Every value shows when it was received:
   - **Live**: fresh, market open.
   - **Stale**: older, or the feed is interrupted.
   - **Cached**: market closed, last values received.

Without step 3, market pages say *Market data source not configured* and show no prices. Nothing is simulated.

The Angel session expires daily, as it does for trading. Reconnect it on **Accounts**, and the market feed resumes on its own. News headlines (RSS: ET, Mint, Business Standard, RBI, NSE, BSE) are collected even without an Angel account. Market alerts are checked on the server, so you get them in-app even if the browser was closed when they fired.

| Symptom | Fix |
|---|---|
| Badge **Not configured** | Settings → Market data source → choose a connected Angel One account |
| Badge **Worker offline** | Start `pnpm dev:market` / `systemctl start copy-desk-market` |
| Badge **Waiting for session** | The chosen Angel account is disconnected or expired → reconnect it on Accounts |
| Charts say *Chart unavailable* / 429 | Not configured, or SmartAPI's historical rate limit (3/s, 120/min) was hit; retry shortly |

---

## Part 9 — Backups and restore

### Local PostgreSQL

```bash
DATABASE_URL=... BACKUP_DIR=/var/backups/copy-desk ./infra/deployment/backup.sh
```

On a server, enable the systemd timer `copy-desk-backup.timer` (twice daily), and copy the backups off the server.

To restore:
1. stop the worker and the API;
2. run `./infra/deployment/restore.sh <dump> <empty-target-db-url>`;
3. run `pnpm db:migrate`;
4. start the services;
5. compare the Orders page with each broker's order book before re-activating.

### Supabase

```bash
BACKUP_SCHEMA=public DATABASE_URL="<session-pooler-url>" ./infra/deployment/backup.sh
```

- `BACKUP_SCHEMA=public` dumps only Copy Desk's tables, not Supabase's internal schemas.
- Your `pg_dump` must be the same major version as the Supabase database, or newer.
- Supabase's own dashboard backups depend on your plan. Keep this script's off-site copy as well.

**Either way:** `CREDENTIALS_ENCRYPTION_KEY` and `JWT_ACCESS_SECRET` are **not** in any backup. Keep them in your password manager, or restored broker credentials can't be decrypted.

---

## Part 10 — Troubleshooting

| Symptom / error | Cause | Fix |
|---|---|---|
| `Can't reach database server` / P1001 | Database not running, or wrong host or port | Local: `sudo pg_ctlcluster 17 main start`. Supabase: check the session-pooler host, Network Restrictions (is your IP allowed?) and `sslmode=require` |
| Connection **times out** to `db.<ref>.supabase.co` | Direct Supabase connection is IPv6-only | Use the **Session pooler** string (Part 2B, Step 2) |
| `prepared statement "s0" already exists` | Using the transaction pooler (6543) | Switch to the **session pooler, port 5432** |
| UI shows **Live updates** grey and only refreshes on reload, or the worker logs about leadership repeatedly | LISTEN/NOTIFY or advisory locks broken by the transaction pooler | Same fix: port **5432** session pooler |
| `password authentication failed` | Wrong password, or special characters not URL-encoded | Re-copy it; encode `@` as `%40`, `#` as `%23`, etc. |
| `REGISTRATION_DISABLED` | `ALLOW_REGISTRATION=false` | Set it to `true` temporarily, create the login, then set it back |
| `ACCOUNT_EXISTS` | That client code is already added for this broker | Edit the existing account instead |
| `VALIDATION_ERROR` → "… is required" | Missing broker credentials (Angel: key + PIN; Zerodha/Upstox/Fyers: key + secret; Dhan: PIN or access token) | Fill in the fields the dialog marks as required |
| `OAUTH_REQUIRED` on Connect | Zerodha / Upstox / Fyers need a browser login | Click **Login with …** in the Connection dialog |
| Broker page says *invalid redirect URL* / *redirect_uri mismatch* | The redirect URL in the broker app differs from Copy Desk's | Copy it exactly from the Add-account dialog (or `GET /api/v1/accounts/broker-auth-info`); set `PUBLIC_BASE_URL` |
| Back on Accounts with *"login link has expired or was already used"* | The login took over 10 minutes, or the page was reloaded | Click **Login with …** again |
| *"You logged in to a different … account"* | Signed in to another client ID at the broker | Log out at the broker, sign in with the client code you added |
| Copy REJECTED `INSTRUMENT_NOT_FOUND` / `INSTRUMENT_MASTER_MISSING` | Cross-broker copy and the instrument isn't in the child broker's file, or the file couldn't be downloaded | Check the worker can reach the broker's public instrument URLs; check `INSTRUMENT_MASTERS_ENABLED=true` |
| Copy REJECTED `UNSUPPORTED_EXCHANGE` | MCX / currency copy across brokers | Not supported in this version |
| `TOTP_REQUIRED` on Connect | No TOTP secret stored (Angel One / Dhan) | Type the 6-digit code, or store the secret via **Settings → Replace … API credentials** |
| `BROKER_CONNECT_FAILED` "Invalid totp and client combination" | Wrong client code, MPIN or TOTP secret, or the server clock is off | Re-check the client code and secret, and sync the server clock (`timedatectl set-ntp true`) |
| Orders rejected for IP reasons | The order didn't come from the registered static IP | Run the worker on the server whose IP is registered in the SmartAPI app, and set `ANGEL_CLIENT_PUBLIC_IP` |
| Child shows **excluded** in the preview | It is disabled, disconnected, blocked, not opted in, or over a limit | The preview shows the reason; fix it in Accounts, Groups or Risk |
| `NO_ELIGIBLE_RECIPIENTS` on activate | Nobody would receive copies | Fix the exclusions shown in the preview |
| `RECIPIENTS_CHANGED` / `VERSION_CONFLICT` | Something changed since you loaded the page | Review the refreshed preview and confirm again |
| Copies **BLOCKED: STALE** | A copy couldn't be placed within `MAX_COPY_DELAY_SECONDS` (60 s) of the master order | Check that the worker is running and the broker is reachable. Late copies are never placed, by design |
| After a worker restart, LIVE configurations are paused | Safety rule: no automatic resume of live trading | Review the preview and re-activate |
| Broker credentials stopped working after a restore or new server | `CREDENTIALS_ENCRYPTION_KEY` differs | Restore the original key, or re-enter the credentials for each account |
| `readiness` says `"worker":{"healthy":false}` | Worker not running | Start `pnpm dev:worker`, or `systemctl start copy-desk-worker` |
| Market pages show *not configured* / *worker stopped* | Market data is optional and set up separately | See [Part 8B](#part-8b--market-data-optional) |

---

## Appendix A — Do everything through the API

### One command (paper)

[`scripts/api-quickstart.sh`](../scripts/api-quickstart.sh) does Parts 4–7 for you: it creates a paper master and two children, sets limits, builds a *My Family* group with a member override, creates a Manual configuration, previews the recipients, activates it in PAPER, and simulates a master order. It never places a live order.

```bash
REGISTER=1 EMAIL=you@example.com PASSWORD='YourPassword1' ./scripts/api-quickstart.sh   # first time (creates the login)
EMAIL=you@example.com PASSWORD='YourPassword1' ./scripts/api-quickstart.sh              # later runs
```

Output from a real run:

```
Recipients (server preview):
  Dad: WILL receive
  Wife: WILL receive
  enabled=true mode=PAPER
Copies:
  Wife: FILLED qty=2
  Dad: FILLED qty=10
```

### The individual calls

All under `/api/v1`. Responses are `{ "data": … }` or `{ "error": { "code", "message", "details" } }`.

```bash
API=http://127.0.0.1:4000/api/v1
TOKEN=$(curl -s -X POST $API/auth/login -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"YourPassword1"}' | jq -r .data.accessToken)
H=(-H "authorization: Bearer $TOKEN" -H 'content-type: application/json')

# Paper master / child
curl -s "${H[@]}" -X POST $API/accounts -d '{"broker":"PAPER","accountRole":"MASTER","clientCode":"PMASTER","displayName":"My master"}'
curl -s "${H[@]}" -X POST $API/accounts -d '{"broker":"PAPER","accountRole":"CHILD","clientCode":"PWIFE","displayName":"Wife","automationEligible":true}'

# Angel One child (credentials are encrypted at rest and never returned)
curl -s "${H[@]}" -X POST $API/accounts -d '{
  "broker":"ANGEL_ONE","accountRole":"CHILD","clientCode":"A1234567","displayName":"Brother",
  "automationEligible":true,
  "credentials":{"apiKey":"<smartapi-key>","pin":"<mpin>","totpSecret":"<base32-secret>"}}'
curl -s "${H[@]}" -X POST $API/accounts/<accountId>/verify -d '{}'                 # with a stored TOTP secret
curl -s "${H[@]}" -X POST $API/accounts/<accountId>/verify -d '{"totp":"123456"}'  # without one

# Dhan child, no display name → takes the holder's name from Dhan on connect
curl -s "${H[@]}" -X POST $API/accounts -d '{"broker":"DHAN","accountRole":"CHILD","clientCode":"1100001234",
  "credentials":{"pin":"<dhan-login-pin>","totpSecret":"<base32-secret>"}}'

# Zerodha child (Upstox/Fyers identical apart from the broker name)
curl -s "${H[@]}" -X POST $API/accounts -d '{"broker":"ZERODHA","accountRole":"CHILD","clientCode":"AB1234",
  "credentials":{"apiKey":"<kite-api-key>","apiSecret":"<kite-api-secret>"}}'
curl -s "${H[@]}" $API/accounts/broker-auth-info                     # redirect URLs to register
curl -s "${H[@]}" -X POST $API/accounts/<accountId>/oauth/start      # → {url}: open it in the browser and log in

# Names: pin your own / go back to the broker's
curl -s "${H[@]}" -X PATCH $API/accounts/<accountId> -d '{"displayName":"Dad"}'
curl -s "${H[@]}" -X PATCH $API/accounts/<accountId> -d '{"useBrokerName":true}'

# Child rules
curl -s "${H[@]}" -X PATCH $API/accounts/<childId> -d '{"maxOrderQuantity":50,"maxDailyLoss":5000,"copyEnabled":true}'

# Group + members + per-member override
curl -s "${H[@]}" -X POST $API/groups -d '{"name":"My Family","defaultQuantityMode":"MULTIPLIER","defaultMultiplier":1,"priority":10,"memberAccountIds":["<childId1>","<childId2>"]}'
curl -s "${H[@]}" -X POST  $API/groups/<groupId>/members -d '{"accountIds":["<childId3>"]}'
curl -s "${H[@]}" -X PATCH $API/groups/<groupId>/members/<memberId> -d '{"quantityModeOverride":"FIXED","fixedQuantityOverride":2}'

# Configuration → selection → preview → activate (PAPER)
curl -s "${H[@]}" -X POST $API/copy-configurations -d '{"name":"Family copy","masterAccountId":"<masterId>","tradingMode":"MANUAL"}'
curl -s "${H[@]}" -X PUT  $API/copy-configurations/<cfgId>/selected-groups   -d '{"scope":"MANUAL","groupIds":["<groupId>"],"expectedVersion":<v>}'
curl -s "${H[@]}" -X PUT  $API/copy-configurations/<cfgId>/selected-accounts -d '{"scope":"MANUAL","accountIds":["<childId>"],"expectedVersion":<v>}'
curl -s "${H[@]}" -X POST $API/copy-configurations/<cfgId>/preview-recipients -d '{}'     # → recipients + recipientHash
curl -s "${H[@]}" -X POST $API/copy-configurations/<cfgId>/activate \
  -d '{"expectedVersion":<v>,"recipientHash":"<hash>","confirm":true,"executionMode":"PAPER"}'
curl -s "${H[@]}" -X POST $API/copy-configurations/<cfgId>/pause -d '{}'

# Test order (paper masters only) and results
curl -s "${H[@]}" -X POST $API/simulator/master-orders -d '{"masterAccountId":"<masterId>","symbol":"SBIN-EQ","side":"BUY","orderType":"LIMIT","price":800,"quantity":10}'
curl -s "${H[@]}" "$API/copy-tasks?configurationId=<cfgId>"

# Kill switch (releasing it needs your password)
curl -s "${H[@]}" -X POST $API/trading/kill-switch -d '{"active":true,"reason":"manual stop"}'
curl -s "${H[@]}" -X POST $API/trading/kill-switch -d '{"active":false,"password":"YourPassword1"}'
```

`expectedVersion` is the configuration's current `version`, returned by every configuration response. It stops two browser tabs from overwriting each other's changes.

---

## Appendix B — What is stored in the database

| Area | Tables |
|---|---|
| Login | `users`, `refresh_tokens` (hashed, rotated) |
| Accounts | `broker_accounts` (encrypted credentials, limits, overrides, `display_name_source` USER/BROKER, `broker_profile_name`), `broker_sessions` (encrypted daily sessions), `broker_auth_states` (hashed single-use browser-login states, 10 min) |
| Groups | `copy_groups`, `copy_group_members` (per-member overrides) |
| Configurations | `copy_configurations`, `copy_configuration_groups`, `copy_configuration_accounts` |
| Copy pipeline | `master_order_updates` (raw observations), `copy_events` (one per master order event), `copy_tasks` (one per child per event, unique), `task_transitions` (every status change) |
| Orders | `orders`, `order_status_history`, `order_mappings` (child order ↔ master order) |
| Risk | `risk_settings`, `trading_controls` (kill switch), `daily_risk_snapshots` (P&L for daily-loss limits) |
| Operations | `audit_logs`, `alerts`, `worker_heartbeats`, `paper_broker_orders` (paper simulator's order book), `_prisma_migrations` |

Every table is created by `pnpm db:migrate`. Don't edit tables by hand. Use the app or the API, so that rules are enforced and changes are audited.
