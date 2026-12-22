import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { blocksToAgentHistoryText } from "@rakazo/core";
import type { GoalRow, PrismaClient } from "@rakazo/db";
import { recordUsage, storedMessageBlocks } from "@rakazo/db";
import * as z from "zod";
import { goalCheckSpendLimit } from "../billing/run-spend-limit.js";
import { parseModelJson } from "../models/model-json.js";
import { parsedToolHistory } from "../runs/assembly/reply-context.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { loadLoginPasswordRedactions } from "../secrets/bot-secrets.js";
import { GOAL_JUDGE_INSTRUCTIONS, GOAL_NOTE_MAX_LENGTH, goalJudgePrompt } from "./goal.prompt.js";

export const GOAL_JUDGE_TIMEOUT_MS = 60_000;
/** The newest part of the conversation the judge reads. */
const TRANSCRIPT_MAX_CHARS = 30_000;
const TOOL_ARGUMENTS_MAX_CHARS = 200;
const TOOL_RESULT_MAX_CHARS = 600;
/** Messages read back from the chat; a goal's turns rarely fill the transcript budget sooner. */
const TRANSCRIPT_MAX_MESSAGES = 120;

const VerdictSchema = z.object({
  verdict: z.enum(["met", "not_met", "impossible", "needs_user"]),
  reason: z.string().default(""),
});
export type GoalVerdict = z.infer<typeof VerdictSchema>;

type GoalJudgeDeps = Pick<ExecutorDeps, "prisma" | "runtime" | "secretStore"> & {
  resolveModel: (scope: {
    userId: string;
    spaceId: string;
    botId?: string;
  }) => Promise<AgentRunRequest["model"]>;
};

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/**
 * What the judge reads: every message since the goal was set, with what each reply's tools were
 * sent and returned. The replies alone would be claims; the results are the evidence. Results
 * come only from the goal owner's own turns, as a run's own history does: in a shared Space
 * another member's turn may have read what is theirs alone.
 */
async function goalTranscript(prisma: PrismaClient, goal: GoalRow): Promise<string> {
  const messages = await prisma.message.findMany({
    where: { threadId: goal.threadId, createdAt: { gte: goal.createdAt } },
    orderBy: { seq: "desc" },
    take: TRANSCRIPT_MAX_MESSAGES,
    select: { id: true, role: true, botId: true, runId: true, blocks: true, toolHistory: true },
  });
  const runIds = [...new Set(messages.flatMap((m) => (m.toolHistory && m.runId ? [m.runId] : [])))];
  const ownRuns = new Set(
    runIds.length
      ? (
          await prisma.run.findMany({
            where: { id: { in: runIds }, userId: goal.userId, botId: goal.botId },
            select: { id: true },
          })
        ).map((run) => run.id)
      : [],
  );
  const parts: string[] = [];
  let length = 0;
  // Newest first, so the budget keeps the latest turns.
  for (const message of messages) {
    const text = blocksToAgentHistoryText(storedMessageBlocks(message)).trim();
    const history =
      message.runId && ownRuns.has(message.runId)
        ? parsedToolHistory(message.toolHistory)
        : undefined;
    const results = (history?.steps ?? []).flatMap((step) =>
      (step?.calls ?? []).map(
        (call) =>
          `- ${step!.tool}(${clip(call.arguments ?? "", TOOL_ARGUMENTS_MAX_CHARS)}) ${call.failed ? "failed" : "returned"}: ${clip(call.result ?? "", TOOL_RESULT_MAX_CHARS)}`,
      ),
    );
    if (!text && results.length === 0) continue;
    const speaker = message.role === "user" ? "User" : message.role === "bot" ? "Bot" : "System";
    const part = [
      `${speaker}: ${text}`,
      ...(results.length ? ["[tool results]", ...results] : []),
    ].join("\n");
    if (length + part.length > TRANSCRIPT_MAX_CHARS && parts.length > 0) break;
    parts.push(clip(part, TRANSCRIPT_MAX_CHARS));
    length += part.length;
  }
  return parts.reverse().join("\n\n");
}

/**
 * Asks the bot's own model, with no tools, whether the goal is met now that `runId` ended. Throws
 * when the model fails or answers with anything but a verdict: an unreadable answer is never taken
 * as "met". Undefined when the goal's spending limit leaves no room to ask.
 */
export async function judgeGoal(
  deps: GoalJudgeDeps,
  goal: GoalRow,
  runId: string,
  options: { checkPassed?: boolean } = {},
): Promise<GoalVerdict | undefined> {
  const transcript = await goalTranscript(deps.prisma, goal);
  const model = await deps.resolveModel({
    userId: goal.userId,
    spaceId: goal.spaceId,
    botId: goal.botId,
  });
  const operationId = `goal-judge:${goal.id}:${goal.turns}`;
  const usage = {
    spaceId: goal.spaceId,
    userId: goal.userId,
    botId: goal.botId,
    parentRunId: runId,
    operationId,
    operationKind: "setup" as const,
  };
  const spendLimit = await goalCheckSpendLimit(deps.prisma, goal, runId, operationId);
  let answer = "";
  try {
    for await (const event of deps.runtime.run(
      {
        botId: goal.botId,
        threadId: goal.threadId,
        runId: operationId,
        usageOperationKind: "setup",
        onUsage: async (event) => {
          await recordUsage(deps.prisma, event, usage);
        },
        prompt: goalJudgePrompt({ condition: goal.condition, transcript, ...options }),
        instructions: GOAL_JUDGE_INSTRUCTIONS,
        history: [],
        tools: [],
        model: {
          ...model,
          thinkingLevel: "low",
          callObserver: spendLimit?.observer(model.callObserver) ?? model.callObserver,
        },
        // Hidden from content traces, as in the bot's own turns.
        secrets: await loadLoginPasswordRedactions(deps.prisma, deps.secretStore, goal),
        // An empty answer must fail the check below, not become the runtime's fallback text.
        allowSilentEmpty: true,
      },
      {
        operationId,
        traceId: operationId,
        spaceId: goal.spaceId,
        userId: goal.userId,
        signal: AbortSignal.timeout(GOAL_JUDGE_TIMEOUT_MS),
      },
    )) {
      if (event.type === "usage" && !event.accounted) await recordUsage(deps.prisma, event, usage);
      if (event.type === "done" && event.text) answer = event.text;
    }
  } catch (error) {
    if (!spendLimit?.reached) throw error;
  }
  if (spendLimit?.reached) return undefined;
  const verdict = parseModelJson(answer, VerdictSchema);
  if (!verdict) throw new Error("The goal check returned no verdict");
  return { verdict: verdict.verdict, reason: verdict.reason.trim().slice(0, GOAL_NOTE_MAX_LENGTH) };
}
