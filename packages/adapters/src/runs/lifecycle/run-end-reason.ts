import type { RuntimeEndReason } from "@rakazo/adapter-kit";

/**
 * Why a run that finished normally ended, when it was not a plain reply, or undefined for one.
 * The runtime names the endings it decides itself. A run that said something outside its final
 * reply, or chose silence, is not empty however little that reply holds. A fallback the run layer
 * wrote because nothing was said stands for an empty reply, or a silent end when tools ran.
 */
export function completedRunEndReason(input: {
  runtime: RuntimeEndReason | undefined;
  /** The run spoke outside its final reply or went quiet on purpose, or nobody reads its reply. */
  intended: boolean;
  fallbackAdded: boolean;
  usedTools: boolean;
}): RuntimeEndReason | undefined {
  if (
    input.runtime === "tool_cap" ||
    input.runtime === "spend_limit" ||
    input.runtime === "goal_spend_limit"
  )
    return input.runtime;
  if (input.intended) return undefined;
  if (input.fallbackAdded) return input.usedTools ? "silent_after_tools" : "empty_reply";
  return input.runtime;
}
