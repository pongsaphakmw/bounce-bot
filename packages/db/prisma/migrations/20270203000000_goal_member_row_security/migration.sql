-- A goal set in a member's private chat reaches only that member, as the chat's messages and events
-- do, so a query that forgets the member filter still returns none. The previous release sees every
-- goal it could before: it opens no private chat.
ALTER POLICY goals_tenant ON "goals"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
    AND EXISTS (
      SELECT 1 FROM "threads" t
      WHERE t."id" = "goals"."threadId"
        AND (t."memberUserId" IS NULL
          OR t."memberUserId" = NULLIF(current_setting('app.user_id', true), ''))
    ));
