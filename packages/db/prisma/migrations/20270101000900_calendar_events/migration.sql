-- Additive: the previous release never reads or writes this table.
CREATE TABLE "calendar_events" (
  "id" TEXT PRIMARY KEY,
  "spaceId" TEXT NOT NULL REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "title" TEXT NOT NULL,
  "location" TEXT,
  "notes" TEXT,
  "allDay" BOOLEAN NOT NULL,
  "startAt" TIMESTAMP(3),
  "endAt" TIMESTAMP(3),
  "startDate" DATE,
  "endDate" DATE,
  "timeZone" TEXT,
  "spanStart" TIMESTAMP(3) NOT NULL,
  "spanEnd" TIMESTAMP(3) NOT NULL,
  "clientNonce" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  -- An all-day event is two dates; a timed event is two instants and the zone it was written in.
  CONSTRAINT "calendar_events_timing_chk" CHECK (
    CASE WHEN "allDay"
      THEN num_nonnulls("startDate", "endDate") = 2 AND num_nonnulls("startAt", "endAt", "timeZone") = 0
      ELSE num_nonnulls("startAt", "endAt", "timeZone") = 3 AND num_nonnulls("startDate", "endDate") = 0
    END
  )
);
CREATE UNIQUE INDEX "calendar_events_spaceId_userId_clientNonce_key"
  ON "calendar_events"("spaceId", "userId", "clientNonce");
CREATE INDEX "calendar_events_spaceId_userId_spanStart_idx"
  ON "calendar_events"("spaceId", "userId", "spanStart");
CREATE INDEX "calendar_events_userId_idx" ON "calendar_events"("userId");

-- One member's own events: other members of the Space never read them.
ALTER TABLE "calendar_events" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "calendar_events_tenant" ON "calendar_events"
  USING ("spaceId" = current_setting('app.space_id', true) AND "userId" = current_setting('app.user_id', true));
CREATE POLICY "calendar_events_system" ON "calendar_events"
  USING ((SELECT app_rls_bypass()));
