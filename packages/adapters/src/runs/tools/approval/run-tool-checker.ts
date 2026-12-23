import type { AutoReviewChecker } from "../../../approvals/auto-review.js";
import {
  isAutoReviewCheckerConfigured,
  resolveAutoReviewChecker,
} from "../../../approvals/auto-review.js";
import { checkerFromChoice } from "../../../approvals/auto-review-backups.js";
import { findConnectedModelCredential } from "../../../models/model-selection.js";
import type { RunContext, RunTrust } from "../../assembly/run-context.js";
import type { ExecutorDeps } from "../../executor/executor-deps.js";

/** The approval model a call can be checked with. */
export type CallChecker = {
  injectedReview: ExecutorDeps["autoReview"];
  checker: AutoReviewChecker | null | undefined;
  reviewSettings: Awaited<ReturnType<RunTrust["loadApprovalModel"]>> | null;
  memberChecker: boolean;
  /** One is set up: a call sent to it is judged, or fails closed. */
  configured: boolean;
};

export async function loadCallChecker(ctx: RunContext): Promise<CallChecker> {
  const { deps, run } = ctx;
  const injectedReview = deps.autoReview;
  const reviewSettings = injectedReview ? null : await ctx.trust.loadApprovalModel();
  const memberChecker = reviewSettings?.primarySource === "member";
  const checker = reviewSettings
    ? reviewSettings.primary
      ? checkerFromChoice(reviewSettings.primary)
      : null
    : resolveAutoReviewChecker();
  const configured =
    Boolean(injectedReview) ||
    memberChecker ||
    Boolean(reviewSettings?.backups.length) ||
    (checker
      ? isAutoReviewCheckerConfigured({ checker }) ||
        Boolean(
          await findConnectedModelCredential(
            deps.prisma,
            deps.secretStore,
            { userId: run.userId, spaceId: run.spaceId },
            checker.provider,
          ),
        )
      : false);
  return { injectedReview, checker, reviewSettings, memberChecker, configured };
}
