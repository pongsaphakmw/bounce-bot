import { randomUUID } from "node:crypto";
import { deadlineSignal, redactSecrets } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import { z } from "zod";
import {
  autoReviewMinConfidence,
  autoReviewTimeoutMs,
  DEFAULT_JEV_MODEL,
  readStrictJsonObject,
  runCheckerTurn,
  typesafeApiKey,
} from "../../approvals/auto-review.js";
import {
  checkerCandidates,
  checkerFromChoice,
  reviewWithBackups,
} from "../../approvals/auto-review-backups.js";
import { answerProbability, clearsConfidenceFloor } from "../../approvals/decision-models.js";
import { HttpDecisionProvider } from "../../approvals/http-decisions.js";
import { effectiveCheckModel } from "../../models/model-roles.js";
import { typesafeDecisionModel } from "../../providers/decision/typesafe/decision-model.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import type { CheckerConnection } from "./run-auto-review.js";
import { includedAutoReviewChecker, resolveCheckerConnection } from "./run-auto-review.js";
import {
  CHECK_EVIDENCE_CUT,
  checkDecisionInstructions,
  checkInstructions,
  checkPrompt,
} from "./run-check.prompt.js";
import { modelCreditBillingEnabled } from "./run-model.js";

/** A chat model reports its own confidence; a decision model has a calibrated floor instead. */
const MIN_CHAT_CONFIDENCE = 0.75;
const MAX_QUESTION_CHARS = 1_000;
export const MAX_CHECK_EVIDENCE_CHARS = 8_000;

/** The parts of a run a check needs; a `RunContext` is one. */
type CheckRun = {
  deps: ExecutorDeps;
  run: { userId: string; spaceId: string };
  runId: string;
  bot: { id: string };
  thread: { id: string };
  /** The run's secret values, removed from what is sent. Keys the check loads are added. */
  secrets: string[];
  context: { signal: AbortSignal };
};

type CheckQuestion<Choice extends string> = {
  question: string;
  /** Each fixed answer and what it means. At least two. */
  choices: Record<Choice, string>;
  /** What the answer must come from. Treated as untrusted; long text keeps its start and end. */
  evidence: string;
};

type CheckAnswer<Choice extends string> =
  /** `confidence` is how likely the choice is right, from 0 to 1. */
  { status: "answered"; choice: Choice; confidence: number; model: string } | { status: "unknown" };

/** What one checker said: an answer it is sure enough of, unsure, or nothing usable. */
type Reply = { choice: string; confidence: number; model: string } | "unsure" | "unavailable";

/**
 * Asks the check model one narrow question about the run. Never throws: no model, an outage, a
 * timeout, an unreadable or unsure answer and a cancelled run are all `unknown`.
 */
export async function askCheck<Choice extends string>(
  ctx: CheckRun,
  ask: CheckQuestion<Choice>,
): Promise<CheckAnswer<Choice>> {
  const unknown = { status: "unknown" } as const;
  const { deps, runId } = ctx;
  const { userId, spaceId } = ctx.run;
  const { signal } = ctx.context;
  try {
    if (signal.aborted) return unknown;
    const role = await effectiveCheckModel(
      deps,
      { userId, spaceId },
      { includedApproval: await modelCreditBillingEnabled(deps) },
    );
    const primary = role.primary ? checkerFromChoice(role.primary) : null;
    if (role.reviewerBlocked || (!primary && !role.backups.length)) return unknown;
    const included = await bestEffort("check.included_checker", includedAutoReviewChecker(deps));
    const scope = {
      runId,
      spaceId,
      userId,
      botId: ctx.bot.id,
      threadId: ctx.thread.id,
      operationId: `check:${runId}:${randomUUID()}`,
    };
    let answer: CheckAnswer<Choice> = unknown;
    await reviewWithBackups(
      checkerCandidates({
        primary,
        memberPrimary: role.primarySource === "member",
        backups: role.backups,
        included,
      }),
      async (checker) => {
        const connection = await resolveCheckerConnection(
          deps,
          scope,
          {
            memberChecker: checker.role !== "default",
            registerSecrets: (values) => ctx.secrets.push(...values),
          },
          checker,
        );
        const reply = await askConnection(ctx, scope.operationId, connection, ask);
        const model = `${checker.provider}/${checker.model}`;
        // Only a checker that could not answer hands over to a backup; an unsure one is final.
        if (reply === "unavailable") return { decision: "error", model };
        if (reply !== "unsure")
          answer = { status: "answered", ...reply, choice: reply.choice as Choice };
        return { decision: "pass", model };
      },
      signal,
    );
    return signal.aborted ? unknown : answer;
  } catch (error) {
    // Only the error's name: messages can carry credentials or the evidence.
    getLogger().warn("check.failed", {
      "error.name": error instanceof Error ? error.name : typeof error,
    });
    return unknown;
  }
}

