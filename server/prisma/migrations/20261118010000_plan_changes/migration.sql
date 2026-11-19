-- Upgrades and downgrades. Razorpay cannot change the plan of a running
-- subscription for Indian cards, UPI or e-mandate, so a change is a replacement
-- subscription that starts when the paid month ends. One row is the record of
-- a change from the moment its checkout is created to the day it takes over.

-- CreateEnum
CREATE TYPE "PlanChangeKind" AS ENUM ('UPGRADE', 'DOWNGRADE', 'KEEP');
CREATE TYPE "PlanChangeStatus" AS ENUM ('PENDING', 'SCHEDULED', 'APPLIED', 'CANCELLED');

-- CreateTable
CREATE TABLE "plan_changes" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "kind" "PlanChangeKind" NOT NULL,
    "status" "PlanChangeStatus" NOT NULL DEFAULT 'PENDING',
    "from_plan" "BillingPlan" NOT NULL,
    "to_plan" "BillingPlan" NOT NULL,
    "subscription_id" TEXT NOT NULL,
    "previous_subscription_id" TEXT NOT NULL,
    "effective_at" TIMESTAMP(3) NOT NULL,
    "amount_charged" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "plan_changes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "plan_changes_subscription_id_key" ON "plan_changes"("subscription_id");
CREATE INDEX "plan_changes_organization_id_status_idx" ON "plan_changes"("organization_id", "status");

-- One checkout in progress and one waiting change per workspace. Partial, so
-- applied and cancelled rows stay as history.
CREATE UNIQUE INDEX "plan_changes_one_pending_per_org" ON "plan_changes"("organization_id") WHERE "status" = 'PENDING';
CREATE UNIQUE INDEX "plan_changes_one_scheduled_per_org" ON "plan_changes"("organization_id") WHERE "status" = 'SCHEDULED';

-- AddForeignKey
ALTER TABLE "plan_changes" ADD CONSTRAINT "plan_changes_organization_id_fkey"
    FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
