ALTER TABLE "plan_changes" ADD COLUMN "keep_member_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
