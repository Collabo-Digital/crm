ALTER TYPE "SubscriptionStatus" ADD VALUE IF NOT EXISTS 'PENDING';
ALTER TABLE "organizations" ADD COLUMN "subscription_paid_at" TIMESTAMP(3), ADD COLUMN "subscription_check_at" TIMESTAMP(3);
CREATE INDEX "organizations_subscription_check_at_idx" ON "organizations"("subscription_check_at");
