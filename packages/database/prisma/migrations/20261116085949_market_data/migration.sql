-- CreateEnum
CREATE TYPE "MarketInstrumentKind" AS ENUM ('STOCK', 'INDEX');

-- CreateEnum
CREATE TYPE "MarketDataSource" AS ENUM ('STREAM', 'REST');

-- CreateEnum
CREATE TYPE "MarketAlertType" AS ENUM ('PRICE_ABOVE', 'PRICE_BELOW', 'PERCENT_CHANGE', 'DAY_HIGH_BREAKOUT', 'DAY_LOW_BREAKDOWN', 'INDEX_LEVEL_CROSS', 'VOLUME_ABOVE');

-- CreateEnum
CREATE TYPE "MarketAlertDirection" AS ENUM ('UP', 'DOWN', 'EITHER');

-- CreateEnum
CREATE TYPE "MarketAlertRepeat" AS ENUM ('ONCE', 'DAILY');

-- CreateEnum
CREATE TYPE "MarketAlertStatus" AS ENUM ('ACTIVE', 'TRIGGERED', 'EXPIRED');

-- CreateTable
CREATE TABLE "market_instruments" (
    "exchange" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "trading_symbol" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "MarketInstrumentKind" NOT NULL,
    "isin" TEXT,
    "sector" TEXT,
    "indices" TEXT[],
    "index_key" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "market_instruments_pkey" PRIMARY KEY ("exchange","token")
);

-- CreateTable
CREATE TABLE "market_data_snapshots" (
    "exchange" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "kind" "MarketInstrumentKind" NOT NULL,
    "ltp" DOUBLE PRECISION NOT NULL,
    "open" DOUBLE PRECISION,
    "high" DOUBLE PRECISION,
    "low" DOUBLE PRECISION,
    "prev_close" DOUBLE PRECISION,
    "change" DOUBLE PRECISION,
    "change_pct" DOUBLE PRECISION,
    "volume" BIGINT,
    "avg_price" DOUBLE PRECISION,
    "traded_value" DOUBLE PRECISION,
    "week52_high" DOUBLE PRECISION,
    "week52_low" DOUBLE PRECISION,
    "upper_circuit" DOUBLE PRECISION,
    "lower_circuit" DOUBLE PRECISION,
    "total_buy_qty" DOUBLE PRECISION,
    "total_sell_qty" DOUBLE PRECISION,
    "depth" JSONB,
    "exchange_time" TIMESTAMP(3),
    "received_at" TIMESTAMP(3) NOT NULL,
    "source" "MarketDataSource" NOT NULL,
    "session_date" TEXT NOT NULL,

    CONSTRAINT "market_data_snapshots_pkey" PRIMARY KEY ("exchange","token")
);

-- CreateTable
CREATE TABLE "watchlists" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "watchlists_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "watchlist_stocks" (
    "id" UUID NOT NULL,
    "watchlist_id" UUID NOT NULL,
    "exchange" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "added_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "watchlist_stocks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "market_alerts" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "exchange" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "kind" "MarketInstrumentKind" NOT NULL,
    "type" "MarketAlertType" NOT NULL,
    "threshold" DOUBLE PRECISION NOT NULL,
    "direction" "MarketAlertDirection" NOT NULL DEFAULT 'EITHER',
    "repeat" "MarketAlertRepeat" NOT NULL DEFAULT 'ONCE',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "status" "MarketAlertStatus" NOT NULL DEFAULT 'ACTIVE',
    "note" TEXT,
    "expires_at" TIMESTAMP(3),
    "reference_level" DOUBLE PRECISION,
    "reference_session" TEXT,
    "last_triggered_at" TIMESTAMP(3),
    "arm_count" INTEGER NOT NULL DEFAULT 0,
    "dedupe_key" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "market_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "market_alert_history" (
    "id" UUID NOT NULL,
    "alert_id" UUID,
    "user_id" UUID NOT NULL,
    "session_date" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "type" "MarketAlertType" NOT NULL,
    "threshold" DOUBLE PRECISION NOT NULL,
    "arm_count" INTEGER NOT NULL DEFAULT 0,
    "observed_value" DOUBLE PRECISION NOT NULL,
    "message" TEXT NOT NULL,
    "triggered_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "read_at" TIMESTAMP(3),

    CONSTRAINT "market_alert_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "market_news" (
    "id" UUID NOT NULL,
    "hash" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "feed_key" TEXT NOT NULL,
    "summary" TEXT,
    "published_at" TIMESTAMP(3) NOT NULL,
    "fetched_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "categories" TEXT[],
    "symbols" TEXT[],

    CONSTRAINT "market_news_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "market_subscriptions" (
    "id" UUID NOT NULL,
    "owner_key" TEXT NOT NULL,
    "exchange" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "market_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "market_data_config" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "source_account_id" UUID,
    "updated_by_user_id" UUID,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "market_data_config_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "market_feed_status" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "worker_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "message" TEXT,
    "subscribed_count" INTEGER NOT NULL DEFAULT 0,
    "last_tick_at" TIMESTAMP(3),
    "last_rest_at" TIMESTAMP(3),
    "last_news_at" TIMESTAMP(3),
    "started_at" TIMESTAMP(3) NOT NULL,
    "heartbeat_at" TIMESTAMP(3) NOT NULL,
    "info" JSONB,

    CONSTRAINT "market_feed_status_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "market_instruments_symbol_idx" ON "market_instruments"("symbol");

