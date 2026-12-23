-- Additive: the previous release never reads or writes this column.
ALTER TABLE "goals" ADD COLUMN "criteria" JSONB;
