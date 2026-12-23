-- Additive: the previous release never reads or writes the column or the table.
ALTER TABLE "messaging_identities" ADD COLUMN "answersApprovals" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "chat_approval_offers" (
  "id" TEXT PRIMARY KEY,
  "spaceId" TEXT NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "userId" TEXT NOT NULL,
  "identityId" TEXT NOT NULL REFERENCES "messaging_identities"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "outboundId" TEXT NOT NULL REFERENCES "messaging_outbound"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "chatThreadId" TEXT NOT NULL,
  "runId" TEXT NOT NULL REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "messageId" TEXT NOT NULL,
  "effectId" TEXT NOT NULL,
  "allowHash" TEXT NOT NULL,
  "denyHash" TEXT NOT NULL,
  "usedAt" TIMESTAMP(3),
  "settledAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "chat_approval_offers_outboundId_key" ON "chat_approval_offers"("outboundId");
CREATE UNIQUE INDEX "chat_approval_offers_allowHash_key" ON "chat_approval_offers"("allowHash");
CREATE UNIQUE INDEX "chat_approval_offers_denyHash_key" ON "chat_approval_offers"("denyHash");
CREATE INDEX "chat_approval_offers_runId_idx" ON "chat_approval_offers"("runId");
CREATE INDEX "chat_approval_offers_identityId_idx" ON "chat_approval_offers"("identityId");
CREATE INDEX "chat_approval_offers_spaceId_userId_idx" ON "chat_approval_offers"("spaceId", "userId");

-- An offer answers one person's approval, so nobody else reads it, the Space's owners included.
ALTER TABLE "chat_approval_offers" ENABLE ROW LEVEL SECURITY;
CREATE POLICY chat_approval_offers_system ON "chat_approval_offers" USING ((SELECT app_rls_bypass()));
CREATE POLICY chat_approval_offers_tenant ON "chat_approval_offers"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
    AND "userId" = NULLIF(current_setting('app.user_id', true), ''));

-- Whoever ends the wait may be another member, whom the policy above hides the offer from.
CREATE FUNCTION chat_approval_offered(run_id TEXT) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM chat_approval_offers WHERE "runId" = run_id AND "settledAt" IS NULL)
$$;
REVOKE EXECUTE ON FUNCTION chat_approval_offered(TEXT) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "chat_approval_offers" TO rakazo_app;
    GRANT EXECUTE ON FUNCTION chat_approval_offered(TEXT) TO rakazo_app;
  END IF;
END $$;

-- However a run stops waiting (answered here or in the app, expired, stopped, cleared), its
-- buttons in the chat app go, by a job due at once and recorded with the change.
-- Fresh installations create Graphile's schema after application migrations.
CREATE FUNCTION schedule_chat_approval_settle() RETURNS trigger
LANGUAGE plpgsql AS $settle$
BEGIN
  IF to_regnamespace('graphile_worker') IS NOT NULL AND chat_approval_offered(NEW.id) THEN
    PERFORM graphile_worker.add_job(
      'messaging.approval_settle',
      json_build_object('runId', NEW.id),
      max_attempts => 5,
      job_key => 'messaging.approval_settle:' || NEW.id
    );
  END IF;
  RETURN NEW;
END;
$settle$;
CREATE TRIGGER runs_schedule_chat_approval_settle AFTER UPDATE OF status ON runs
FOR EACH ROW
WHEN (OLD.status = 'waiting_input' AND NEW.status <> 'waiting_input')
EXECUTE FUNCTION schedule_chat_approval_settle();
