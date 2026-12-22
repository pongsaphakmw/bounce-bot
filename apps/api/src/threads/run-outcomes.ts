import type { RunOutcome, RunOutcomeKind } from "@rakazo/contracts";
import type { RunEndReason } from "@rakazo/core";
import { approvalCardExpires, isRunWaitingOnUser } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";

/** Every end reason a status does not already say; a new one fails the type check here. */
const END_REASON_OUTCOMES: Record<Exclude<RunEndReason, "completed" | "failed">, RunOutcomeKind> = {
  stuck: "stuck",
  tool_cap: "tool_cap",
  spend_limit: "spend_limit",
  goal_spend_limit: "spend_limit",
  empty_reply: "no_reply",
  silent_after_tools: "no_reply",
};

export function waitingOutcome(status: string): RunOutcome | undefined {
  if (!isRunWaitingOnUser(status)) return undefined;
  return { kind: status === "waiting_takeover" ? "needs_takeover" : "needs_input" };
}

type OutcomeRun = {
  id: string;
  status: string;
  trigger: string;
  endReason: string | null;
  threadId: string;
};

/**
 * How each of these runs really ended, from stored state alone, in at most two reads for the whole
 * list. The caller has already limited the runs to what the reader may see.
 */
export async function runOutcomes(
  prisma: PrismaClient,
  runs: readonly OutcomeRun[],
): Promise<Map<string, RunOutcome>> {
  // Only cards of runs nobody watches expire, so no other run can have skipped a step.
  const mayHaveSkipped = runs.filter(
    (run) => run.status === "completed" && approvalCardExpires(run.trigger),
  );
  const finished = runs.filter((run) => run.status === "completed" || run.status === "failed");
  const [messages, goals] = await Promise.all([
    mayHaveSkipped.length
      ? prisma.message.findMany({
          where: { runId: { in: mayHaveSkipped.map((run) => run.id) }, role: "bot" },
          select: { id: true, runId: true, blocks: true },
        })
      : [],
    finished.length
      ? prisma.goal.findMany({
          where: {
            threadId: { in: finished.map((run) => run.threadId) },
            status: "paused",
            evaluatedRunId: { in: finished.map((run) => run.id) },
          },
          select: { evaluatedRunId: true, pauseReason: true },
        })
      : [],
  ]);
  const skipped = new Map<string, number>();
  for (const message of messages) {
    // A step the user picked up again is no longer skipped.
    const count = storedMessageBlocks(message).filter(
      (block) => block.kind === "ask" && block.expired && !block.redone,
    ).length;
    if (count && message.runId)
      skipped.set(message.runId, (skipped.get(message.runId) ?? 0) + count);
  }
  const paused = new Map(goals.map((goal) => [goal.evaluatedRunId, goal.pauseReason]));
  const goalPaused = (runId: string): RunOutcome | undefined => {
    if (!paused.has(runId)) return undefined;
    const pauseReason = paused.get(runId);
    return { kind: "goal_paused", ...(pauseReason ? { pauseReason } : {}) };
  };
  const outcome = (run: OutcomeRun): RunOutcome | undefined => {
    if (run.status === "failed") return goalPaused(run.id);
    if (run.status !== "completed") return waitingOutcome(run.status);
    const count = skipped.get(run.id);
    if (count) return { kind: "skipped", count };
    // A newer release may have stored a reason this one does not know.
    const ending = END_REASON_OUTCOMES[run.endReason as keyof typeof END_REASON_OUTCOMES];
    if (ending && ending !== "no_reply") return { kind: ending };
    return goalPaused(run.id) ?? (ending ? { kind: ending } : undefined);
  };
  return new Map(
    runs.flatMap((run) => {
      const found = outcome(run);
      return found ? [[run.id, found] as const] : [];
    }),
  );
}
