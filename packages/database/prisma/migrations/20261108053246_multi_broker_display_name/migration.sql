-- CreateEnum
CREATE TYPE "DisplayNameSource" AS ENUM ('USER', 'BROKER');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "Broker" ADD VALUE 'ZERODHA';
ALTER TYPE "Broker" ADD VALUE 'UPSTOX';
ALTER TYPE "Broker" ADD VALUE 'FYERS';
ALTER TYPE "Broker" ADD VALUE 'DHAN';

-- AlterTable
ALTER TABLE "broker_accounts" ADD COLUMN     "broker_profile_name" TEXT,
ADD COLUMN     "display_name_source" "DisplayNameSource" NOT NULL DEFAULT 'USER';

-- CreateTable
CREATE TABLE "broker_auth_states" (
    "id" UUID NOT NULL,
    "state_hash" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "broker" "Broker" NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "broker_auth_states_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "broker_auth_states_state_hash_key" ON "broker_auth_states"("state_hash");

-- CreateIndex
CREATE INDEX "broker_auth_states_account_id_idx" ON "broker_auth_states"("account_id");

-- AddForeignKey
ALTER TABLE "broker_auth_states" ADD CONSTRAINT "broker_auth_states_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "broker_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
