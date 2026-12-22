import { randomUUID } from "node:crypto";
import type { ModelCallObserver, RunSpendLimit } from "@rakazo/adapter-kit";
import { DecisionProviderError } from "@rakazo/adapter-kit";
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
export const MIN_CHAT_CONFIDENCE = 0.75;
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
  spendLimit?: RunSpendLimit;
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

/** One pick of a decision model, or "unsure" below the confidence floor. */
type Picked = { choice: string; confidence: number } | "unsure";

/**
 * One checker as it can be asked. A chat model replies with JSON (undefined when it failed or the
 * reply is none); a decision model only picks, for each question, one of the choices given.
 */
export type CheckModel =
  | {
      kind: "chat";
      name: string;
      json: (ask: { instructions: string; prompt: string }) => Promise<unknown>;
    }
  | {
      kind: "choices";
      pick: (
        state: Record<string, unknown>,
        questions: Record<string, { instructions: string; criteria: Record<string, string> }>,
      ) => Promise<{ name: string; picks: Record<string, Picked> }>;
    };

/**
 * Asks the check model one narrow question about the run. Never throws: no model, an outage, a
 * timeout, an unreadable or unsure answer and a cancelled run are all `unknown`.
 */
export async function askCheck<Choice extends string>(
  ctx: CheckRun,
  ask: CheckQuestion<Choice>,
): Promise<CheckAnswer<Choice>> {
  const reply = await withCheckModel(ctx, async (model): Promise<Reply | undefined> => {
    // Redact before clipping, so a cut cannot leave part of a secret behind.
    const question = clipEvidence(redactSecrets(ask.question, ctx.secrets), MAX_QUESTION_CHARS);
    const evidence = clipEvidence(
      redactSecrets(ask.evidence, ctx.secrets),
      MAX_CHECK_EVIDENCE_CHARS,
    );
    if (model.kind === "chat") {
      const answer = ChatAnswer.safeParse(
        await model.json({
          instructions: checkInstructions(),
          prompt: checkPrompt({ question, choices: ask.choices, evidence }),
        }),
      );
      if (!answer.success || !Object.hasOwn(ask.choices, answer.data.choice)) return undefined;
      if (answer.data.confidence < MIN_CHAT_CONFIDENCE) return "unsure";
      return { ...answer.data, model: model.name };
    }
    const { name, picks } = await model.pick(
      { evidence },
      {
        answer: { instructions: checkDecisionInstructions(question), criteria: ask.choices },
      },
    );
    const { answer } = picks;
    return answer === undefined || answer === "unsure" ? "unsure" : { ...answer, model: name };
  });
  if (reply === undefined || reply === "unsure") return { status: "unknown" };
  return { status: "answered", ...reply, choice: reply.choice as Choice };
}

/** What one checker said when it could answer: an answer it is sure enough of, or that it is not. */
type Reply = { choice: string; confidence: number; model: string } | "unsure";

const ChatAnswer = z.object({ choice: z.string(), confidence: z.number().min(0).max(1) });

/**
 * Puts something to the member's check model, then to each backup while `ask` throws or returns
 * undefined, which mean the checker could not answer. Never throws: undefined when none could, no
 * model is set or the run was cancelled. The deadline is each checker's own.
 */
export async function withCheckModel<Answer>(
  ctx: CheckRun,
  ask: (model: CheckModel) => Promise<Answer | undefined>,
): Promise<Answer | undefined> {
  const { deps, runId, spendLimit } = ctx;
  const { userId, spaceId } = ctx.run;
  const { signal } = ctx.context;
  try {
    if (signal.aborted) return undefined;
    const role = await effectiveCheckModel(
      deps,
      { userId, spaceId },
      { includedApproval: await modelCreditBillingEnabled(deps) },
    );
    const primary = role.primary ? checkerFromChoice(role.primary) : null;
    if (role.reviewerBlocked || (!primary && !role.backups.length)) return undefined;
    const included = await bestEffort("check.included_checker", includedAutoReviewChecker(deps));
    const scope = {
      runId,
      spaceId,
      userId,
      botId: ctx.bot.id,
      threadId: ctx.thread.id,
      operationId: `check:${runId}:${randomUUID()}`,
      // A check is a help to the run, so one that does not fit is left out and ends nothing.
      spendLimit: spendLimit && {
        observer: (inner?: ModelCallObserver) => spendLimit.observer(inner, { skippable: true }),
      },
    };
    let answer: Answer | undefined;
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
        if (connection.kind !== "scripted")
          answer = await ask(checkModel(ctx, scope.operationId, connection));
        // Only a checker that could not answer hands over to a backup.
        return {
          decision: answer === undefined ? "error" : "pass",
          model: `${checker.provider}/${checker.model}`,
        };
      },
      signal,
    );
    return signal.aborted ? undefined : answer;
  } catch (error) {
    // Only the error's name: messages can carry credentials or the evidence.
    getLogger().warn("check.failed", {
      "error.name": error instanceof Error ? error.name : typeof error,
    });
    return undefined;
  }
}

function checkModel(ctx: CheckRun, operationId: string, connection: CheckerConnection): CheckModel {
  const signal = deadlineSignal(autoReviewTimeoutMs(), ctx.context.signal);
  if (connection.kind === "llm") {
    const { provider, model } = connection.llm.checker;
    return {
      kind: "chat",
      name: `${provider}/${model}`,
      json: async (ask) => {
        const { text, failure } = await runCheckerTurn({
          ...connection.llm,
          ...ask,
          label: "check",
          secrets: ctx.secrets,
          allowSilentEmpty: true,
          signal,
        });
        return failure || signal.aborted ? undefined : readStrictJsonObject(text);
      },
    };
  }
  const decision = connection.kind === "decision" ? connection : jevDecision(connection);
  return {
    kind: "choices",
    pick: async (state, questions) => {
      const result = await decision.provider.decide(
        {
          model: decision.model,
          state,
          questions: Object.fromEntries(
            Object.entries(questions).map(([id, ask]) => [id, { type: "choice", ...ask }]),
          ),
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
      const picks: Record<string, Picked> = {};
      const floor = autoReviewMinConfidence();
      for (const [id, { criteria }] of Object.entries(questions)) {
        const answer = result.answers[id];
        if (!answer || !Object.hasOwn(criteria, answer.choice))
          throw new DecisionProviderError("invalid_response");
        const options = Object.keys(criteria).length;
        const confidence = answerProbability(decision.calibration, answer, options);
        picks[id] =
          confidence === undefined ||
          !clearsConfidenceFloor(decision.calibration, answer, options, floor)
            ? "unsure"
            : { choice: answer.choice, confidence };
      }
      return { name: `${decision.providerId}/${result.model}`, picks };
    },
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

/** Keeps the start and end of a text that is too long, with a mark where the rest was. */
export function clipEvidence(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor((max - CHECK_EVIDENCE_CUT.length) / 2);
  return `${text.slice(0, half)}${CHECK_EVIDENCE_CUT}${text.slice(-half)}`;
}
