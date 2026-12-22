import { randomUUID } from "node:crypto";
import type { AgentUsage, ModelCallObserver, RunSpendLimit } from "@rakazo/adapter-kit";
import { GOAL_MAX_TURNS } from "@rakazo/contracts";
import { BACKGROUND_HELPER_TRIGGER } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  HELD_USAGE_SOURCE,
  provisionMessagingIdentity,
  recordUsage,
  runAsSystem,
  setGoal,
  setGoalLimit,
  UNPRICED_TOKENS_PER_USD,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadRunSpendLimit, SpendLimitReachedError } from "./run-spend-limit.js";

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;

type Call = Parameters<ModelCallObserver["beforeCall"]>[0];

describePostgres("what a run may spend (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let identity: { userId: string; spaceId: string; botId: string; threadId: string };
  const address = `spend-${randomUUID()}@rakazo.test`;

  beforeAll(async () => {
    db = createDb(url!);
    system = asSystem(db.prisma);
    const { userId, spaceId, botId, threadId } = await runAsSystem("spend limit fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
    identity = { userId, spaceId, botId, threadId };
  });
  afterEach(async () => {
    await system.goal.deleteMany({ where: { threadId: identity.threadId } });
    await system.thread.update({
      where: { id: identity.threadId },
      data: { limitedGoalId: null },
    });
    await system.run.deleteMany({ where: { threadId: identity.threadId } });
    await system.usageRecord.deleteMany({ where: { spaceId: identity.spaceId } });
  });
  afterAll(async () => {
    if (identity) {
      await system.messagingIdentity.deleteMany({ where: { address } });
      await system.organization.deleteMany({ where: { id: identity.spaceId } });
      await system.user.deleteMany({ where: { id: identity.userId } });
    }
    if (db) {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  async function createRun(data: { trigger?: string; delegatedFromRunId?: string } = {}) {
    const { userId, spaceId, botId, threadId } = identity;
    const task = await system.task.create({
      data: { userId, spaceId, botId, threadId, prompt: "Work.", status: "running" },
    });
    return system.run.create({
      data: {
        userId,
        spaceId,
        botId,
        threadId,
        taskId: task.id,
        status: "running",
        trigger: "user",
        ...data,
      },
    });
  }
  type TestRun = Awaited<ReturnType<typeof createRun>>;

  async function limitFor(
    run: TestRun,
    options: { botCents?: number; routineCents?: number; origin?: TestRun } = {},
  ): Promise<RunSpendLimit> {
    const thread = await system.thread.findUniqueOrThrow({
      where: { id: identity.threadId },
      select: { limitedGoalId: true },
    });
    const limit = await loadRunSpendLimit(
      system,
      {
        ...run,
        routine: options.routineCents
          ? { inChat: false, runLimitCents: options.routineCents }
          : null,
      },
      {
        bot: { runLimitCents: options.botCents ?? null },
        origin: options.origin ?? null,
        thread,
      },
    );
    if (!limit) throw new Error("No limit applies");
    return limit;
  }

  const answer = (call: Partial<Call> = {}): Call => ({
    provider: "vendor",
    modelId: "model",
    operationKind: "answer",
    inputTokensEstimate: 1_000,
    maxOutputTokens: 1_000,
    maxCostUsd: 0.4,
    shortReplyCostUsd: 0.1,
    ...call,
  });

  /** Makes one call that costs what `usage` says, and records it as the runtime does. */
  async function spend(
    limit: RunSpendLimit,
    run: TestRun,
    usage: Partial<AgentUsage>,
    call: Partial<Call> = {},
  ) {
    const observer = limit.observer();
    const callId = await observer.beforeCall(answer(call));
    const received = { inputTokens: 900, outputTokens: 100, ...usage };
    await observer.afterCall(callId, received);
    await record(run, callId, received, call.billing);
    return callId;
  }

  function record(
    run: TestRun,
    callId: string,
    usage: Partial<AgentUsage>,
    billing?: Call["billing"],
  ) {
    return recordUsage(
      system,
      {
        type: "usage",
        provider: "vendor",
        model: "model",
        callId,
        inputTokens: null,
        outputTokens: null,
        billing,
        ...usage,
      },
      {
        spaceId: identity.spaceId,
        userId: identity.userId,
        botId: identity.botId,
        runId: run.id,
        parentRunId: run.id,
      },
    );
  }

  const costs = async () =>
    (await system.usageRecord.findMany({ where: { spaceId: identity.spaceId } })).map(
      (row) => row.costUsd,
    );

  it("refuses the call that no longer fits, and keeps room for the closing reply", async () => {
    const run = await createRun();
    const limit = await limitFor(run, { botCents: 100 });
    await spend(limit, run, { costUsd: 0.45 });
    await spend(limit, run, { costUsd: 0.47 });
    expect(limit.reached).toBeUndefined();

    // $0.92 of $1 is spent, and the closing reply may need $0.10.
    await expect(limit.observer().beforeCall(answer())).rejects.toThrow(SpendLimitReachedError);
    expect(limit.reached).toBe("spend_limit");
    limit.close();
    await spend(limit, run, { costUsd: 0.05 });
    expect(await costs()).toEqual([0.45, 0.47, 0.05]);
  });

  it("counts a call the run can do without, and leaves out one that does not fit", async () => {
    const run = await createRun();
    const limit = await limitFor(run, { botCents: 100 });
    await spend(limit, run, { costUsd: 0.3 });
    const check = limit.observer(undefined, { skippable: true });
    const callId = await check.beforeCall(answer({ operationKind: "setup" }));
    await check.afterCall(callId, { inputTokens: 900, outputTokens: 100, costUsd: 0.65 });

    // $0.95 of $1 is spent, and the closing reply may need $0.10.
    await expect(check.beforeCall(answer({ operationKind: "setup" }))).rejects.toThrow(
      SpendLimitReachedError,
    );
    expect(limit.reached).toBeUndefined();
    await expect(limit.observer().beforeCall(answer())).rejects.toThrow(SpendLimitReachedError);
    limit.close();
    await expect(check.beforeCall(answer({ maxCostUsd: 0.01 }))).rejects.toThrow(
      SpendLimitReachedError,
    );
  });

  it("lets helpers that call at the same time pass the limit by one call at most", async () => {
    const run = await createRun();
    const helpers = await Promise.all(
      Array.from({ length: 12 }, () =>
        createRun({ trigger: BACKGROUND_HELPER_TRIGGER, delegatedFromRunId: run.id }),
      ),
    );
    const runs = [run, ...helpers];
    const limits = await Promise.all(
      runs.map((each) => limitFor(each, { botCents: 100, origin: each === run ? undefined : run })),
    );
    // Every call may cost, and does cost, $0.40; all are asked for before any has ended.
    const observers = limits.map((limit) => limit.observer());
    const calls = await Promise.allSettled(observers.map((each) => each.beforeCall(answer())));
    const allowed = calls.flatMap((call, index) =>
      call.status === "fulfilled" ? [{ index, callId: call.value }] : [],
    );
    for (const { index, callId } of allowed) {
      const usage = { inputTokens: 1, outputTokens: 1, costUsd: 0.4 };
      await observers[index]!.afterCall(callId, usage);
      await record(runs[index]!, callId, usage);
    }
    expect(allowed).toHaveLength(3);
    const total = (await costs()).reduce<number>((sum, cost) => sum + (cost ?? 0), 0);
    expect(total).toBeLessThanOrEqual(1 + 0.4);
    expect(limits.filter((limit) => limit.reached === "spend_limit")).toHaveLength(10);
  });

  it("counts tokens for a model without a price, and says so", async () => {
    const run = await createRun();
    const limit = await limitFor(run, { botCents: 100 });
    const unpriced = { maxCostUsd: undefined, shortReplyCostUsd: undefined };
    const half = UNPRICED_TOKENS_PER_USD / 2;
    await spend(limit, run, { costUsd: null, inputTokens: half }, unpriced);
    expect(limit.reached).toBeUndefined();
    await spend(limit, run, { costUsd: null, inputTokens: half }, unpriced);
    await expect(limit.observer().beforeCall(answer(unpriced))).rejects.toThrow(
      SpendLimitReachedError,
    );
    expect(limit.unpriced).toBe(true);
  });

  it("counts a subscription's tokens whatever the catalog says they would cost", async () => {
    const run = await createRun();
    const limit = await limitFor(run, { botCents: 100 });
    const plan = { billing: "subscription" as const };
    await spend(limit, run, { costUsd: 0.01, inputTokens: UNPRICED_TOKENS_PER_USD }, plan);
    await expect(limit.observer().beforeCall(answer(plan))).rejects.toThrow(SpendLimitReachedError);
  });

  it("counts a call whose record was lost, once, until its usage arrives", async () => {
    const run = await createRun();
    const lost = await (await limitFor(run, { botCents: 100 }))
      .observer()
      .beforeCall(answer({ maxCostUsd: 0.95 }));

    // The process died here. The next attempt starts with the most the call could cost.
    const next = await limitFor(run, { botCents: 100 });
    await expect(next.observer().beforeCall(answer())).rejects.toThrow(SpendLimitReachedError);

    await record(run, lost, { costUsd: 0.2 });
    await record(run, lost, { costUsd: 0.9 });
    const row = await system.usageRecord.findUniqueOrThrow({ where: { callId: lost } });
    expect(row).toMatchObject({ costUsd: 0.2, runId: run.id });
    expect(row.usageSource).not.toBe(HELD_USAGE_SOURCE);
    await spend(await limitFor(run, { botCents: 100 }), run, { costUsd: 0.1 });
  });

  it("gives back what it held when the credential refuses the call", async () => {
    const run = await createRun();
    const limit = await limitFor(run, { botCents: 100 });
    const refused = limit.observer({
      beforeCall: () => Promise.reject(new Error("No credits left")),
      afterCall: () => undefined,
    });
    await expect(refused.beforeCall(answer({ maxCostUsd: 5 }))).rejects.toThrow("No credits left");
    await spend(limit, run, { costUsd: 0.1 });
    expect(limit.reached).toBeUndefined();
  });

  it("starts each run of a routine fresh, under the routine's limit instead of the bot's", async () => {
    const limits = { botCents: 1, routineCents: 100 };
    const first = await createRun({ trigger: "routine" });
    const limit = await limitFor(first, limits);
    await spend(limit, first, { costUsd: 1.2 });
    await expect(limit.observer().beforeCall(answer())).rejects.toThrow(SpendLimitReachedError);

    const second = await createRun({ trigger: "routine" });
    await spend(await limitFor(second, limits), second, { costUsd: 0.5 });
  });

  it("adds up a goal's turns, and goes on once its owner raises the limit", async () => {
    const { userId, spaceId, botId, threadId } = identity;
    const { goal } = await system.$transaction((tx) =>
      setGoal(tx, {
        spaceId,
        botId,
        threadId,
        userId,
        sourceMessageId: null,
        condition: "All pages load.",
        limitCents: 100,
        setBy: "user",
        maxTurns: GOAL_MAX_TURNS,
      }),
    );
    const first = await createRun();
    // The turn also keeps the bot's own limit, which it does not reach.
    await spend(await limitFor(first, { botCents: 200 }), first, { costUsd: 0.6 });
    const second = await createRun({ trigger: "follow_up" });
    await spend(await limitFor(second), second, { costUsd: 0.6 });

    const third = await createRun({ trigger: "follow_up" });
    const limit = await limitFor(third, { botCents: 200 });
    await expect(limit.observer().beforeCall(answer())).rejects.toThrow(SpendLimitReachedError);
    expect(limit.reached).toBe("goal_spend_limit");

    await system.$transaction((tx) => setGoalLimit(tx, goal, 300));
    const fourth = await createRun({ trigger: "follow_up" });
    await spend(await limitFor(fourth), fourth, { costUsd: 0.6 });
  });
});
