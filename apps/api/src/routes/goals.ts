import {
  goalResumeRefusal,
  listGoalProgress,
  loadGoalActivity,
  startGoalTurn,
  wakeRun,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { GOAL_MAX_TURNS } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, ClientError } from "@rakazo/core";
import type { GoalRow, Prisma } from "@rakazo/db";
import {
  endGoal,
  goalSelect,
  loadSpaceContentKeys,
  resumeGoal,
  setGoalLimit,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { resolveThreadTarget } from "../threads/thread-target.js";
import type { RouterContext } from "./context.js";

export function goalsRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;

  /**
   * Changes the goal of a bot's chat under its thread lock, as the person who set it, then
   * tells the chat's readers and starts the turn the change queued.
   */
  async function changeOwnGoal(
    actor: Actor,
    botId: string,
    change: (
      tx: Prisma.TransactionClient,
      goal: GoalRow,
    ) => Promise<{ seq: number | null; runId?: string | null }>,
  ) {
    const target = await resolveThreadTarget(deps.prisma, actor, { botId });
    await loadSpaceContentKeys(deps.prisma, actor.spaceId);
    const changed = await deps.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${target.threadId} FOR UPDATE`;
      const goal = await tx.goal.findUnique({
        where: { threadId: target.threadId },
        select: goalSelect,
      });
      if (!goal) throw new ClientError("NOT_FOUND", "No goal is set in this chat.");
      if (goal.userId !== actor.userId)
        throw new ClientError("FORBIDDEN", "Only the person who set this goal can change it.");
      return change(tx, goal);
    }, THREAD_LOCK_TRANSACTION_OPTIONS);
    if (changed.seq !== null) await deps.events.notify(target.threadId, changed.seq);
    if (changed.runId) {
      await deps.events.publishSpaceChange?.(actor.spaceId, "runs");
      await wakeRun(deps.jobs, changed.runId);
    }
    return { ok: true as const };
  }

  return {
    goals: {
      list: authed.goals.list.handler(async ({ context, input }) => {
        // The same refusal as opening the bot's chat.
        await resolveThreadTarget(deps.prisma, context.actor, input);
        return listGoalProgress(deps.prisma, context.actor, input.botId);
      }),
      activity: authed.goals.activity.handler(async ({ context, input }) => {
        const activity = await loadGoalActivity(deps.prisma, context.actor, input);
        // The same refusal as opening the bot's chat.
        await resolveThreadTarget(deps.prisma, context.actor, { botId: activity.goal.botId });
        return activity;
      }),
      resume: authed.goals.resume.handler(({ context, input }) =>
        changeOwnGoal(context.actor, input.botId, async (tx, goal) => {
          const refusal = goalResumeRefusal(goal, input.limitCents);
          if (refusal) throw new ClientError("CONFLICT", refusal);
          if (input.limitCents) await setGoalLimit(tx, goal, input.limitCents);
          const seq = await resumeGoal(tx, goal);
          if (seq === null) return { seq };
          // A turn already under way here is checked against the goal when it ends.
          const busy = await tx.run.findFirst({
            where: {
              threadId: goal.threadId,
              botId: goal.botId,
              status: { in: [...ACTIVE_RUN_STATUSES] },
            },
            select: { id: true },
          });
          if (busy) return { seq };
          const turn = goal.turns + 1;
          await tx.goal.update({ where: { id: goal.id }, data: { turns: turn } });
          const runId = await startGoalTurn(
            tx,
            { ...goal, maxTurns: goal.turns + GOAL_MAX_TURNS },
            turn,
            { note: goal.lastReason },
          );
          return { seq, runId };
        }),
      ),
      clear: authed.goals.clear.handler(({ context, input }) =>
        changeOwnGoal(context.actor, input.botId, async (tx, goal) => ({
          seq: await endGoal(tx, goal, "cleared"),
        })),
      ),
    },
  };
}
