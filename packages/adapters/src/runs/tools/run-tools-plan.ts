import { isRehearsalRun } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { recordGoalPlan } from "../../goals/goal-progress.js";
import { saveWorkPlan } from "../../tasks/work-plan.js";
import type { ToolHandlers } from "./run-tool-gate.js";

/**
 * The run's own checklist, which lives in the turn's transcript. A chat's active goal also keeps
 * its latest summary, so the goal's progress shows outside the turn. A rehearsal's does not.
 */
export const planTools: ToolHandlers = {
  async work_plan(ctx, call) {
    const plan = saveWorkPlan(call.args);
    if (!("error" in plan) && !isRehearsalRun(ctx.run.trigger)) {
      const { run, thread } = ctx;
      await bestEffort(
        "goal plan summary",
        recordGoalPlan(
          ctx.deps,
          { spaceId: run.spaceId, threadId: thread.id, userId: run.userId },
          plan,
        ),
      );
    }
    return call.finish(plan);
  },
};
