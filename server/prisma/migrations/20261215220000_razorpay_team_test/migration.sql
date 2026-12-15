-- CreateTable
CREATE TABLE "razorpay_sandbox_config" (
    "id" TEXT NOT NULL,
    "sealed" TEXT NOT NULL,
    "configured_by" TEXT NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "razorpay_sandbox_config_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "razorpay_sandbox_runs" (
    "id" TEXT NOT NULL,
    "operator_id" TEXT NOT NULL,
    "plan" "BillingPlan" NOT NULL,
    "plan_id" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "paid" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "next_check" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "razorpay_sandbox_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "razorpay_sandbox_runs_operator_id_created_at_idx" ON "razorpay_sandbox_runs"("operator_id", "created_at");

-- CreateIndex
CREATE INDEX "razorpay_sandbox_runs_next_check_idx" ON "razorpay_sandbox_runs"("next_check");

ALTER TABLE "razorpay_sandbox_runs" ADD CONSTRAINT "team_test_plan" CHECK ("plan" IN ('BASIC','GROWTH'));
CREATE UNIQUE INDEX "one_open_team_run" ON "razorpay_sandbox_runs"("operator_id","plan") WHERE "next_check" IS NOT NULL;
