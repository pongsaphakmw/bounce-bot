import type { ThreadGoal } from "@rakazo/contracts";

export type GoalAction = "stop" | "resume" | "clear";

/** What this person may do with a chat's goal: anyone stops it, its owner resumes or clears it. */
export function goalActions(goal: Pick<ThreadGoal, "status" | "mine">): GoalAction[] {
  const active = goal.status === "active";
  if (!goal.mine) return active ? ["stop"] : [];
  return [active ? "stop" : "resume", "clear"];
}
