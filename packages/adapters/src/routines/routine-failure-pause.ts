import { isServerRunError, normalizeRunError } from "@rakazo/core";
import type { Prisma, PrismaClient, Routine, ThreadEvents } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { RoutineRunRef } from "./routine-backoff.js";
import { routineHomeThreadId } from "./routine-thread.js";
import { postRoutineWatchMessage } from "./routine-watch.js";

/**
 * Failed runs in a row that pause a routine, runs the loop guard stopped included. A passing
 * outage rarely fails more than a run or two; five in a row is a fault the user has to fix, and
 * an every-minute routine stops within minutes instead of failing all day.
 */
export const ROUTINE_FAILURE_PAUSE_AFTER = 5;

type RoutineFailurePauseDeps = {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "notify" | "publishSpaceChange">;
};

/**
 * The streak when the owner's last runs of the active routine all failed alike, or all got
 * stopped by the loop guard (then its error is null), or null when they did not end the same way.
 */
async function failingStreak(
  client: Prisma.TransactionClient,
  run: RoutineRunRef,
): Promise<{
  name: string;
  error: string | null;
  routine: {
    threadId: string | null;
    spaceId: string;
    userId: string;
    memberUserId: string | null;
  };
} | null> {
  const routine = await client.routine.findUnique({
    where: { id: run.routineId },
    select: {
      active: true,
      userId: true,
      name: true,
      failurePausedAt: true,
      threadId: true,
      spaceId: true,
      memberUserId: true,
    },
  });
  if (!routine?.active || routine.userId !== run.userId) return null;
  const recent = await client.run.findMany({
    where: {
      routineId: run.routineId,
      userId: routine.userId,
      trigger: "routine",
      status: { in: ["completed", "failed"] },
      ...(routine.failurePausedAt ? { createdAt: { gt: routine.failurePausedAt } } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: ROUTINE_FAILURE_PAUSE_AFTER,
    select: { status: true, error: true, endReason: true },
  });
  const [latest] = recent;
  if (!latest || recent.length < ROUTINE_FAILURE_PAUSE_AFTER) return null;
  if (latest.status === "failed" && (!latest.error || isServerRunError(latest.error))) return null;
  // A different failure, such as an internal error the call site never counts, breaks it.
  const cause = rowCause(latest);
  return cause && recent.every((row) => rowCause(row) === cause)
    ? { name: routine.name, error: latest.error, routine }
    : null;
}

const STUCK_CAUSE = "run.stuck";

/** What a run failed or stopped for, or undefined when it got through. */
function rowCause(row: { status: string; error: string | null; endReason: string | null }) {
  if (row.status === "completed") return row.endReason === "stuck" ? STUCK_CAUSE : undefined;
  return row.error ? failureCause(row.error) : undefined;
}

function failureCause(error: string): string {
  const { kind, summary } = normalizeRunError(error);
  return kind ?? summary;
}

/**
 * A run of the routine just failed, or was stopped as stuck, for a reason the user has to fix. If
 * the owner's last runs all ended the same way, turn the routine off and say why in its chat.
 * Cancelled runs are skipped, and a success or any other ending breaks the streak.
 */
export async function pauseRoutineAfterRepeatedFailures(
  deps: RoutineFailurePauseDeps,
  run: RoutineRunRef & { spaceId: string; botId: string },
  now = new Date(),
): Promise<void> {
  const latest = await bestEffort("routine failure streak", failingStreak(deps.prisma, run));
  if (!latest) return;
  // Under the routine's lock, so overlapping failures pause it and post the message once.
  const paused = await bestEffort(
    "routine failure pause",
    deps.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$queryRaw`SELECT id FROM routines WHERE id = ${run.routineId} FOR UPDATE`;
      const streak = await failingStreak(tx, run);
      if (!streak) return null;
      await tx.routine.update({
        where: { id: run.routineId },
        data: { active: false, nextRunAt: null, failurePausedAt: now, failurePaused: true },
      });
      return streak;
    }),
  );
  if (!paused) return;
  const failure = paused.error ? normalizeRunError(paused.error) : undefined;
  getLogger().warn("routine.paused_after_failures", {
    "routine.id": run.routineId,
    "space.id": run.spaceId,
    "bot.id": run.botId,
    "routine.failure_count": ROUTINE_FAILURE_PAUSE_AFTER,
    "run.failure_kind": failure ? (failure.kind ?? "unclassified") : "stuck",
  });
  await bestEffort(
    "routine failure pause change",
    deps.events.publishSpaceChange?.(run.spaceId, "routines"),
  );
  // The chat its next run would use, as a scheduled tick picks it.
  const threadId = await bestEffort(
    "routine failure pause thread",
    routineHomeThreadId(deps.prisma, paused.routine, run.botId),
  );
  if (!threadId) return;
  await postRoutineWatchMessage(deps, {
    spaceId: run.spaceId,
    threadId,
    botId: run.botId,
    role: "bot",
    text: `I paused the **${paused.name}** routine because its last ${ROUTINE_FAILURE_PAUSE_AFTER} runs ${failure ? `failed: ${failure.summary}` : "got stuck repeating the same step."}\n\nReply here and I'll help fix it.`,
  });
}

/**
 * Report the owner's last failure without attributing an old error to a manual stop.
 */
export async function failurePausedRunErrors(
  prisma: PrismaClient,
  routines: Pick<
    Routine,
    "id" | "userId" | "active" | "failurePaused" | "failurePausedAt" | "updatedAt"
  >[],
): Promise<Map<string, string>> {
  const errors = new Map<string, string>();
  // One at a time: a bot can keep any number of paused routines.
  for (const { id, userId, active, failurePaused, failurePausedAt, updatedAt } of routines) {
    if (active || (!failurePaused && !failurePausedAt)) continue;
    const last = await prisma.run.findFirst({
      where: {
        routineId: id,
        userId,
        trigger: "routine",
        status: { in: ["completed", "failed"] },
        // The original backfill mistook a test while off for a resume. Only a run after the
        // last edit can explain a fresh failure without reviving a pre-resume error.
        ...(!failurePaused && { createdAt: { gt: updatedAt } }),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { status: true, error: true },
    });
    if (last?.status === "failed" && last.error) {
      errors.set(id, normalizeRunError(last.error).summary);
    }
  }
  return errors;
}
