import { canonicalToolCallKey, TOOL_LOOP_WARNING_AT } from "./tool-loop.js";
import {
  failingCycleWarning,
  repeatedCallWarning,
  repeatedToolFailureWarning,
} from "./tool-loop.prompt.js";
import type { LoopStep } from "./tool-loop-cycle.js";
import {
  CYCLE_WARNING_PASSES,
  FAILED_RESULT,
  failingCycle,
  LOOP_STEPS_KEPT,
} from "./tool-loop-cycle.js";

/**
 * Counts answers as calls finish, so the warning rides on the very result that earned it. The
 * stop itself counts calls as they arrive (advanceToolCallLoopGuard).
 */
export type LoopWarningState = { steps: LoopStep[]; sameCall: number; sameTool: number };

export const NO_LOOP_WARNINGS: LoopWarningState = { steps: [], sameCall: 0, sameTool: 0 };

export function advanceLoopWarning(
  state: LoopWarningState,
  call: { name: string; args: unknown; response?: number; result: string },
): { state: LoopWarningState; warning?: string } {
  const { name, response, result } = call;
  const key = canonicalToolCallKey(name, call.args);
  const last = state.steps.at(-1);
  const sameResponse = response !== undefined && last?.response === response;
  // Matching calls of one model response are one step, as for the stop.
  if (sameResponse && last?.key === key) return { state };
  const sameCall = last?.key === key && last.result === result ? state.sameCall + 1 : 1;
  const sameTool =
    sameResponse && last?.name !== name
      ? 0
      : last?.name === name && last.result === result
        ? state.sameTool + (sameResponse ? 0 : 1)
        : 1;
  const steps = [...state.steps, { key, name, response, result }].slice(-LOOP_STEPS_KEPT);
  const next = { steps, sameCall, sameTool };
  const failed = result.startsWith(FAILED_RESULT);
  const warnAt = failed ? TOOL_LOOP_WARNING_AT.identicalFailure : TOOL_LOOP_WARNING_AT.sameAnswer;
  if (sameCall === warnAt) return { state: next, warning: repeatedCallWarning(failed, sameCall) };
  const cycle = failingCycle(steps);
  if (cycle && cycle.steps === cycle.length * CYCLE_WARNING_PASSES)
    return { state: next, warning: failingCycleWarning(cycle.length, CYCLE_WARNING_PASSES) };
  // Different inputs that succeed alike (one write after another) are ordinary work.
  if (failed && sameTool === TOOL_LOOP_WARNING_AT.sameAnswer && sameCall < warnAt)
    return { state: next, warning: repeatedToolFailureWarning(sameTool) };
  return { state: next };
}
