import { randomUUID } from "node:crypto";
import type { AgentUsage, ModelCallObserver, RunSpendLimit } from "@rakazo/adapter-kit";
import type { PrismaClient, SpendDecision, SpendScope } from "@rakazo/db";
import {
  checkSpend,
  HOLDS_CHAT,
  holdSpend,
  runHoldsChat,
  settleHeldSpend,
  unpricedUsd,
} from "@rakazo/db";
import { CLOSING_REPLY_MAX_TOKENS } from "../runtime/pi/usage/pi-usage.js";

/** A model call or tool that was not started, because the run's spending limit is reached. */
export class SpendLimitReachedError extends Error {
  constructor() {
    super("Not run: this run reached its spending limit.");
    this.name = "SpendLimitReachedError";
  }
}

type SpendAttribution = {
  spaceId: string;
  userId: string;
  botId: string;
  /** The run the calls count toward. */
  parentRunId: string;
  runId?: string;
  operationId: string;
};

type BoundedCall = Parameters<ModelCallObserver["beforeCall"]>[0];

/** The most a call and a short reply after it can cost, in dollars or in tokens counted as such. */
function callBounds(call: BoundedCall) {
  if (call.billing !== "subscription" && call.maxCostUsd !== undefined)
    return {
      priced: true,
      most: call.maxCostUsd,
      shortReply: call.shortReplyCostUsd ?? call.maxCostUsd,
    };
  const { inputTokensEstimate: input, maxOutputTokens: output } = call;
  return {
    priced: false,
    // Nothing bounds the output of a call whose protocol cannot, so it counts as an unknown one.
    most:
      output === null
        ? Math.max(unpricedUsd(null), unpricedUsd(input))
        : unpricedUsd(input + output),
    shortReply: unpricedUsd(input + CLOSING_REPLY_MAX_TOKENS),
  };
}

/** What an ended call counts for when it has no cost; undefined keeps what was held for it. */
function endedUsd(usage: AgentUsage, call: { priced: boolean; shortReply: number }) {
  const counted = usage.countedTokens;
  if (call.priced)
    // The prompt was sent and little came back, so the bound of a short reply covers it.
    return counted && counted.outputTokens <= CLOSING_REPLY_MAX_TOKENS
      ? call.shortReply
      : undefined;
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = usage;
  const buckets = [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens];
  const tokens =
    Math.max(
      usage.totalTokens ?? 0,
      buckets.reduce<number>((sum, bucket) => sum + (bucket ?? 0), 0),
    ) || (counted ? counted.inputTokens + counted.outputTokens : 0);
  if (tokens > 0) return unpricedUsd(tokens);
  // A call the provider refused is free under a subscription too.
  return usage.costUsd === 0 ? 0 : undefined;
}

/** Counts every model call against `scopes`, and stops for good at the first one that is reached. */
function createSpendLimit(
  prisma: PrismaClient,
  scopes: SpendScope[],
  attribution: SpendAttribution,
): RunSpendLimit {
  let reached: RunSpendLimit["reached"];
  let closing = false;
  let unpriced = false;
  /** What the closing reply needs, from the last answer: approval checks have a smaller context. */
  let closingReplyUsd: number | undefined;
  const note = (decision: SpendDecision) => {
    unpriced ||= decision.unpriced;
    if (decision.reached)
      reached ??= decision.reached.kind === "goal" ? "goal_spend_limit" : "spend_limit";
    return Boolean(decision.reached);
  };
  return {
    observer(inner, { skippable = false } = {}) {
      const held = new Map<
        string,
        { reservation: string | undefined; priced: boolean; shortReply: number }
      >();
      return {
        async beforeCall(call) {
          if (reached && (skippable || !closing)) throw new SpendLimitReachedError();
          const callId = call.callId ?? randomUUID();
          const { priced, most, shortReply } = callBounds(call);
          unpriced ||= !priced;
          if (call.operationKind !== "setup") closingReplyUsd = shortReply;
          const decision = await holdSpend(
            prisma,
            scopes,
            {
              ...attribution,
              callId,
              provider: call.provider,
              model: call.modelId,
              operationKind: call.operationKind,
              billing: call.billing,
              heldUsd: most,
            },
            closing ? 0 : (closingReplyUsd ?? shortReply),
          );
          if (skippable ? decision.reached : note(decision)) throw new SpendLimitReachedError();
          try {
            const reservation = await inner?.beforeCall({ ...call, callId });
            held.set(callId, { reservation, priced, shortReply });
          } catch (error) {
            await settleHeldSpend(prisma, callId, null);
            throw error;
          }
          return callId;
        },
        async onRequestId(callId, providerRequestId) {
          const reservation = held.get(callId)?.reservation;
          if (reservation) await inner?.onRequestId?.(reservation, providerRequestId);
        },
        async afterCall(callId, usage) {
          const call = held.get(callId);
          if (!call) return undefined;
          held.delete(callId);
          const receipt =
            (call.reservation && (await inner?.afterCall(call.reservation, usage))) || undefined;
          // Settled before the next call is decided, so that one sees the cost, not the hold.
          const final = receipt ?? usage;
          await settleHeldSpend(prisma, callId, final, final ? endedUsd(final, call) : undefined);
          return receipt;
        },
      };
    },
    get reached() {
      return reached;
    },
    get closing() {
      return closing;
    },
    get unpriced() {
      return unpriced;
    },
    close() {
      closing = true;
    },
    async check() {
      return Boolean(reached) || note(await checkSpend(prisma, scopes, 0));
    },
  };
}

