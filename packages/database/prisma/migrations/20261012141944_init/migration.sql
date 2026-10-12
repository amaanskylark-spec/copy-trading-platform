-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('USER', 'ADMIN');

-- CreateEnum
CREATE TYPE "Broker" AS ENUM ('ANGEL_ONE', 'PAPER');

-- CreateEnum
CREATE TYPE "AccountRole" AS ENUM ('MASTER', 'CHILD');

-- CreateEnum
CREATE TYPE "ConnectionStatus" AS ENUM ('NOT_VERIFIED', 'CONNECTED', 'DISCONNECTED', 'EXPIRED', 'ERROR');

-- CreateEnum
CREATE TYPE "QuantityMode" AS ENUM ('FIXED', 'MULTIPLIER');

-- CreateEnum
CREATE TYPE "TradingMode" AS ENUM ('AUTOMATE', 'MANUAL');

-- CreateEnum
CREATE TYPE "RecipientScope" AS ENUM ('ALL_ENABLED', 'SELECTED');

-- CreateEnum
CREATE TYPE "SelectionScope" AS ENUM ('AUTOMATION', 'MANUAL');

-- CreateEnum
CREATE TYPE "ExecutionMode" AS ENUM ('PAPER', 'LIVE');

-- CreateEnum
CREATE TYPE "CopyTrigger" AS ENUM ('ON_MASTER_ACCEPTED', 'ON_MASTER_FILLED');

-- CreateEnum
CREATE TYPE "MarketOrderPolicy" AS ENUM ('BLOCK', 'CONVERT_TO_LIMIT');

-- CreateEnum
CREATE TYPE "CopyEventType" AS ENUM ('NEW', 'MODIFY', 'CANCEL');

-- CreateEnum
CREATE TYPE "CopyEventStatus" AS ENUM ('RECEIVED', 'PROCESSING', 'PROCESSED', 'IGNORED', 'FAILED');

-- CreateEnum
CREATE TYPE "TaskAction" AS ENUM ('PLACE', 'MODIFY', 'CANCEL');

