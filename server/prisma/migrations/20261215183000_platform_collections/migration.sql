-- CreateTable
CREATE TABLE "subscription_requests" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "requested_by" TEXT NOT NULL,
    "plan" "BillingPlan" NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'NEW',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "handled_by" TEXT,
    "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscription_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_contracts" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "plan" "BillingPlan" NOT NULL,
    "plan_id" TEXT NOT NULL,
    "status" "SubscriptionStatus" NOT NULL,
    "paid_cycles" INTEGER NOT NULL DEFAULT 0,
    "next_charge" TIMESTAMP(3),
    "sync_at" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "synced_at" TIMESTAMP(3),
    "failures" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "billing_contracts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscription_payments" (
    "id" TEXT NOT NULL,
    "invoice_id" TEXT NOT NULL,
    "contract_id" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "refunded" INTEGER NOT NULL DEFAULT 0,
    "paid_at" TIMESTAMP(3) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscription_payments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "subscription_requests_organization_id_key" ON "subscription_requests"("organization_id");

-- CreateIndex
CREATE INDEX "subscription_requests_status_requested_at_idx" ON "subscription_requests"("status", "requested_at");

-- CreateIndex
CREATE INDEX "billing_contracts_organization_id_created_at_idx" ON "billing_contracts"("organization_id", "created_at");

-- CreateIndex
CREATE INDEX "billing_contracts_mode_sync_at_idx" ON "billing_contracts"("mode", "sync_at");

-- CreateIndex
CREATE UNIQUE INDEX "subscription_payments_invoice_id_key" ON "subscription_payments"("invoice_id");

-- CreateIndex
CREATE INDEX "subscription_payments_contract_id_paid_at_idx" ON "subscription_payments"("contract_id", "paid_at");

-- CreateIndex
CREATE INDEX "subscription_payments_paid_at_idx" ON "subscription_payments"("paid_at");

-- AddForeignKey
ALTER TABLE "subscription_requests" ADD CONSTRAINT "subscription_requests_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscription_payments" ADD CONSTRAINT "subscription_payments_contract_id_fkey" FOREIGN KEY ("contract_id") REFERENCES "billing_contracts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "subscription_payments" ADD CONSTRAINT "valid_inr_payment" CHECK ("amount" > 0 AND "refunded" BETWEEN 0 AND "amount");
ALTER TABLE "billing_contracts" ADD CONSTRAINT "contract_mode" CHECK ("mode" IN ('test','live'));
ALTER TABLE "subscription_requests" ADD CONSTRAINT "request_status" CHECK ("status" IN ('NEW','CONTACTED','CLOSED','CONVERTED'));
