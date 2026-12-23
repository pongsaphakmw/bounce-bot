-- Additive: the previous release never reads or writes this table.
CREATE TABLE "owner_rules" (
  "id" TEXT PRIMARY KEY,
  "spaceId" TEXT NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "botId" TEXT NOT NULL REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "userId" TEXT NOT NULL,
  "rule" TEXT NOT NULL,
  "words" TEXT NOT NULL,
  "sourceMessageId" TEXT NOT NULL,
  "sourceThreadId" TEXT NOT NULL,
  "fromPrivateChat" BOOLEAN NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  -- Leaving the Space or deleting the account takes the person's rules with it.
  CONSTRAINT "owner_rules_spaceId_userId_fkey" FOREIGN KEY ("spaceId", "userId") REFERENCES "space_members"("spaceId", "userId") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "owner_rules_botId_userId_idx" ON "owner_rules"("botId", "userId");
CREATE INDEX "owner_rules_spaceId_userId_idx" ON "owner_rules"("spaceId", "userId");

-- A rule holds one person's own words and binds only their runs, so nobody else reads it, the
-- bot's creator and the Space's owners included.
ALTER TABLE "owner_rules" ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_rules_system ON "owner_rules" USING ((SELECT app_rls_bypass()));
CREATE POLICY owner_rules_tenant ON "owner_rules"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
    AND "userId" = NULLIF(current_setting('app.user_id', true), ''));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "owner_rules" TO rakazo_app;
  END IF;
END $$;
