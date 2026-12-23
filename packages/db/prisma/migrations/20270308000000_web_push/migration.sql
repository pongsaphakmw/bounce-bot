-- Additive: the previous release never reads or writes this table or these columns.
CREATE TABLE "web_push_subscriptions" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "sessionId" TEXT NOT NULL,
  "publicKey" TEXT NOT NULL,
  "ciphertext" TEXT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "web_push_subscriptions_userId_sessionId_idx" ON "web_push_subscriptions"("userId", "sessionId");
ALTER TABLE "web_push_subscriptions" ENABLE ROW LEVEL SECURITY;
CREATE POLICY web_push_subscriptions_system ON "web_push_subscriptions"
  USING ((SELECT app_rls_bypass()));

-- The server's own key pair for signing pushes to browsers, made the first time one is needed.
ALTER TABLE "deployment_settings" ADD COLUMN "webPushPublicKey" TEXT;
ALTER TABLE "deployment_settings" ADD COLUMN "webPushPrivateKeyCipher" TEXT;
