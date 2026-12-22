import type { BackgroundJob } from "../background-jobs.js";

export function goalAdvanceJobKey(goalId: string): string {
  return `goal.advance:${goalId}`;
}

export function goalAdvanceJob(goalId: string, runId: string, availableAt: Date): BackgroundJob {
  return {
    name: "goal.advance",
    payload: { goalId, runId },
    availableAt,
    replaceKey: goalAdvanceJobKey(goalId),
    // A few tries ride out a judge or computer briefly unavailable; the last one pauses the goal.
    maxAttempts: 3,
  };
}
