-- Sole statement so the concurrent build runs outside an implicit transaction.
-- A goal's spending limit counts every run that worked on the goal.
CREATE INDEX CONCURRENTLY "runs_limited_goal_idx" ON "runs" ("limitedGoalId") WHERE "limitedGoalId" IS NOT NULL;
