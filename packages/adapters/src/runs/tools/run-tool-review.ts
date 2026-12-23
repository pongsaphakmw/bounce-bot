import type { AdapterContext, AutoReviewRequest } from "@rakazo/adapter-kit";
import type { connectorKindFromToolName, resolveActionApprovalForTools } from "@rakazo/core";
import {
  applyJudgeDecision,
  BACKGROUND_HELPER_TRIGGER,
  containsMeetingTranscript,
  HELPER_RESULT_TRIGGER,
  lastingWriteKind,
  redactSecrets,
} from "@rakazo/core";
import type { RunOwnerRule } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import {
  ownComputerReviewArgs,
  redactToolArgsForReview,
  TOO_LONG_TO_REVIEW,
} from "../../approvals/auto-review.js";
import type { AutoReviewCandidate } from "../../approvals/auto-review-backups.js";
import { checkerCandidates, reviewWithBackups } from "../../approvals/auto-review-backups.js";
import { changedTextReviewArgs } from "../../approvals/changed-text-review-args.js";
import {
  RULE_MAY_BREAK_REASON,
  RULES_UNCHECKED_REASON,
} from "../../approvals/owner-rule-reasons.js";
import { SpendLimitReachedError } from "../../billing/run-spend-limit.js";
import type { RunContext } from "../assembly/run-context.js";
import { autoReviewCheckerProvider, includedAutoReviewChecker } from "../turn/run-auto-review.js";
import type { CallChecker } from "./approval/run-tool-checker.js";
import type { CallOwnerRules } from "./approval/run-tool-owner-rules.js";
import {
  RULE_REVIEW_DECISION,
  reviewedOwnerRules,
  showsOwnerRule,
  withPageElementNames,
} from "./approval/run-tool-owner-rules.js";
import { reviewOwnerContext, routinePromptsForReview } from "./run-review-context.js";
import { auditToolCall } from "./run-tool-audit.js";
import type { AppliedEffect } from "./run-tool-gate.js";

/** A gated call the approval model is about to judge, with what decides how it is judged. */
export type ToolReview = {
  name: string;
  args: Record<string, unknown>;
  routinePrompt?: string;
  connectorKind: ReturnType<typeof connectorKindFromToolName>;
  /** A URL to a site the run was not given, judged on its own against the owner's words. */
  newSiteUrl: string | undefined;
  savedContextWrite: boolean;
  ownComputerAction: boolean;
  /** The page a page action types into, as the gate judged it; none when it may have changed. */
  pageUrl: string | undefined;
  matchingRules: ReturnType<typeof resolveActionApprovalForTools>["matchingRules"];
  gated: boolean;
  applied: AppliedEffect | undefined;
  /** The person's own rules the call is checked against, when they have any. */
  ownerRules: CallOwnerRules | undefined;
  checking: CallChecker;
};

/** Runs whose task is the product's own prompt: a new bot's intro, and the wrap-up after a call. */
const PRODUCT_PROMPT_TRIGGERS = new Set(["created", "call_end"]);

type ToolReviewVerdict = {
  reason: string | undefined;
  decision: "ask" | "allow";
  /**
   * The checker itself judged the call and said ask. A checker that could not run, could not read
   * the call, or never ran on it also decides "ask", but says nothing about the action.
   */
  checkerAsked?: boolean;
  /** The person's rule the call breaks. */
  brokenRule?: RunOwnerRule;
};

/**
 * Run the configured reviewer (and its backups) on a call and store its verdict on the
 * effect. Returns nothing when there is no reviewer or the run was cancelled.
 */
