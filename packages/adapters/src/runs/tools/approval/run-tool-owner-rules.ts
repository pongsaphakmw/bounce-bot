import type { AutoReviewOwnerRules } from "@rakazo/adapter-kit";
import type { ApprovalMode, planActionGate } from "@rakazo/core";
import { actsOutsideUnasked, redactSecrets } from "@rakazo/core";
import type { RunOwnerRule } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { localDateTime } from "../../assembly/current-time.prompt.js";
import type { RunContext } from "../../assembly/run-context.js";

/**
 * The person's own rules one call is checked against. `only` when the call would run without
 * asking, so the rules are all the reviewer judges; otherwise they join the review it gets anyway.
 */
export type CallOwnerRules = { saved: RunOwnerRule[]; only: boolean };

/** On an effect: the reviewer found the call breaks a rule, whose id is the stored reason. */
export const RULE_REVIEW_DECISION = "rule";

/**
 * Rules only ever add a question, so a call that asks or is blocked already needs none. In Never
 * ask nothing asks: there the bot reads its rules in the prompt and keeps to them itself.
 */
export async function ownerRulesForCall(
  ctx: RunContext,
  call: {
    name: string;
    args: Record<string, unknown>;
    mode: ApprovalMode;
    plan: ReturnType<typeof planActionGate>;
    /** It would have asked without an Always allow rule or "Allow for this task". */
    consequential: boolean;
    /** The person approved this very call, so there is nothing left to ask. */
    approved: boolean;
  },
): Promise<CallOwnerRules | undefined> {
  const { plan } = call;
  if (call.mode === "never" || (plan !== "judge" && plan !== "allow")) return undefined;
  if (
    plan === "allow" &&
    (call.approved || !(call.consequential || actsOutsideUnasked(call.name, call.args)))
  )
    return undefined;
  const saved = await ctx.trust.loadOwnerRules();
  return saved.length ? { saved, only: plan === "allow" } : undefined;
}

/** The rules as the reviewer reads them. */
export async function reviewedOwnerRules(
  ctx: RunContext,
  { saved, only }: CallOwnerRules,
): Promise<AutoReviewOwnerRules> {
  // A rule can be about a time of day, which only means something on the person's own clock.
  const user = await bestEffort(
    "owner_rules.time_zone",
    ctx.deps.prisma.user.findUnique({
      where: { id: ctx.run.userId },
      select: { timezone: true },
    }),
  );
  const localTime = user?.timezone && localDateTime(ctx.deps.now?.() ?? new Date(), user.timezone);
  return {
    rules: saved.map(({ rule }) => redactSecrets(rule, ctx.secrets)),
    ...(only ? { only } : {}),
    ...(localTime ? { localTime } : {}),
  };
}

/**
 * Whether this chat may show a rule's words. A rule saved in a private chat is not repeated where
 * others read, and nothing the person saved is repeated in a chat app's channel.
 */
export function showsOwnerRule(ctx: RunContext, rule: RunOwnerRule): boolean {
  return (
    !ctx.source.messagingChannelRun && (!rule.fromPrivateChat || Boolean(ctx.privateMemberUserId))
  );
}

/** What a page action presses, by the names the page last gave its elements: refs alone say nothing. */
export function withPageElementNames(
  args: Record<string, unknown>,
  elements: ReadonlyMap<string, string> | undefined,
  secrets: string[],
): Record<string, unknown> {
  if (!elements?.size || !Array.isArray(args.actions)) return args;
  return {
    ...args,
    actions: args.actions.map((step: unknown) => {
      const element =
        step && typeof step === "object" && "ref" in step && typeof step.ref === "string"
          ? elements.get(step.ref)
          : undefined;
      return element ? { ...(step as object), element: redactSecrets(element, secrets) } : step;
    }),
  };
}
