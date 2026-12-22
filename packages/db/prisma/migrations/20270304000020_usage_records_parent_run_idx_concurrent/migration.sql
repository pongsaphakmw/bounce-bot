-- Sole statement so the concurrent build runs outside an implicit transaction.
-- A run's spending limit adds up what the run and its helpers used before each model call.
CREATE INDEX CONCURRENTLY "usage_records_parent_run_idx" ON "usage_records" ("parentRunId") WHERE "parentRunId" IS NOT NULL;
