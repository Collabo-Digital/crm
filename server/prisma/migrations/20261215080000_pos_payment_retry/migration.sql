ALTER TABLE "order_payments" ADD COLUMN "client_payment_id" TEXT;
CREATE UNIQUE INDEX "order_payments_order_id_client_payment_id_key"
ON "order_payments" ("order_id", "client_payment_id");
CREATE INDEX "orders_pending_pos_stock_idx" ON "orders" ("created_at")
WHERE "pos_sale" AND "cancelled_at" IS NULL AND "deleted_at" IS NULL
AND jsonb_typeof("metadata"->'posStockPending') = 'object';
ALTER TABLE "orders" ADD COLUMN "pos_client_sale_id" TEXT;
CREATE UNIQUE INDEX "orders_organization_id_pos_client_sale_id_key"
ON "orders" ("organization_id", "pos_client_sale_id");
