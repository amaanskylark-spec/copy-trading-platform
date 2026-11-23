-- Trigram search for instruments (pg_trgm is a trusted extension on PostgreSQL 13+ and available on Supabase).
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- CreateTable
CREATE TABLE "paper_pnl_snapshots" (
    "account_id" UUID NOT NULL,
    "trading_date" VARCHAR(10) NOT NULL,
    "user_id" UUID NOT NULL,
    "realized_pnl" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "charges" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "unrealized_pnl" DECIMAL(18,4),
    "realized_total" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "open_positions" INTEGER NOT NULL DEFAULT 0,
    "stale_quotes" INTEGER NOT NULL DEFAULT 0,
    "unpriced" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'FLAT',
    "positions" JSONB,
    "quote_as_of" TIMESTAMP(3),
    "computed_at" TIMESTAMP(3) NOT NULL,
    "seq" BIGINT NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "paper_pnl_snapshots_pkey" PRIMARY KEY ("account_id","trading_date")
);

-- CreateIndex
CREATE INDEX "paper_pnl_snapshots_user_id_trading_date_idx" ON "paper_pnl_snapshots"("user_id", "trading_date");

-- CreateIndex
CREATE INDEX "market_instruments_symbol_trgm_idx" ON "market_instruments" USING GIN ("symbol" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "market_instruments_name_trgm_idx" ON "market_instruments" USING GIN ("name" gin_trgm_ops);

-- AddForeignKey
ALTER TABLE "paper_pnl_snapshots" ADD CONSTRAINT "paper_pnl_snapshots_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "broker_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
