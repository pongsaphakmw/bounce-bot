-- Additive: the previous release never reads or writes this table.
CREATE TABLE "run_requests" (
  "id" TEXT PRIMARY KEY,
  "spaceId" TEXT NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "threadId" TEXT NOT NULL REFERENCES "threads"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "runId" TEXT NOT NULL REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "messageId" TEXT REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "request" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "run_requests_runId_messageId_key" ON "run_requests"("runId", "messageId");
CREATE INDEX "run_requests_messageId_idx" ON "run_requests"("messageId");
CREATE INDEX "run_requests_threadId_idx" ON "run_requests"("threadId");
CREATE INDEX "run_requests_spaceId_idx" ON "run_requests"("spaceId");

-- The words are the person's own, so a member's private chat keeps them to that member, as it does
-- its messages and its goal.
ALTER TABLE "run_requests" ENABLE ROW LEVEL SECURITY;
CREATE POLICY run_requests_system ON "run_requests" USING ((SELECT app_rls_bypass()));
CREATE POLICY run_requests_tenant ON "run_requests"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
    AND EXISTS (
      SELECT 1 FROM "threads" t
      WHERE t."id" = "run_requests"."threadId"
        AND (t."memberUserId" IS NULL
          OR t."memberUserId" = NULLIF(current_setting('app.user_id', true), ''))
    ));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "run_requests" TO rakazo_app;
  END IF;
END $$;
