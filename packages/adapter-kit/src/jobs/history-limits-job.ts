import type { BackgroundJob } from "../background-jobs.js";

export function historyLimitsJobKey(threadId: string): string {
  return `history.limits:${threadId}`;
}

export function historyLimitsJob(
  threadId: string,
  userId: string,
  availableAt?: Date,
): BackgroundJob {
  return {
    name: "history.limits",
    payload: { threadId, userId },
    replaceKey: historyLimitsJobKey(threadId),
    ...(availableAt ? { availableAt } : {}),
  };
}