export async function reviewToolCall(
  ctx: RunContext,
  review: ToolReview,
): Promise<ToolReviewVerdict | undefined> {
  const { deps, run, runId, bot, thread, context } = ctx;
  const { name, args, connectorKind, newSiteUrl, applied, ownerRules } = review;
  const { injectedReview, checker, reviewSettings, memberChecker } = review.checking;
  if (!injectedReview && !checker && !reviewSettings?.backups.length) return;
  const rulesOnly = ownerRules?.only === true;
  // A call held to the person's rules asks when nobody could check them, as any reviewed call does.
  const gated = review.gated || rulesOnly;
  try {
    const delegated =
      run.trigger === BACKGROUND_HELPER_TRIGGER || run.trigger === HELPER_RESULT_TRIGGER;
    // A follow-up's task is a fixed "continue" prompt; the owner's latest words are its message.
    const continuation = run.trigger === "follow_up" || run.trigger === "messaging";
    const userTask = delegated
      ? await ctx.trust.loadOwnerWords()
      : (continuation && (await ctx.trust.loadOwnerWords()).trim()) || ctx.task.prompt;
    // Older helpers and deleted origins cannot establish authorization from their brief.
    if (delegated && !rulesOnly && !userTask.trim()) return { decision: "ask", reason: undefined };
    const botDescription = redactSecrets(`${bot.name}\n${bot.description}`, ctx.secrets);
    // A webhook or meeting can carry someone else's instructions. Only the owner's words can authorize a call.
    const outsideRun = run.trigger === "webhook" || containsMeetingTranscript(ctx.task.prompt);
    const ownerWords = outsideRun ? await ctx.trust.loadOwnerWords() : "";
    if (outsideRun && !rulesOnly && !ownerWords.trim())
      return { reason: undefined, decision: "ask" };
    // A new site, a write that outlives the run (a memory or skill save, a routine, the bot's own
    // instructions), or an action on the bot's own computer after outside content, is judged on the
    // owner's own words only: the task prompt of a webhook or bot-started run carries text someone
    // else wrote, which must not authorize a write that later runs with the owner's trust. A new
    // bot's intro and a call's wrap-up keep their task, the product's own prompt, which no one else
    // wrote and which the owner's words do not reach. A check of the owner's rules reads no one
    // else's words either.
    const ownerWordsOnly =
      rulesOnly ||
      Boolean(newSiteUrl) ||
      review.ownComputerAction ||
      (!PRODUCT_PROMPT_TRIGGERS.has(run.trigger) &&
        Boolean(
          lastingWriteKind({ toolName: name, args, savedContextWrite: review.savedContextWrite }),
        ));
    const redacted = redactToolArgsForReview(args, ctx.secrets);
    // Targets come from the whole call: an edit's changes list addresses it removes or keeps too.
    const targetArgs = newSiteUrl
      ? { url: redactSecrets(newSiteUrl, ctx.secrets) }
      : review.ownComputerAction || rulesOnly
        ? ownComputerReviewArgs(
            name,
            redacted,
            review.pageUrl && redactSecrets(review.pageUrl, ctx.secrets),
          )
        : redacted;
    const routine =
      targetArgs === redacted
        ? await routinePromptsForReview(ctx, name, args, review.routinePrompt)
        : {};
    const shownArgs =
      targetArgs === redacted
        ? changedTextReviewArgs(name, redacted, routine.current, routine.edited)
        : targetArgs;
    const reviewArgs =
      ownerRules && name === "browser_act"
        ? withPageElementNames(shownArgs, ctx.state.pageElements, ctx.secrets)
        : shownArgs;
    const reviewRequest: AutoReviewRequest = {
      toolName: name,
      connectorKind,
      args: reviewArgs,
      userTask: redactSecrets(
        outsideRun ? ownerWords : ownerWordsOnly ? await ctx.trust.loadOwnerWords() : userTask,
        ctx.secrets,
      ),
      botDescription,
      matchingRules: review.matchingRules,
      ...(newSiteUrl ? { newSite: true } : {}),
      ...(review.savedContextWrite ? { savedContextWrite: true } : {}),
      ...(review.ownComputerAction ? { ownComputerAction: true } : {}),
      ...(rulesOnly
        ? {}
        : await reviewOwnerContext(ctx, targetArgs, !newSiteUrl && !review.savedContextWrite)),
      ...(ownerRules ? { ownerRules: await reviewedOwnerRules(ctx, ownerRules) } : {}),
    };
    // The usage names the reviewed action, so a run's reviews are counted and priced one by one.
    const operationId = applied
      ? `auto-review:${runId}:${applied.effect.id}`
      : `auto-review:${runId}`;
    const reviewContext: AdapterContext = {
      operationId,
      traceId: `auto-review:${runId}`,
      spaceId: run.spaceId,
      userId: run.userId,
      botId: bot.id,
      runId,
      signal: context.signal,
    };
    const checkerProvider = (candidate: AutoReviewCandidate) =>
      autoReviewCheckerProvider(
        deps,
        {
          runId,
          spaceId: run.spaceId,
          userId: run.userId,
          botId: bot.id,
          threadId: thread.id,
          operationId,
          spendLimit: ctx.spendLimit,
        },
        {
          injectedReview,
          memberChecker: candidate.role !== "default",
          registerSecrets: (values) => ctx.secrets.push(...values),
        },
        candidate,
      );
    // The fallback is extra: failing to look it up must not keep the chosen checkers from running.
    const included = injectedReview
      ? null
      : await bestEffort("auto_review.included_checker", includedAutoReviewChecker(deps));
    const judge = await reviewWithBackups(
      checkerCandidates({
        primary: checker ?? (injectedReview ? { provider: "injected", model: "injected" } : null),
        memberPrimary: Boolean(checker) && memberChecker,
        backups: reviewSettings?.backups ?? [],
        included,
      }),
      async (checker) => {
        const provider = await checkerProvider(checker);
        return provider.review(reviewRequest, reviewContext);
      },
      context.signal,
    );
    if (context.signal.aborted) return;
    if (judge.decision === "error" && ctx.spendLimit?.reached) throw new SpendLimitReachedError();
    const checkerAsked = judge.decision === "ask" && judge.reason !== TOO_LONG_TO_REVIEW;
    const brokenRule = checkerAsked && ownerRules && ruleBroken(ownerRules, judge.brokenRule);
    const reason = ownerRules
      ? ruleReviewReason(ctx, ownerRules, judge, checkerAsked)
      : judge.reason;
    const verdict = {
      reason: brokenRule ? undefined : reason,
      decision: applyJudgeDecision({ decision: judge.decision, consequential: gated }),
      checkerAsked,
      ...(brokenRule ? { brokenRule } : {}),
    };
    if (applied) {
      await deps.prisma.externalEffect.update({
        where: { id: applied.effect.id },
        data: {
          reviewDecision: brokenRule ? RULE_REVIEW_DECISION : judge.decision,
          // Effects are not encrypted as rules are, so only the rule's id is kept here.
          reviewReason: brokenRule ? brokenRule.id : reason,
          reviewModel: judge.model,
        },
      });
    }
    await auditAutoReview(ctx, name, applied, judge.decision, judge.model);
    return verdict;
  } catch (error) {
    // Cancellation must not write a review the next attempt would reuse.
    if (context.signal.aborted) return;
    // The run is ending: the call is not made, and nobody is asked to approve it.
    if (error instanceof SpendLimitReachedError) {
      if (applied)
        await deps.prisma.externalEffect.updateMany({
          where: { id: applied.effect.id, status: "intended" },
          data: { status: "denied", result: { error: error.message } },
        });
      throw error;
    }
    // Auth/refresh failures must fail closed like a checker error, not fail the run.
    const reviewReason = rulesOnly ? RULES_UNCHECKED_REASON : "Checker could not authenticate.";
    const verdict = {
      reason: reviewReason,
      decision: applyJudgeDecision({ decision: "error", consequential: gated }),
    };
    const reviewModel = checker
      ? `${checker.provider}/${checker.model}`
      : (injectedReview?.describe().id ?? "auto-review");
    if (applied) {
      await deps.prisma.externalEffect.update({
        where: { id: applied.effect.id },
        data: { reviewDecision: "error", reviewReason, reviewModel },
      });
    }
    await auditAutoReview(ctx, name, applied, "error", reviewModel);
    return verdict;
  }
}

