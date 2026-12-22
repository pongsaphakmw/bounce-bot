-- Sole statement so the concurrent build runs outside an implicit transaction.
-- A run's spending limit counts the helpers the run started.
CREATE INDEX CONCURRENTLY "runs_delegated_from_idx" ON "runs" ("delegatedFromRunId") WHERE "delegatedFromRunId" IS NOT NULL;
