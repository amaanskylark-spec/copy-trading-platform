-- CreateTable
CREATE TABLE "paper_broker_orders" (
    "broker_order_id" TEXT NOT NULL,
    "client_code" TEXT NOT NULL,
    "order_tag" TEXT,
    "record" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "paper_broker_orders_pkey" PRIMARY KEY ("broker_order_id")
);

-- CreateIndex
CREATE INDEX "paper_broker_orders_client_code_idx" ON "paper_broker_orders"("client_code");