/** The rule an ask names. One that names none can only mean a lone rule nothing else was judged on. */
function ruleBroken(
  { saved, only }: CallOwnerRules,
  number: number | undefined,
): RunOwnerRule | undefined {
  if (number !== undefined) return saved[number - 1];
  return only && saved.length === 1 ? saved[0] : undefined;
}

/** What the card says when no single rule is named. */
function ruleReviewReason(
  ctx: RunContext,
  { saved, only }: CallOwnerRules,
  judge: { decision: string; reason?: string },
  checkerAsked: boolean,
): string | undefined {
  if (only) {
    if (judge.decision === "pass") return undefined;
    return checkerAsked ? RULE_MAY_BREAK_REASON : RULES_UNCHECKED_REASON;
  }
  // The reviewer read every rule, so its own words could repeat one this chat must not show.
  return saved.every((rule) => showsOwnerRule(ctx, rule)) || !checkerAsked
    ? judge.reason
    : undefined;
}

function auditAutoReview(
  ctx: RunContext,
  tool: string,
  applied: AppliedEffect | undefined,
  decision: string,
  model: string | undefined,
): Promise<void> {
  return auditToolCall(
    ctx,
    tool,
    decision === "error" ? "failure" : "success",
    { effectId: applied?.effect.id, decision },
    { action: "approval.auto_reviewed", actor: { type: "system", label: model } },
  );
}
