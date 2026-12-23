import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { sliceGraphemes } from "@rakazo/contracts";
import type { GoalRow } from "@rakazo/db";
import { recordUsage } from "@rakazo/db";
import * as z from "zod";
import { goalCheckSpendLimit } from "../billing/run-spend-limit.js";
import { parseModelJson } from "../models/model-json.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { loadLoginPasswordRedactions } from "../secrets/bot-secrets.js";
import { GOAL_NOTE_MAX_LENGTH, goalJudgeInstructions, goalJudgePrompt } from "./goal.prompt.js";
import type { GoalCriterion } from "./goal-criteria.js";
import { cutCriteria, settleCriteria } from "./goal-criteria.js";
import type { GoalTranscript } from "./goal-transcript.js";
import { goalTranscript } from "./goal-transcript.js";

export const GOAL_JUDGE_TIMEOUT_MS = 60_000;

const Label = z.union([z.string(), z.number()]);
const AnswerSchema = z.object({
  criteria: z
    .array(
      z.object({
        starts: z.string().default(""),
        number: z.coerce.number().default(0),
        in_chat: z.boolean().nullish(),
        met: z.boolean(),
        evidence: z.union([Label, z.array(Label)]).nullish(),
      }),
    )
    .default([]),
  blocked: z.enum(["impossible", "needs_user"]).nullish(),
  // Last in the answer and required, so one cut off before its end is no answer.
  reason: z.string().nullable(),
});
type Answer = z.infer<typeof AnswerSchema>;

export interface GoalVerdict {
  verdict: "met" | "not_met" | "impossible" | "needs_user";
  /** What is missing or blocks the goal, in the judge's words. */
  reason: string;
  /** The judge called every criterion met, and one has nothing valid that shows it. */
  unproven?: boolean;
  /** The criteria as this check leaves them; null while the condition is not cut. */
  criteria: GoalCriterion[] | null;
}

type GoalJudgeDeps = Pick<ExecutorDeps, "prisma" | "runtime" | "secretStore"> & {
  resolveModel: (scope: {
    userId: string;
    spaceId: string;
    botId?: string;
  }) => Promise<AgentRunRequest["model"]>;
};

/**
 * Asks the bot's own model, with no tools, which of the goal's criteria are met now that `runId`
 * ended, and derives from that whether the goal is. Throws when the model fails or its answer
 * cannot be read whole: such an answer is never taken as "met". Undefined when the goal's
 * spending limit leaves no room to ask.
 */
export async function judgeGoal(
  deps: GoalJudgeDeps,
  goal: GoalRow,
  runId: string,
  options: { checkPassed: boolean },
): Promise<GoalVerdict | undefined> {
  const transcript = await goalTranscript(deps.prisma, goal, options.checkPassed);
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
        prompt: goalJudgePrompt({
          ...transcript,
          condition: goal.condition,
          criteria:
            transcript.criteria?.map(({ criterion, labels }) => ({ ...criterion, labels })) ?? null,
          ...(options.checkPassed && goal.verifyCommand ? { passedCheck: goal.verifyCommand } : {}),
        }),
        instructions: goalJudgeInstructions(transcript.criteria !== null),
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
  const parsed = parseModelJson(answer, AnswerSchema);
  if (!parsed || (parsed.criteria.length === 0 && !parsed.blocked))
    throw new Error("The goal check returned no verdict");
  return verdictOf(goal.condition, transcript, parsed);
}

/** The judge only says what it found; whether the goal is met follows from that here. */
function verdictOf(condition: string, transcript: GoalTranscript, answer: Answer): GoalVerdict {
  const answers = answer.criteria.map(({ starts, number, in_chat, met, evidence }) => ({
    starts,
    place: number - 1,
    inChat: in_chat === true,
    met,
    evidence: [...new Set([evidence ?? []].flat().map(labelOf))].flatMap(
      (label) => transcript.refs.get(label) ?? [],
    ),
  }));
  const before = transcript.criteria?.map(({ criterion }) => criterion) ?? null;
  // Blocked, with nothing said of the criteria: they stand as they were.
  if (answers.length === 0)
    return { verdict: answer.blocked ?? "not_met", reason: noteOf(answer), criteria: before };
  const criteria = before ? settleCriteria(before, answers) : cutCriteria(condition, answers);
  if (criteria.every((criterion) => criterion.met)) return { verdict: "met", reason: "", criteria };
  const missing = answer.blocked || answers.some((item) => !item.met);
  const answered = (place: number) => !before || answers.some((item) => item.place === place);
  return {
    verdict: answer.blocked ?? "not_met",
    // With every criterion called met, the reason says so too and would mislead the next turn.
    reason: missing ? noteOf(answer) : "",
    unproven: !missing && criteria.every((_, place) => answered(place)),
    criteria,
  };
}

const noteOf = ({ reason }: Answer) => sliceGraphemes((reason ?? "").trim(), GOAL_NOTE_MAX_LENGTH);

/** A label as the transcript wrote it, whichever way the judge copied it: 4, "4" or "[4]". */
const labelOf = (written: string | number) => String(written).replace(/[[\]\s]/g, "");