-- CreateIndex
CREATE INDEX "market_instruments_kind_idx" ON "market_instruments"("kind");

-- CreateIndex
CREATE INDEX "market_instruments_index_key_idx" ON "market_instruments"("index_key");

-- CreateIndex
CREATE INDEX "market_data_snapshots_received_at_idx" ON "market_data_snapshots"("received_at");

-- CreateIndex
CREATE INDEX "watchlists_user_id_idx" ON "watchlists"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "watchlists_user_id_name_key" ON "watchlists"("user_id", "name");

-- CreateIndex
CREATE INDEX "watchlist_stocks_exchange_token_idx" ON "watchlist_stocks"("exchange", "token");

-- CreateIndex
CREATE UNIQUE INDEX "watchlist_stocks_watchlist_id_exchange_token_key" ON "watchlist_stocks"("watchlist_id", "exchange", "token");

-- CreateIndex
CREATE UNIQUE INDEX "market_alerts_dedupe_key_key" ON "market_alerts"("dedupe_key");

-- CreateIndex
CREATE INDEX "market_alerts_user_id_idx" ON "market_alerts"("user_id");

-- CreateIndex
CREATE INDEX "market_alerts_enabled_status_idx" ON "market_alerts"("enabled", "status");

-- CreateIndex
CREATE INDEX "market_alerts_exchange_token_idx" ON "market_alerts"("exchange", "token");

-- CreateIndex
CREATE INDEX "market_alert_history_user_id_triggered_at_idx" ON "market_alert_history"("user_id", "triggered_at");

-- CreateIndex
CREATE UNIQUE INDEX "market_alert_history_alert_id_session_date_arm_count_key" ON "market_alert_history"("alert_id", "session_date", "arm_count");

-- CreateIndex
CREATE UNIQUE INDEX "market_news_hash_key" ON "market_news"("hash");

-- CreateIndex
CREATE INDEX "market_news_published_at_idx" ON "market_news"("published_at");

-- CreateIndex
CREATE INDEX "market_subscriptions_expires_at_idx" ON "market_subscriptions"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "market_subscriptions_owner_key_exchange_token_mode_key" ON "market_subscriptions"("owner_key", "exchange", "token", "mode");

-- AddForeignKey
ALTER TABLE "watchlists" ADD CONSTRAINT "watchlists_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "watchlist_stocks" ADD CONSTRAINT "watchlist_stocks_watchlist_id_fkey" FOREIGN KEY ("watchlist_id") REFERENCES "watchlists"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "market_alerts" ADD CONSTRAINT "market_alerts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "market_alert_history" ADD CONSTRAINT "market_alert_history_alert_id_fkey" FOREIGN KEY ("alert_id") REFERENCES "market_alerts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "market_alert_history" ADD CONSTRAINT "market_alert_history_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "market_data_config" ADD CONSTRAINT "market_data_config_source_account_id_fkey" FOREIGN KEY ("source_account_id") REFERENCES "broker_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
