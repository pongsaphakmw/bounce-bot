ALTER TABLE "meeting_sessions"
  ADD COLUMN "title" TEXT,
  ADD COLUMN "calendarSeries" TEXT;

-- The name comes from the owner's calendar and is sealed for them, so it goes when the owner
-- changes. The previous release changes owners too, without knowing these columns.
CREATE FUNCTION clear_meeting_session_name() RETURNS trigger
LANGUAGE plpgsql AS $name$
BEGIN
  NEW."title" := NULL;
  NEW."calendarSeries" := NULL;
  RETURN NEW;
END;
$name$;
CREATE TRIGGER meeting_sessions_clear_name BEFORE UPDATE OF "userId" ON "meeting_sessions"
FOR EACH ROW
WHEN (NEW."userId" IS DISTINCT FROM OLD."userId")
EXECUTE FUNCTION clear_meeting_session_name();
