-- The waitlist: people asking for an account while sign-up is closed (ACCESS_REQUIRED).
CREATE TYPE "AccessRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'ACTIVATED');

CREATE TABLE "access_requests" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "first_name" TEXT NOT NULL,
    "last_name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "company_name" TEXT NOT NULL,
    "website" TEXT,
    "status" "AccessRequestStatus" NOT NULL DEFAULT 'PENDING',
    "activation_token_hash" TEXT,
    "activation_expires_at" TIMESTAMP(3),
    "reviewed_by_id" TEXT,
    "reviewed_at" TIMESTAMP(3),
    "user_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "access_requests_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "access_requests_email_key" ON "access_requests"("email");
CREATE UNIQUE INDEX "access_requests_activation_token_hash_key" ON "access_requests"("activation_token_hash");
CREATE INDEX "access_requests_status_created_at_idx" ON "access_requests"("status", "created_at");
