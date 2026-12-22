import type { RunSpendLimit } from "@rakazo/adapter-kit";

/** What the app adds to a turn that reached its limit; empty when the model said it all. */
export function spendLimitNote(limit: RunSpendLimit, closingReply: string): string {
  return [
    closingReply.trim()
      ? ""
      : `I stopped here because this ${limit.reached === "goal_spend_limit" ? "goal" : "run"} reached its spending limit.`,
    limit.unpriced
      ? "The model has no price per call, so the limit counted its tokens and the real cost is not known."
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}
