ALTER TABLE "bots" ADD COLUMN "runLimitCents" INTEGER;
ALTER TABLE "routines" ADD COLUMN "runLimitCents" INTEGER;
ALTER TABLE "goals" ADD COLUMN "limitCents" INTEGER;
ALTER TABLE "threads" ADD COLUMN "limitedGoalId" TEXT;
ALTER TABLE "runs" ADD COLUMN "limitedGoalId" TEXT;
ALTER TABLE "usage_records" ADD COLUMN "heldUsd" DOUBLE PRECISION;
