-- Free months for specific customers. A grant is matched to a sign-up by email.
-- The customer still subscribes, but Razorpay's first charge waits until the
-- free period ends; that date is kept on the grant during checkout and on the
-- workspace afterwards.

-- CreateEnum
CREATE TYPE "FreePlanGrantStatus" AS ENUM ('PENDING', 'USED', 'REVOKED');

-- AlterTable
ALTER TABLE "organizations" ADD COLUMN "trial_ends_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "free_plan_grants" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "plan" "BillingPlan" NOT NULL,
    "free_months" INTEGER NOT NULL,
    "note" TEXT,
    "status" "FreePlanGrantStatus" NOT NULL DEFAULT 'PENDING',
    "trial_ends_at" TIMESTAMP(3),
    "created_by_id" TEXT NOT NULL,
    "used_by_org_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "free_plan_grants_pkey" PRIMARY KEY ("id")
);

-- One open grant per email. Partial, so used and revoked grants stay as history.
CREATE UNIQUE INDEX "free_plan_grants_one_pending_per_email"
    ON "free_plan_grants"("email") WHERE "status" = 'PENDING';
