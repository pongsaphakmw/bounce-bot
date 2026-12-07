-- Additive: the previous release never reads or writes these columns.
ALTER TABLE "mcp_servers" ADD COLUMN "calendarProfile" TEXT;
ALTER TABLE "mcp_servers" ADD COLUMN "calendarProfileRevision" INTEGER;