-- CreateEnum
CREATE TYPE "TaskStatus" AS ENUM ('RECEIVED', 'VALIDATED', 'QUEUED', 'SUBMITTING', 'ACKNOWLEDGED', 'PARTIALLY_FILLED', 'FILLED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'FAILED', 'UNKNOWN', 'BLOCKED');

-- CreateEnum
CREATE TYPE "OrderSide" AS ENUM ('BUY', 'SELL');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('PENDING', 'OPEN', 'TRIGGER_PENDING', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED', 'REJECTED', 'EXPIRED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "AlertSeverity" AS ENUM ('INFO', 'WARNING', 'CRITICAL');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "display_name" TEXT,
    "role" "UserRole" NOT NULL DEFAULT 'USER',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refresh_tokens" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "family_id" UUID NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "replaced_by" UUID,
    "user_agent" TEXT,
    "ip" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "refresh_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "broker_accounts" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "broker" "Broker" NOT NULL,
    "account_role" "AccountRole" NOT NULL,
    "client_code" TEXT NOT NULL,
    "display_name" TEXT NOT NULL,
    "encrypted_credentials" TEXT,
    "connection_status" "ConnectionStatus" NOT NULL DEFAULT 'NOT_VERIFIED',
    "connection_message" TEXT,
    "copy_enabled" BOOLEAN NOT NULL DEFAULT true,
    "automation_eligible" BOOLEAN NOT NULL DEFAULT false,
    "blocked" BOOLEAN NOT NULL DEFAULT false,
    "blocked_reason" TEXT,
    "quantity_mode_override" "QuantityMode",
    "multiplier_override" DECIMAL(10,4),
    "fixed_quantity_override" INTEGER,
    "max_order_quantity" INTEGER,
    "max_open_exposure" DECIMAL(18,2),
    "max_daily_loss" DECIMAL(18,2),
    "last_successful_sync_at" TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "broker_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "broker_sessions" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "encrypted_tokens" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "broker_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "copy_groups" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "master_account_id" UUID,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "default_quantity_mode" "QuantityMode" NOT NULL DEFAULT 'MULTIPLIER',
    "default_multiplier" DECIMAL(10,4) NOT NULL DEFAULT 1,
    "default_fixed_quantity" INTEGER,
    "max_order_quantity" INTEGER,
    "max_open_exposure" DECIMAL(18,2),
    "allowed_exchanges" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "allowed_product_types" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "priority" INTEGER NOT NULL DEFAULT 100,
    "deleted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "copy_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "copy_group_members" (
    "id" UUID NOT NULL,
    "group_id" UUID NOT NULL,
    "child_account_id" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "quantity_mode_override" "QuantityMode",
    "multiplier_override" DECIMAL(10,4),
    "fixed_quantity_override" INTEGER,
    "max_quantity_override" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "copy_group_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "copy_configurations" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "trading_mode" "TradingMode" NOT NULL DEFAULT 'MANUAL',
    "master_account_id" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "recipient_scope" "RecipientScope" NOT NULL DEFAULT 'SELECTED',
    "execution_mode" "ExecutionMode" NOT NULL DEFAULT 'PAPER',
    "copy_trigger" "CopyTrigger" NOT NULL DEFAULT 'ON_MASTER_ACCEPTED',
    "market_order_policy" "MarketOrderPolicy" NOT NULL DEFAULT 'CONVERT_TO_LIMIT',
    "limit_price_buffer_pct" DECIMAL(6,3) NOT NULL DEFAULT 0.5,
    "copy_modifications" BOOLEAN NOT NULL DEFAULT true,
    "copy_cancellations" BOOLEAN NOT NULL DEFAULT true,
    "auto_resume_on_restart" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 1,
    "activated_at" TIMESTAMP(3),
    "activated_by" UUID,
    "paused_at" TIMESTAMP(3),
    "paused_reason" TEXT,
    "deleted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "copy_configurations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "copy_configuration_groups" (
    "id" UUID NOT NULL,
    "configuration_id" UUID NOT NULL,
    "group_id" UUID NOT NULL,
    "scope" "SelectionScope" NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "copy_configuration_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "copy_configuration_accounts" (
    "id" UUID NOT NULL,
    "configuration_id" UUID NOT NULL,
    "child_account_id" UUID NOT NULL,
    "scope" "SelectionScope" NOT NULL,
    "selected" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "copy_configuration_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "master_order_updates" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "broker_order_id" TEXT NOT NULL,
    "state_hash" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "normalized" JSONB NOT NULL,
    "raw_payload" JSONB,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMP(3),

    CONSTRAINT "master_order_updates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "copy_events" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "configuration_id" UUID NOT NULL,
    "master_account_id" UUID NOT NULL,
    "source_order_key" TEXT NOT NULL,
    "source_event_key" TEXT NOT NULL,
    "event_type" "CopyEventType" NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "CopyEventStatus" NOT NULL DEFAULT 'RECEIVED',
    "decision" TEXT,
    "config_version" INTEGER,
    "trading_mode_at_accept" "TradingMode",
    "execution_mode_at_accept" "ExecutionMode",
    "recipient_snapshot" JSONB,
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "lease_owner" TEXT,
    "lease_until" TIMESTAMP(3),
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMP(3),

    CONSTRAINT "copy_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "copy_tasks" (
    "id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "child_account_id" UUID NOT NULL,
    "action" "TaskAction" NOT NULL,
    "status" "TaskStatus" NOT NULL DEFAULT 'RECEIVED',
    "order_tag" TEXT NOT NULL,
    "target_order_id" UUID,
    "requested_quantity" INTEGER NOT NULL,
    "acknowledged_quantity" INTEGER NOT NULL DEFAULT 0,
    "filled_quantity" INTEGER NOT NULL DEFAULT 0,
    "rejected_quantity" INTEGER NOT NULL DEFAULT 0,
    "resolution" JSONB NOT NULL,
    "request" JSONB NOT NULL,
    "broker_order_id" TEXT,
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "lease_owner" TEXT,
    "lease_until" TIMESTAMP(3),
    "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "submitted_at" TIMESTAMP(3),
    "acknowledged_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "latency_ms" INTEGER,
    "last_error_code" TEXT,
    "last_error_message" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "copy_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "task_transitions" (
    "id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "from_status" "TaskStatus",
    "to_status" "TaskStatus" NOT NULL,
    "reason" TEXT,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "task_transitions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "orders" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "broker_order_id" TEXT NOT NULL,
    "is_master" BOOLEAN NOT NULL DEFAULT false,
    "is_paper" BOOLEAN NOT NULL DEFAULT false,
    "symbol" TEXT NOT NULL,
    "symbol_token" TEXT,
    "exchange" TEXT NOT NULL,
    "side" "OrderSide" NOT NULL,
    "order_type" TEXT NOT NULL,
    "product_type" TEXT,
    "variety" TEXT,
    "price" DECIMAL(18,4),
    "trigger_price" DECIMAL(18,4),
    "requested_quantity" INTEGER NOT NULL,
    "filled_quantity" INTEGER NOT NULL DEFAULT 0,
    "average_fill_price" DECIMAL(18,4),
    "status" "OrderStatus" NOT NULL,
    "order_tag" TEXT,
    "rejection_reason" TEXT,
    "broker_updated_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_status_history" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "status" "OrderStatus" NOT NULL,
    "filled_quantity" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_status_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_mappings" (
    "id" UUID NOT NULL,
    "configuration_id" UUID NOT NULL,
    "master_account_id" UUID NOT NULL,
    "master_order_reference" TEXT NOT NULL,
    "child_order_id" UUID NOT NULL,
    "copy_task_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_mappings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "risk_settings" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "configuration_id" UUID,
    "group_id" UUID,
    "max_order_quantity" INTEGER,
    "max_daily_loss" DECIMAL(18,2),
    "max_open_exposure" DECIMAL(18,2),
    "max_order_value" DECIMAL(18,2),
    "allowed_exchanges" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "risk_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trading_controls" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "kill_switch_active" BOOLEAN NOT NULL DEFAULT false,
    "kill_switch_reason" TEXT,
    "kill_switch_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "trading_controls_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "daily_risk_snapshots" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "trading_date" DATE NOT NULL,
    "realized_pnl" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "unrealized_pnl" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "exposure" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "pnl_reliable" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "daily_risk_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL,
    "user_id" UUID,
    "actor" TEXT NOT NULL DEFAULT 'user',
    "action" TEXT NOT NULL,
    "entity_type" TEXT NOT NULL,
    "entity_id" TEXT,
    "sanitized_metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alerts" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "severity" "AlertSeverity" NOT NULL,
    "code" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "entity_type" TEXT,
    "entity_id" TEXT,
    "acknowledged_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "alerts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "worker_heartbeats" (
    "worker_id" TEXT NOT NULL,
    "hostname" TEXT NOT NULL,
    "pid" INTEGER NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL,
    "last_seen" TIMESTAMP(3) NOT NULL,
    "info" JSONB,

    CONSTRAINT "worker_heartbeats_pkey" PRIMARY KEY ("worker_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "refresh_tokens_token_hash_key" ON "refresh_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "refresh_tokens_user_id_idx" ON "refresh_tokens"("user_id");

-- CreateIndex
CREATE INDEX "refresh_tokens_family_id_idx" ON "refresh_tokens"("family_id");

-- CreateIndex
CREATE INDEX "broker_accounts_user_id_account_role_idx" ON "broker_accounts"("user_id", "account_role");

-- CreateIndex
CREATE UNIQUE INDEX "broker_accounts_user_id_broker_client_code_key" ON "broker_accounts"("user_id", "broker", "client_code");

-- CreateIndex
CREATE UNIQUE INDEX "broker_sessions_account_id_key" ON "broker_sessions"("account_id");

-- CreateIndex
CREATE INDEX "copy_groups_user_id_idx" ON "copy_groups"("user_id");

-- CreateIndex
CREATE INDEX "copy_group_members_child_account_id_idx" ON "copy_group_members"("child_account_id");

-- CreateIndex
CREATE UNIQUE INDEX "copy_group_members_group_id_child_account_id_key" ON "copy_group_members"("group_id", "child_account_id");

-- CreateIndex
CREATE INDEX "copy_configurations_user_id_idx" ON "copy_configurations"("user_id");

-- CreateIndex
CREATE INDEX "copy_configurations_master_account_id_idx" ON "copy_configurations"("master_account_id");

-- CreateIndex
CREATE UNIQUE INDEX "copy_configuration_groups_configuration_id_group_id_scope_key" ON "copy_configuration_groups"("configuration_id", "group_id", "scope");

-- CreateIndex
CREATE UNIQUE INDEX "copy_configuration_accounts_configuration_id_child_account__key" ON "copy_configuration_accounts"("configuration_id", "child_account_id", "scope");

-- CreateIndex
CREATE INDEX "master_order_updates_processed_at_idx" ON "master_order_updates"("processed_at");

-- CreateIndex
CREATE UNIQUE INDEX "master_order_updates_account_id_broker_order_id_state_hash_key" ON "master_order_updates"("account_id", "broker_order_id", "state_hash");

-- CreateIndex
CREATE INDEX "copy_events_status_received_at_idx" ON "copy_events"("status", "received_at");

-- CreateIndex
CREATE INDEX "copy_events_user_id_received_at_idx" ON "copy_events"("user_id", "received_at");

-- CreateIndex
CREATE INDEX "copy_events_source_order_key_idx" ON "copy_events"("source_order_key");

-- CreateIndex
CREATE UNIQUE INDEX "copy_events_configuration_id_source_event_key_key" ON "copy_events"("configuration_id", "source_event_key");

-- CreateIndex
CREATE UNIQUE INDEX "copy_tasks_order_tag_key" ON "copy_tasks"("order_tag");

-- CreateIndex
CREATE INDEX "copy_tasks_status_next_attempt_at_idx" ON "copy_tasks"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "copy_tasks_child_account_id_created_at_idx" ON "copy_tasks"("child_account_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "copy_tasks_event_id_child_account_id_key" ON "copy_tasks"("event_id", "child_account_id");

-- CreateIndex
CREATE INDEX "task_transitions_task_id_created_at_idx" ON "task_transitions"("task_id", "created_at");

-- CreateIndex
CREATE INDEX "orders_account_id_created_at_idx" ON "orders"("account_id", "created_at");

-- CreateIndex
CREATE INDEX "orders_order_tag_idx" ON "orders"("order_tag");

-- CreateIndex
CREATE UNIQUE INDEX "orders_account_id_broker_order_id_key" ON "orders"("account_id", "broker_order_id");

-- CreateIndex
CREATE INDEX "order_status_history_order_id_created_at_idx" ON "order_status_history"("order_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "order_mappings_copy_task_id_key" ON "order_mappings"("copy_task_id");

-- CreateIndex
CREATE INDEX "order_mappings_master_order_reference_idx" ON "order_mappings"("master_order_reference");

-- CreateIndex
CREATE INDEX "order_mappings_child_order_id_idx" ON "order_mappings"("child_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "risk_settings_configuration_id_key" ON "risk_settings"("configuration_id");

-- CreateIndex
CREATE UNIQUE INDEX "risk_settings_group_id_key" ON "risk_settings"("group_id");

-- CreateIndex
CREATE INDEX "risk_settings_user_id_idx" ON "risk_settings"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "trading_controls_user_id_key" ON "trading_controls"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "daily_risk_snapshots_account_id_trading_date_key" ON "daily_risk_snapshots"("account_id", "trading_date");

-- CreateIndex
CREATE INDEX "audit_logs_user_id_created_at_idx" ON "audit_logs"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "audit_logs_entity_type_entity_id_idx" ON "audit_logs"("entity_type", "entity_id");

-- CreateIndex
CREATE INDEX "alerts_user_id_acknowledged_at_created_at_idx" ON "alerts"("user_id", "acknowledged_at", "created_at");

-- AddForeignKey
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "broker_accounts" ADD CONSTRAINT "broker_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "broker_sessions" ADD CONSTRAINT "broker_sessions_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "broker_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_groups" ADD CONSTRAINT "copy_groups_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_groups" ADD CONSTRAINT "copy_groups_master_account_id_fkey" FOREIGN KEY ("master_account_id") REFERENCES "broker_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_group_members" ADD CONSTRAINT "copy_group_members_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "copy_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_group_members" ADD CONSTRAINT "copy_group_members_child_account_id_fkey" FOREIGN KEY ("child_account_id") REFERENCES "broker_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_configurations" ADD CONSTRAINT "copy_configurations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_configurations" ADD CONSTRAINT "copy_configurations_master_account_id_fkey" FOREIGN KEY ("master_account_id") REFERENCES "broker_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_configuration_groups" ADD CONSTRAINT "copy_configuration_groups_configuration_id_fkey" FOREIGN KEY ("configuration_id") REFERENCES "copy_configurations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_configuration_groups" ADD CONSTRAINT "copy_configuration_groups_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "copy_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_configuration_accounts" ADD CONSTRAINT "copy_configuration_accounts_configuration_id_fkey" FOREIGN KEY ("configuration_id") REFERENCES "copy_configurations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_configuration_accounts" ADD CONSTRAINT "copy_configuration_accounts_child_account_id_fkey" FOREIGN KEY ("child_account_id") REFERENCES "broker_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "master_order_updates" ADD CONSTRAINT "master_order_updates_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "broker_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_events" ADD CONSTRAINT "copy_events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_events" ADD CONSTRAINT "copy_events_configuration_id_fkey" FOREIGN KEY ("configuration_id") REFERENCES "copy_configurations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_tasks" ADD CONSTRAINT "copy_tasks_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "copy_events"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "copy_tasks" ADD CONSTRAINT "copy_tasks_child_account_id_fkey" FOREIGN KEY ("child_account_id") REFERENCES "broker_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_transitions" ADD CONSTRAINT "task_transitions_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "copy_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "broker_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_status_history" ADD CONSTRAINT "order_status_history_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_mappings" ADD CONSTRAINT "order_mappings_child_order_id_fkey" FOREIGN KEY ("child_order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_mappings" ADD CONSTRAINT "order_mappings_copy_task_id_fkey" FOREIGN KEY ("copy_task_id") REFERENCES "copy_tasks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "risk_settings" ADD CONSTRAINT "risk_settings_configuration_id_fkey" FOREIGN KEY ("configuration_id") REFERENCES "copy_configurations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "risk_settings" ADD CONSTRAINT "risk_settings_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "copy_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trading_controls" ADD CONSTRAINT "trading_controls_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "daily_risk_snapshots" ADD CONSTRAINT "daily_risk_snapshots_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "broker_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─────────────────────────────────────────────────────────────────────────────
-- Hand-written integrity rules (defence in depth; the API validates these too)
-- ─────────────────────────────────────────────────────────────────────────────

-- Positive numeric settings
ALTER TABLE "copy_groups" ADD CONSTRAINT "copy_groups_multiplier_positive" CHECK ("default_multiplier" > 0);
ALTER TABLE "copy_groups" ADD CONSTRAINT "copy_groups_fixed_qty_positive" CHECK ("default_fixed_quantity" IS NULL OR "default_fixed_quantity" > 0);
ALTER TABLE "copy_groups" ADD CONSTRAINT "copy_groups_max_qty_positive" CHECK ("max_order_quantity" IS NULL OR "max_order_quantity" > 0);
ALTER TABLE "copy_group_members" ADD CONSTRAINT "members_multiplier_positive" CHECK ("multiplier_override" IS NULL OR "multiplier_override" > 0);
ALTER TABLE "copy_group_members" ADD CONSTRAINT "members_fixed_qty_positive" CHECK ("fixed_quantity_override" IS NULL OR "fixed_quantity_override" > 0);
ALTER TABLE "copy_group_members" ADD CONSTRAINT "members_max_qty_positive" CHECK ("max_quantity_override" IS NULL OR "max_quantity_override" > 0);
ALTER TABLE "broker_accounts" ADD CONSTRAINT "accounts_multiplier_positive" CHECK ("multiplier_override" IS NULL OR "multiplier_override" > 0);
ALTER TABLE "copy_tasks" ADD CONSTRAINT "tasks_qty_non_negative" CHECK ("requested_quantity" >= 0 AND "filled_quantity" >= 0);
ALTER TABLE "risk_settings" ADD CONSTRAINT "risk_settings_single_owner" CHECK (("configuration_id" IS NULL) <> ("group_id" IS NULL));

-- Names are unique per user among non-deleted rows
CREATE UNIQUE INDEX "copy_groups_user_name_active_key" ON "copy_groups" ("user_id", lower("name")) WHERE "deleted_at" IS NULL;
CREATE UNIQUE INDEX "copy_configurations_user_name_active_key" ON "copy_configurations" ("user_id", lower("name")) WHERE "deleted_at" IS NULL;

-- A group's master account can never be a child member of the same group,
-- and members must belong to the same user as the group.
CREATE OR REPLACE FUNCTION ct_check_group_member() RETURNS trigger AS $$
DECLARE
  g_master uuid;
  g_user uuid;
  a_user uuid;
  a_role "AccountRole";
BEGIN
  SELECT master_account_id, user_id INTO g_master, g_user FROM copy_groups WHERE id = NEW.group_id;
  SELECT user_id, account_role INTO a_user, a_role FROM broker_accounts WHERE id = NEW.child_account_id;
  IF g_master IS NOT NULL AND g_master = NEW.child_account_id THEN
    RAISE EXCEPTION 'MASTER_AS_CHILD: master account cannot be a child of its own group' USING ERRCODE = '23514';
  END IF;
  IF a_user IS DISTINCT FROM g_user THEN
    RAISE EXCEPTION 'CROSS_USER_MEMBER: account belongs to a different user' USING ERRCODE = '23514';
  END IF;
  IF a_role <> 'CHILD' THEN
    RAISE EXCEPTION 'NOT_A_CHILD_ACCOUNT: only CHILD accounts can be group members' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ct_group_member_check
BEFORE INSERT OR UPDATE OF group_id, child_account_id ON copy_group_members
FOR EACH ROW EXECUTE FUNCTION ct_check_group_member();

CREATE OR REPLACE FUNCTION ct_check_group_master() RETURNS trigger AS $$
BEGIN
  IF NEW.master_account_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM copy_group_members WHERE group_id = NEW.id AND child_account_id = NEW.master_account_id
  ) THEN
    RAISE EXCEPTION 'MASTER_AS_CHILD: account is already a child member of this group' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ct_group_master_check
BEFORE UPDATE OF master_account_id ON copy_groups
FOR EACH ROW EXECUTE FUNCTION ct_check_group_master();