type LimitedRun = {
  id: string;
  spaceId: string;
  botId: string;
  userId: string;
  trigger: string;
  limitedGoalId: string | null;
  routineId: string | null;
  routine?: { inChat: boolean; runLimitCents: number | null } | null;
};

/**
 * The spending limits a run works under, or undefined when none is set, which takes no query. A
 * helper counts toward the run that started it, under that run's limits.
 */
export async function loadRunSpendLimit(
  prisma: PrismaClient,
  run: LimitedRun,
  parts: {
    bot: { runLimitCents: number | null };
    /** The run that started this helper, or null for a run of its own. */
    origin: Omit<LimitedRun, "routine"> | null;
    /** The chat the work belongs to. */
    thread: { limitedGoalId: string | null };
  },
): Promise<RunSpendLimit | undefined> {
  const root = parts.origin ?? run;
  const routineLimit = parts.origin?.routineId
    ? (
        await prisma.routine.findUnique({
          where: { id: parts.origin.routineId },
          select: { runLimitCents: true },
        })
      )?.runLimitCents
    : run.routine?.runLimitCents;
  const runLimitCents = routineLimit ?? parts.bot.runLimitCents;
  const goalId =
    root.limitedGoalId ??
    (!parts.origin && runHoldsChat(run) && parts.thread.limitedGoalId
      ? await joinLimitedGoal(prisma, run.id, parts.thread.limitedGoalId)
      : null);
  const scopes: SpendScope[] = [
    ...(goalId ? [{ kind: "goal" as const, id: goalId }] : []),
    ...(runLimitCents ? [{ kind: "run" as const, id: root.id, limitCents: runLimitCents }] : []),
  ];
  if (scopes.length === 0) return undefined;
  return createSpendLimit(prisma, scopes, {
    spaceId: run.spaceId,
    userId: run.userId,
    botId: run.botId,
    runId: run.id,
    parentRunId: run.id,
    operationId: run.id,
  });
}

/** Counts a turn toward the chat's limited goal, unless the goal is paused or gone. */
async function joinLimitedGoal(
  prisma: PrismaClient,
  runId: string,
  goalId: string,
): Promise<string | null> {
  const goal = await prisma.goal.findUnique({
    where: { id: goalId },
    select: { status: true, limitCents: true },
  });
  if (goal?.status !== "active" || !goal.limitCents) return null;
  await prisma.run.update({ where: { id: runId }, data: { limitedGoalId: goalId } });
  return goalId;
}

/**
 * The limit of a goal's own check. It counts toward the turn it judges, which joins the goal if it
 * ended before the goal had a limit.
 */
export async function goalCheckSpendLimit(
  prisma: PrismaClient,
  goal: { id: string; spaceId: string; userId: string; botId: string; limitCents: number | null },
  runId: string,
  operationId: string,
): Promise<RunSpendLimit | undefined> {
  if (!goal.limitCents) return undefined;
  await prisma.run.updateMany({
    where: { id: runId, limitedGoalId: null, ...HOLDS_CHAT },
    data: { limitedGoalId: goal.id },
  });
  return createSpendLimit(prisma, [{ kind: "goal", id: goal.id }], {
    spaceId: goal.spaceId,
    userId: goal.userId,
    botId: goal.botId,
    parentRunId: runId,
    operationId,
  });
}
