import type { AgentUsage, UsageOperationKind } from "@rakazo/adapter-kit";
import { withTransactionRetry } from "../database/transaction-retry.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import { Prisma } from "../generated/prisma/client.js";

/**
 * How a spending limit counts a call that has no price: this many tokens, input and output alike,
 * count as one dollar. It covers models without a known price and subscriptions, which are not
 * paid by the call. `docs/bots-and-chats.md` tells people the same number.
 */
export const UNPRICED_TOKENS_PER_USD = 500_000;

/** Tokens a call counts for when nothing at all is known about it. */
const UNKNOWN_CALL_TOKENS = 100_000;

/** The `usageSource` of a row that holds a call's cost until the call's own usage replaces it. */
export const HELD_USAGE_SOURCE = "limit-held";

/** What a call without a price counts for. */
export function unpricedUsd(tokens: number | null | undefined): number {
  return (tokens ?? UNKNOWN_CALL_TOKENS) / UNPRICED_TOKENS_PER_USD;
}

/**
 * A limit and what it covers: a run with its helpers, or every run that worked on a goal. A goal's
 * limit is read each time, because its owner can raise it while a turn works.
 */
export type SpendScope =
  | { kind: "run"; id: string; limitCents: number }
  | { kind: "goal"; id: string };

interface SpendTotal {
  spentUsd: number;
  /** Some of it had no price, so its tokens were counted. */
  unpriced: boolean;
}

type SpendReader = Pick<PrismaClient, "$queryRaw" | "goal">;

/** What the usage records say a scope spent, with the calls still under way at their most. */
async function spentInScope(db: SpendReader, scope: SpendScope): Promise<SpendTotal> {
  const roots =
    scope.kind === "run"
      ? Prisma.sql`SELECT ${scope.id}::text`
      : Prisma.sql`SELECT id FROM runs WHERE "limitedGoalId" = ${scope.id}`;
  const [total] = await db.$queryRaw<SpendTotal[]>(Prisma.sql`
    WITH RECURSIVE covered(id) AS (
      ${roots}
      UNION
      SELECT r.id FROM runs r JOIN covered ON r."delegatedFromRunId" = covered.id
    )
    SELECT
      coalesce(sum(CASE
        WHEN priced THEN u."costUsd"
        WHEN u."heldUsd" IS NOT NULL THEN u."heldUsd"
        WHEN tokens > 0 THEN tokens / ${UNPRICED_TOKENS_PER_USD}::float8
        ELSE coalesce(u."costUsd", ${unpricedUsd(null)}::float8)
      END), 0)::float8 AS "spentUsd",
      coalesce(bool_or(NOT priced AND tokens > 0), false) AS unpriced
    FROM usage_records u
    CROSS JOIN LATERAL (SELECT
      u."costUsd" IS NOT NULL AND u.billing IS DISTINCT FROM 'subscription' AS priced,
      greatest(
        coalesce(u."totalTokens", 0)::float8,
        coalesce(u."inputTokens", 0)::float8 + coalesce(u."outputTokens", 0)
          + coalesce(u."cacheReadTokens", 0) + coalesce(u."cacheWriteTokens", 0)
      ) AS tokens
    ) c
    WHERE u."parentRunId" IN (SELECT id FROM covered)
  `);
  if (!total) throw new Error("A spending total returned no row");
  return total;
}

export interface SpendDecision {
  /** The first limit that is reached; undefined while there is room under each of them. */
  reached?: SpendScope;
  /** Some of what counted had no price, so its tokens were counted. */
  unpriced: boolean;
}

/** Whether what is spent leaves `roomUsd` free under every limit. */
export async function checkSpend(
  db: SpendReader,
  scopes: SpendScope[],
  roomUsd: number,
): Promise<SpendDecision> {
  let unpriced = false;
  for (const scope of scopes) {
    const limitCents =
      scope.kind === "run"
        ? scope.limitCents
        : (await db.goal.findUnique({ where: { id: scope.id }, select: { limitCents: true } }))
            ?.limitCents;
    if (limitCents == null) continue;
    const total = await spentInScope(db, scope);
    unpriced ||= total.unpriced;
    if (total.spentUsd + roomUsd >= limitCents / 100) return { reached: scope, unpriced };
  }
  return { unpriced };
}

interface HeldCall {
  callId: string;
  spaceId: string;
  userId: string;
  botId: string;
  /** The run the call counts toward: a goal's check counts toward the turn it judges. */
  parentRunId: string;
  runId?: string;
  operationId: string;
  provider: string;
  model: string;
  operationKind?: UsageOperationKind;
  billing?: string;
  /** The most the call can cost. */
  heldUsd: number;
}

/**
 * Holds a call's cost from every limit that covers it, or names the first limit that is reached.
 * Calls of one scope are decided one at a time, and each counts the most that the calls under way
 * can still cost, so a scope passes its limit by at most the one call that was let in last.
 * `roomUsd` has to stay free as well: it is what the closing reply needs.
 */
export function holdSpend(
  prisma: Pick<PrismaClient, "$transaction">,
  scopes: SpendScope[],
  call: HeldCall,
  roomUsd: number,
): Promise<SpendDecision> {
  // One order for every caller, so two calls never wait for each other.
  const locks = scopes.map((scope) => `spend-limit:${scope.kind}:${scope.id}`).sort();
  return withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      for (const lock of locks)
        await tx.$queryRaw(Prisma.sql`
          SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))::text AS "lock"
        `);
      const decision = await checkSpend(tx, scopes, roomUsd);
      if (!decision.reached)
        await tx.usageRecord.create({ data: { ...call, usageSource: HELD_USAGE_SOURCE } });
      return decision;
    }),
  );
}

/**
 * Lowers a held call to what it turned out to cost, before the run's next call is decided. The row
 * stays a hold until `recordUsage` writes the whole record; one already written is left alone.
 * `heldUsd` is what it counts for without a cost; undefined keeps what was held. Null usage means
 * the call never started.
 */
export async function settleHeldSpend(
  prisma: Pick<PrismaClient, "usageRecord">,
  callId: string,
  usage: AgentUsage | null,
  heldUsd?: number,
) {
  await prisma.usageRecord.updateMany({
    where: { callId, usageSource: HELD_USAGE_SOURCE },
    data: usage
      ? {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          totalTokens: usage.totalTokens,
          costUsd: usage.costUsd,
          heldUsd,
        }
      : { inputTokens: 0, outputTokens: 0, costUsd: 0, usageSource: "not-started" },
  });
}
