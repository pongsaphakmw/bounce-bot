import type {
  GoalActivityCall,
  HistoryToolStep,
  MessageBlock,
  ToolCallOutcome,
  ToolHistory,
  ToolStepCall,
} from "@rakazo/contracts";
import { withToolHistory } from "@rakazo/core";
import { goalToolActivity } from "../runtime/pi/tools/tool-activity.js";

const OUTCOMES = ["succeeded", "failed", "stopped"] as const;

/** A tool call of a reply, or the calls of one step that ended alike when it kept none of them. */
export interface GoalCall {
  /** The call as the goal's log words it. */
  line: GoalActivityCall;
  /** What it was sent and returned, when the reply kept that. */
  kept?: ToolStepCall & { tool: string };
}

/**
 * A reply's tool calls in the order it made them. A stored reply never changes, so a call keeps
 * its place in this list. Without `history` each step's calls are listed by name alone.
 */
export function replyCalls(
  blocks: readonly MessageBlock[],
  history: ToolHistory | undefined,
): GoalCall[] {
  return withToolHistory(blocks, history).flatMap((block) =>
    block.kind === "steps" ? (block.steps as HistoryToolStep[]).flatMap(stepCalls) : [],
  );
}

/** A step's calls: each kept call by its activity line, else by name for each way they ended. */
function stepCalls(step: HistoryToolStep): GoalCall[] {
  const { tool, calls, outcomes } = step;
  if (tool && calls?.length === step.count) {
    const ended = keptCallOutcomes(calls, outcomes);
    return calls.map((call, index) => {
      const line = goalToolActivity(tool, callArguments(call));
      return {
        line: {
          name: step.label,
          activity: line.text,
          command: line.command ?? null,
          outcome: ended[index] ?? null,
          count: 1,
        },
        kept: { ...call, tool },
      };
    });
  }
  const byName = (outcome: ToolCallOutcome | null, count: number): GoalCall => ({
    line: { name: step.label, activity: null, command: null, outcome, count },
  });
  const ended = OUTCOMES.flatMap((outcome) => {
    const count = outcomes?.[outcome];
    return count ? [byName(outcome, count)] : [];
  });
  const rest = step.count - ended.reduce((sum, call) => sum + call.line.count, 0);
  return rest > 0 ? [...ended, byName(null, rest)] : ended;
}

/**
 * How each kept call ended. A call keeps only that it failed, and its step counts the rest: the
 * calls a stop cut short are the step's last ones, and the others succeeded.
 */
function keptCallOutcomes(
  calls: readonly ToolStepCall[],
  outcomes: HistoryToolStep["outcomes"],
): (ToolCallOutcome | null)[] {
  let stopped = outcomes?.stopped ?? 0;
  let succeeded = outcomes?.succeeded ?? 0;
  const ended: (ToolCallOutcome | null)[] = [];
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    if (calls[index]?.failed) ended[index] = "failed";
    else if (stopped > 0) {
      ended[index] = "stopped";
      stopped -= 1;
    } else if (succeeded > 0) {
      ended[index] = "succeeded";
      succeeded -= 1;
    } else ended[index] = null;
  }
  return ended;
}

/** A kept call's arguments, which the reply stored as JSON; only its activity line reads them. */
function callArguments(call: ToolStepCall): unknown {
  if (!call.arguments) return {};
  try {
    return JSON.parse(call.arguments);
  } catch (error) {
    if (error instanceof SyntaxError) return {};
    throw error;
  }
}
