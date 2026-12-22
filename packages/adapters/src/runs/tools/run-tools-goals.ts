import {
  GOAL_CONDITION_MAX_LENGTH,
  GOAL_MAX_TURNS,
  GOAL_VERIFY_COMMAND_MAX_LENGTH,
} from "@rakazo/contracts";
import {
  endGoal,
  goalSelect,
  loadSpaceContentKeys,
  setGoal,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { isGoalRun } from "../../goals/goal-advance.js";
import { goalSetRefusal } from "../../goals/goal-command.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolHandlers } from "./run-tool-gate.js";

/** Why this run may not change its chat's goal, or undefined. */
function goalToolRefusal(ctx: RunContext): string | undefined {
  if (isGoalRun(ctx.run)) return "A goal's own turn cannot change the goal.";
  // Its shared chat, or on a private bot the member's own.
  const ownChat = ctx.thread.botId === ctx.bot.id || ctx.thread.memberBotId === ctx.bot.id;
  if (!ctx.source.ownerStartedRun || !ownChat)
    return "A goal is set in the bot's own chat, in a turn its owner started.";
  return undefined;
}

/** The chat's goal, set or cleared by the bot when its owner asks in their own words. */
export const goalTools: ToolHandlers = {
  async goal_set(ctx, call) {
    const { deps, run, bot, thread } = ctx;
    const refusal = goalToolRefusal(ctx);
    if (refusal) return call.finish({ error: refusal });
    const condition = String(call.args.condition ?? "").trim();
    const verifyCommand = String(call.args.verify_command ?? "").trim() || undefined;
    if (!condition || condition.length > GOAL_CONDITION_MAX_LENGTH)
      return call.finish({
        error: `condition must be 1 to ${GOAL_CONDITION_MAX_LENGTH} characters.`,
      });
    if (verifyCommand && verifyCommand.length > GOAL_VERIFY_COMMAND_MAX_LENGTH)
      return call.finish({
        error: `verify_command must be at most ${GOAL_VERIFY_COMMAND_MAX_LENGTH} characters.`,
      });
    await loadSpaceContentKeys(deps.prisma, run.spaceId);
    const result = await deps.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${thread.id} FOR UPDATE`;
      const goal = await tx.goal.findUnique({ where: { threadId: thread.id }, select: goalSelect });
      const cannot = await goalSetRefusal(
        tx,
        { spaceId: run.spaceId, botId: bot.id, userId: run.userId },
        goal,
        verifyCommand,
      );
      if (cannot) return { error: cannot };
      const set = await setGoal(tx, {
        spaceId: run.spaceId,
        botId: bot.id,
        threadId: thread.id,
        userId: run.userId,
        // Its turns answer to the message that asked for it.
        sourceMessageId: run.sourceMessageId,
        condition,
        verifyCommand,
        setBy: "bot",
        maxTurns: GOAL_MAX_TURNS,
      });
      return { seq: set.seq };
    }, THREAD_LOCK_TRANSACTION_OPTIONS);
    if ("error" in result) return call.finish(result);
    await deps.events.notify(thread.id, result.seq);
    await deps.events.publishSpaceChange?.(run.spaceId, "goals");
    return call.finish({
      set: true,
      note: "After each of your turns a separate check decides whether the goal is met. Keep working toward it now.",
    });
  },
  async goal_clear(ctx, call) {
    const { deps, run, thread } = ctx;
    const refusal = goalToolRefusal(ctx);
    if (refusal) return call.finish({ error: refusal });
    const seq = await deps.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${thread.id} FOR UPDATE`;
      const goal = await tx.goal.findUnique({ where: { threadId: thread.id }, select: goalSelect });
      if (!goal || goal.userId !== run.userId) return null;
      return endGoal(tx, goal, "cleared");
    }, THREAD_LOCK_TRANSACTION_OPTIONS);
    if (seq === null) return call.finish({ error: "This chat has no goal of yours to clear." });
    await deps.events.notify(thread.id, seq);
    await deps.events.publishSpaceChange?.(run.spaceId, "goals");
    return call.finish({ cleared: true });
  },
};