const ChatAnswer = z.object({ choice: z.string(), confidence: z.number().min(0).max(1) });

async function askConnection(
  ctx: CheckRun,
  operationId: string,
  connection: CheckerConnection,
  ask: CheckQuestion<string>,
): Promise<Reply> {
  if (connection.kind === "scripted") return "unavailable";
  const signal = deadlineSignal(autoReviewTimeoutMs(), ctx.context.signal);
  // Redact before clipping, so a cut cannot leave part of a secret behind.
  const question = clip(redactSecrets(ask.question, ctx.secrets), MAX_QUESTION_CHARS);
  const evidence = clip(redactSecrets(ask.evidence, ctx.secrets), MAX_CHECK_EVIDENCE_CHARS);

  if (connection.kind === "llm") {
    const { text, failure } = await runCheckerTurn({
      ...connection.llm,
      label: "check",
      prompt: checkPrompt({ question, choices: ask.choices, evidence }),
      instructions: checkInstructions(),
      secrets: ctx.secrets,
      allowSilentEmpty: true,
      signal,
    });
    const parsed = ChatAnswer.safeParse(readStrictJsonObject(text));
    if (failure || signal.aborted || !parsed.success) return "unavailable";
    const { choice, confidence } = parsed.data;
    if (!Object.hasOwn(ask.choices, choice)) return "unavailable";
    if (confidence < MIN_CHAT_CONFIDENCE) return "unsure";
    const { provider, model } = connection.llm.checker;
    return { choice, confidence, model: `${provider}/${model}` };
  }

  const decision = connection.kind === "decision" ? connection : jevDecision(connection);
  const result = await decision.provider.decide(
    {
      model: decision.model,
      state: { evidence },
      questions: {
        answer: {
          type: "choice",
          instructions: checkDecisionInstructions(question),
          criteria: ask.choices,
        },
      },
    },
    {
      operationId,
      traceId: operationId,
      spaceId: ctx.run.spaceId,
      userId: ctx.run.userId,
      botId: ctx.bot.id,
      runId: ctx.runId,
      signal,
    },
  );
  const answer = result.answers.answer;
  if (!answer || !Object.hasOwn(ask.choices, answer.choice)) return "unavailable";
  const options = Object.keys(ask.choices).length;
  const confidence = answerProbability(decision.calibration, answer, options);
  const floor = autoReviewMinConfidence();
  if (
    confidence === undefined ||
    !clearsConfidenceFloor(decision.calibration, answer, options, floor)
  )
    return "unsure";
  return {
    choice: answer.choice,
    confidence,
    model: `${decision.providerId}/${result.model}`,
  };
}

/** The deployment's TypeSafe configuration, asked directly as the decision model it is. */
function jevDecision(connection: Extract<CheckerConnection, { kind: "jev" | "scripted" }>) {
  return {
    provider: new HttpDecisionProvider("typesafe", {
      apiKey: typesafeApiKey() ?? "",
      callObserver: connection.callObserver,
      onUsage: connection.onUsage,
    }),
    providerId: "jev",
    model: process.env.RAKAZO_AUTO_REVIEW_MODEL?.trim() || DEFAULT_JEV_MODEL,
    calibration: typesafeDecisionModel.calibration,
  };
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor((max - CHECK_EVIDENCE_CUT.length) / 2);
  return `${text.slice(0, half)}${CHECK_EVIDENCE_CUT}${text.slice(-half)}`;
}
