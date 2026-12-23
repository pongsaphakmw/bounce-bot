-- A rehearsal runs a routine without carrying anything out. A worker of the previous release does
-- not know the trigger and would run it for real, so a rehearsal may only be leased or run by a
-- worker that also writes the fence it claimed it under. The old worker's claim fails here, before
-- the run starts, and the run waits in the queue for a new one.
SET LOCAL lock_timeout = '5s';
ALTER TABLE "runs" ADD COLUMN "rehearsalFence" INTEGER;
-- NOT VALID: no rehearsal exists yet, so there is nothing to scan. New and changed rows are checked.
ALTER TABLE "runs" ADD CONSTRAINT "runs_rehearsal_fence_check" CHECK (
  "trigger" <> 'rehearsal'
  OR "status" NOT IN ('leased', 'running')
  OR "rehearsalFence" IS NOT DISTINCT FROM "leaseFence"
) NOT VALID;
