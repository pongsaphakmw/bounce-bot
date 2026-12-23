import { randomUUID } from "node:crypto";
import type { AgentRunRequest, AgentRuntimeEvent, BackgroundJob } from "@rakazo/adapter-kit";
import { goalAdvanceJob, goalAdvanceJobKey } from "@rakazo/adapter-kit";
import type { HistoryToolStep, MessageBlock } from "@rakazo/contracts";
import { BACKGROUND_HELPER_TRIGGER, humanizeToolName } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  cancelRunsInTransaction,
  createDb,
  createThreadMessageInTransaction,
  finalizeRun,
  goalSelect,
  pauseGoal,
  provisionMessagingIdentity,
  recordUsage,
  rewordGoal,
  runAsSystem,
  runAsTenant,
  setGoal,
  storedMessageBlocks,
} from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as CheckCommand from "../computers/computer-check-command.js";
import { runCheckCommand } from "../computers/computer-check-command.js";
import { overLimitStopText } from "../runs/turn/tool-loop.js";
import { GraphileJobPublisher } from "../runs/wakeups/wakeup.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import { WORK_PLAN_TOOL } from "../tasks/work-plan.js";
import type { GoalDeps } from "./goal-advance.js";
import { advanceGoal, goalRunNonce } from "./goal-advance.js";
import { applyGoalMessage } from "./goal-command.js";
import { goalCriteria } from "./goal-criteria.js";
import { goalAwareFinalize } from "./goal-finalize.js";
import { findStalledGoals } from "./goal-sweep.js";

// The bot's computer is outside this test: the check command's result is given.
vi.mock("../computers/computer-check-command.js", async (importOriginal) => ({
  ...(await importOriginal<typeof CheckCommand>()),
  runCheckCommand: vi.fn(),
}));
const checkCommand = vi.mocked(runCheckCommand);

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;

type Judged = { starts?: string; number?: number; met: boolean; evidence?: (string | number)[] };
/** The judge's answer. `starts` cuts the condition in a first check; `number` names a criterion. */
const judge = (
  criteria: Judged[],
  { reason = "", blocked = null }: { reason?: string; blocked?: string | null } = {},
) => JSON.stringify({ criteria, blocked, reason });
/** One kept call, in the shape a run hands its reply over in. */
const call = (tool: string, args: object, result: string): HistoryToolStep => ({
  label: humanizeToolName(tool),
  tool,
  count: 1,
  calls: [{ arguments: JSON.stringify(args), result }],
  outcomes: { succeeded: 1 },
});
const fetched = (url: string, result: string) => call("web_fetch", { url }, result);
const ran = (command: string, result: string) => call("shell", { command }, result);
const open = (reason: string) => judge([{ starts: "every page", met: false }], { reason });

describePostgres("a chat's goal is checked after each of its turns (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let identity: { userId: string; spaceId: string; botId: string; threadId: string };
  let deps: GoalDeps;
  let woken: string[];
  /** What the judge answers next; a promise holds the judge open until the test lets it go. */
  let verdict: string | Promise<string>;
  let judged: number;
  let judgePrompts: string[];
  let judgeSecrets: (string[] | undefined)[];
  let backups: BackgroundJob[];
  const address = `goal-${randomUUID()}@rakazo.test`;
  const secretStore = new EncryptedSecretStore("test-only-encryption-key");

  beforeAll(async () => {
    db = createDb(url!);
    system = asSystem(db.prisma);
    const provisioned = await runAsSystem("goal fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
    const { userId, spaceId, botId, threadId } = provisioned;
    identity = { userId, spaceId, botId, threadId };
  });
  beforeEach(async () => {
    await system.goal.deleteMany({ where: { threadId: identity.threadId } });
    await system.run.deleteMany({ where: { threadId: identity.threadId } });
    await system.message.deleteMany({ where: { threadId: identity.threadId } });
    checkCommand.mockReset();
    woken = [];
    judged = 0;
    judgePrompts = [];
    judgeSecrets = [];
    backups = [];
    verdict = open("Two pages are unchecked.");
    deps = {
      prisma: system,
      jobs: {
        enqueue: async (job: BackgroundJob) => {
          const { runId } = job.payload as { runId?: string };
          if (job.name === "run.continue" && runId) woken.push(runId);
        },
        cancel: async () => undefined,
        enqueueIn: async (_tx: unknown, job: BackgroundJob) => void backups.push(job),
      },
      events: { notify: async () => undefined },
      runtime: {
        async *run(request: {
          prompt: string;
          secrets?: string[];
        }): AsyncIterable<AgentRuntimeEvent> {
          judged += 1;
          judgePrompts.push(request.prompt);
          judgeSecrets.push(request.secrets);
          yield { type: "done", text: await verdict };
        },
      },
      resolveModel: async () => ({ provider: "scripted", id: "scripted" }),
      secretStore,
    } as unknown as GoalDeps;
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

  async function message(role: "user" | "bot", blocks: MessageBlock[], runId?: string) {
    const created = await system.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId: identity.threadId,
        role,
        blocks,
        ...(role === "bot" ? { botId: identity.botId } : { authorUserId: identity.userId }),
      }),
    );
    if (runId) await system.message.update({ where: { id: created.id }, data: { runId } });
    return created;
  }

  async function goal(
    data: { turns?: number; idleTurns?: number } = {},
    verifyCommand?: string,
    limitCents?: number,
    condition = "every page loads",
  ) {
    const source = await message("user", [{ kind: "text", text: `/goal ${condition}` }]);
    const { goal: set } = await system.$transaction((tx) =>
      setGoal(tx, {
        ...identity,
        sourceMessageId: source.id,
        condition,
        ...(verifyCommand ? { verifyCommand } : {}),
        limitCents,
        setBy: "user",
        maxTurns: 50,
      }),
    );
    if (data.turns || data.idleTurns) await system.goal.update({ where: { id: set.id }, data });
    return { ...set, sourceMessageId: source.id };
  }

  /** A turn that has ended, with the reply it left. */
  async function endedRun(
    options: {
      status?: string;
      endReason?: string;
      reply?: string;
      usedTools?: boolean;
      stepLabel?: string;
      /** What its tools were sent and returned, as a reply keeps them. */
      calls?: HistoryToolStep[];
      userId?: string;
    } = {},
  ) {
    const owner = { ...identity, userId: options.userId ?? identity.userId };
    const task = await system.task.create({
      data: { ...owner, prompt: "work", status: "completed" },
    });
    const run = await system.run.create({
      data: {
        ...owner,
        taskId: task.id,
        trigger: "user",
        status: options.status ?? "completed",
        endReason: options.endReason,
        completedAt: new Date(),
      },
    });
    const blocks: MessageBlock[] = [
      { kind: "text", text: options.reply ?? "I checked the home page." },
    ];
    if (options.calls) blocks.unshift({ kind: "steps", steps: options.calls });
    else if (options.usedTools !== false)
      blocks.unshift({
        kind: "steps",
        steps: [
          { label: options.stepLabel ?? "Opened a page", count: 1, outcomes: { succeeded: 1 } },
        ],
      });
    await message("bot", blocks, run.id);
    return run;
  }

  const stored = (goalId: string) =>
    system.goal.findUnique({ where: { id: goalId }, select: goalSelect });
  const queuedRuns = () =>
    system.run.findMany({
      where: { threadId: identity.threadId, status: "queued" },
      include: { task: { select: { prompt: true } } },
    });
  const goalEvents = async () =>
    (
      await system.message.findMany({
        where: { threadId: identity.threadId, role: "system" },
        orderBy: { seq: "asc" },
      })
    ).flatMap((row) => storedMessageBlocks(row).filter((block) => block.kind === "goal_event"));

  it("starts one more turn when the goal is not met, however often the check runs", async () => {
    const set = await goal();
    const run = await endedRun();

    await advanceGoal(deps, set.id, run.id);
    await advanceGoal(deps, set.id, run.id);

    const [next, ...others] = await queuedRuns();
    expect(others).toEqual([]);
    expect(next).toMatchObject({
      trigger: "follow_up",
      userId: identity.userId,
      sourceMessageId: set.sourceMessageId,
      clientNonce: goalRunNonce(set.id, 1),
    });
    expect(next!.task.prompt).toContain("Two pages are unchecked.");
    expect(woken).toEqual([next!.id]);
    expect(judged).toBe(1);
    expect(await stored(set.id)).toMatchObject({ status: "active", turns: 1 });
  });

  it("gives the judge what the bot's tools returned, not only what it wrote", async () => {
    const set = await goal();
    const run = await endedRun({
      reply: "The pricing page works.",
      calls: [fetched("/pricing", "HTTP 200 Pricing plans")],
    });

    await advanceGoal(deps, set.id, run.id);

    expect(judgePrompts[0]).toContain("every page loads");
    expect(judgePrompts[0]).toContain("The pricing page works.");
    expect(judgePrompts[0]).toContain("HTTP 200 Pricing plans");
  });

  it("names the owner's saved secrets to the judge's run, so its traces hide them", async () => {
    const set = await goal();
    const id = randomUUID();
    const key = "fake-api-key-0123456789";
    const { ciphertext } = await secretStore.put(
      key,
      { ...identity, operationId: id, traceId: id, signal: new AbortController().signal },
      { recordId: id },
    );
    await system.vaultCredential.create({
      data: {
        id,
        userId: identity.userId,
        name: `goal-${id}`,
        origin: "https://example.test",
        auth: { type: "bearer" },
        ciphertext,
      },
    });

    await advanceGoal(deps, set.id, (await endedRun()).id);

    expect(judgeSecrets).toEqual([expect.arrayContaining([key])]);
  });

  it("checks the goal when a run really ends, whoever started it, and keeps a backup job", async () => {
    const set = await goal();
    const task = await system.task.create({
      data: { ...identity, prompt: "a teammate's note", status: "running" },
    });
    const run = await system.run.create({
      data: {
        ...identity,
        taskId: task.id,
        status: "running",
        trigger: "bot_message",
        startedAt: new Date(),
        leaseOwner: "worker-1",
        leaseFence: 1,
      },
    });
    const attempt = await system.attempt.create({
      data: { runId: run.id, fence: 1, status: "running" },
    });

    const result = await goalAwareFinalize(deps, (input) => finalizeRun(system, input))({
      spaceId: identity.spaceId,
      threadId: identity.threadId,
      botId: identity.botId,
      runId: run.id,
      taskId: task.id,
      attemptId: attempt.id,
      leaseOwner: "worker-1",
      leaseFence: 1,
      outcome: "completed",
      blocks: [{ kind: "text", text: "Noted." }],
    });

    expect(result).toMatchObject({ goalId: set.id });
    expect(backups).toMatchObject([
      { name: "goal.advance", payload: { goalId: set.id, runId: run.id } },
    ]);
    await expect.poll(async () => (await queuedRuns()).length).toBe(1);
    expect((await queuedRuns())[0]).toMatchObject({
      trigger: "follow_up",
      clientNonce: goalRunNonce(set.id, 1),
    });
  });

  it("pauses the goal when its own limit ended the turn, and goes on after the bot's", async () => {
    const set = await goal({}, undefined, 500);
    await advanceGoal(deps, set.id, (await endedRun({ endReason: "spend_limit" })).id);
    expect(await stored(set.id)).toMatchObject({ status: "active", turns: 1 });

    await advanceGoal(deps, set.id, (await endedRun({ endReason: "goal_spend_limit" })).id);
    expect(await stored(set.id)).toMatchObject({ status: "paused", pauseReason: "spend_limit" });
    expect(judged).toBe(1);
  });

  it("pauses the goal when its limit has no room for the check, until its owner raises it", async () => {
    const set = await goal({}, undefined, 100);
    const run = await endedRun();
    await recordUsage(
      system,
      {
        type: "usage",
        provider: "scripted",
        model: "scripted",
        callId: randomUUID(),
        inputTokens: 1,
        outputTokens: 1,
        costUsd: 1.01,
      },
      { ...identity, runId: run.id },
    );
    let asked = 0;
    deps.runtime = {
      async *run(request: AgentRunRequest): AsyncIterable<AgentRuntimeEvent> {
        const call = { provider: "scripted", modelId: "scripted", operationKind: "setup" as const };
        await request.model.callObserver?.beforeCall({
          ...call,
          inputTokensEstimate: 10,
          maxOutputTokens: 10,
          maxCostUsd: 0.01,
        });
        asked += 1;
        yield { type: "done", text: await verdict };
      },
    } as unknown as GoalDeps["runtime"];

    await advanceGoal(deps, set.id, run.id);
    expect(asked).toBe(0);
    expect(await stored(set.id)).toMatchObject({ status: "paused", pauseReason: "spend_limit" });

    const say = async (text: string) => {
      const { id } = await message("user", [{ kind: "text", text }]);
      return system.$transaction((tx) =>
        applyGoalMessage(tx, {
          ...identity,
          messageId: id,
          text,
          stopWord: false,
          activeRuns: 0,
          sideChat: false,
        }),
      );
    };
    for (const text of ["/goal resume", "/goal resume\nlimit: 1"]) {
      expect(await say(text)).toContain("spending limit of $1");
      expect(await stored(set.id)).toMatchObject({ status: "paused", limitCents: 100 });
    }
    await say("/goal resume\nlimit: 2");
    expect(await stored(set.id)).toMatchObject({ status: "active", limitCents: 200 });
    // What the goal spent before still counts, now against the higher limit.
    await advanceGoal(deps, set.id, (await endedRun()).id);
    expect(asked).toBe(1);
  });

  it("removes the goal and says so once it is met", async () => {
    const set = await goal({ turns: 4 });
    verdict = judge([{ starts: "every page", met: true, evidence: ["1"] }]);

    await advanceGoal(deps, set.id, (await endedRun()).id);

    expect(await stored(set.id)).toBeNull();
    expect(await queuedRuns()).toEqual([]);
    expect(await goalEvents()).toEqual([
      { kind: "goal_event", change: "set" },
      { kind: "goal_event", change: "met", turns: 4 },
    ]);
  });

  it.each([
    ["the turn limit is reached", { turns: 50 }, {}, "turn_limit"],
    ["three turns in a row used no tools", { idleTurns: 2 }, { usedTools: false }, "no_progress"],
    ["the turn failed", {}, { status: "failed" }, "run_failed"],
    [
      "the turn stopped itself as stuck",
      {},
      { reply: overLimitStopText("browser_act", 4) },
      "no_progress",
    ],
    [
      "the turn used up its tool calls, though it still wrote an answer",
      {},
      { endReason: "tool_cap", reply: "Half the pages are checked." },
      "no_progress",
    ],
  ])("pauses the goal when %s", async (_label, state, turn, reason) => {
    const set = await goal(state);

    await advanceGoal(deps, set.id, (await endedRun(turn)).id);

    expect(await stored(set.id)).toMatchObject({ status: "paused", pauseReason: reason });
    expect(await queuedRuns()).toEqual([]);
  });

  it("pauses the goal instead of starting a turn in a chat a mode switch hid", async () => {
    const set = await goal();
    const run = await endedRun();
    const mode = (conversationMode: string) =>
      system.bot.update({ where: { id: identity.botId }, data: { conversationMode } });
    await mode("private");
    try {
      await advanceGoal(deps, set.id, run.id);
    } finally {
      await mode("shared");
    }
    expect(await stored(set.id)).toMatchObject({ status: "paused", pauseReason: "stopped" });
    expect(await queuedRuns()).toEqual([]);
  });

  it("pauses the goal of someone the bot is no longer shared with, before its check runs", async () => {
    const { spaceId, botId } = identity;
    const userId = randomUUID();
    await system.user.create({
      data: { id: userId, name: "Member", email: `goal-${userId}@rakazo.test` },
    });
    // Joining the organization also joins its first Space.
    const joined = {
      id: randomUUID(),
      organizationId: spaceId,
      userId,
      role: "member",
      createdAt: new Date(),
    };
    await system.member.create({ data: joined });
    const access = (value: string) =>
      system.bot.update({ where: { id: botId }, data: { access: value } });
    try {
      const set = await goal({}, "npm test");
      await system.goal.update({ where: { id: set.id }, data: { userId } });
      const run = await endedRun();
      await access("selected");
      await advanceGoal(deps, set.id, run.id);
      expect(await stored(set.id)).toMatchObject({ status: "paused", pauseReason: "stopped" });
      expect(judged).toBe(0);
      expect(checkCommand).not.toHaveBeenCalled();
      expect(await queuedRuns()).toEqual([]);
    } finally {
      await access("space");
      await system.goal.deleteMany({ where: { threadId: identity.threadId } });
      await system.user.delete({ where: { id: userId } });
    }
  });

  it("advances a goal in a member's private chat under row security", async () => {
    const shared = identity;
    const { spaceId, userId, botId } = shared;
    const chat = await system.thread.create({
      data: { spaceId, memberBotId: botId, memberUserId: userId, userId },
    });
    const mode = (conversationMode: string) =>
      system.bot.update({ where: { id: botId }, data: { conversationMode } });
    await mode("private");
    identity = { ...shared, threadId: chat.id };
    try {
      const set = await goal();
      const run = await endedRun();
      const visibleTo = (reader: string) =>
        runAsTenant({ spaceId, userId: reader }, () =>
          db.prisma.goal.count({ where: { id: set.id } }),
        );
      expect(await visibleTo(userId)).toBe(1);
      expect(await visibleTo(randomUUID())).toBe(0);

      await advanceGoal({ ...deps, prisma: db.prisma }, set.id, run.id);

      expect(judged).toBe(1);
      expect(await stored(set.id)).toMatchObject({ status: "active", turns: 1 });
      expect(woken).toEqual((await queuedRuns()).map((queued) => queued.id));
      expect(woken).toHaveLength(1);
    } finally {
      identity = shared;
      await mode("shared");
      await system.thread.delete({ where: { id: chat.id } });
    }
  });

  it("never takes an answer it cannot read as the goal being met", async () => {
    const set = await goal();
    verdict = "The goal looks met to me.";

    await expect(advanceGoal(deps, set.id, (await endedRun()).id)).rejects.toThrow();

    expect(await stored(set.id)).toMatchObject({ status: "active" });
    expect(await queuedRuns()).toEqual([]);
  });

  it("starts nothing when the goal was stopped while the check ran", async () => {
    const set = await goal();
    const run = await endedRun();
    const answer = deferred<string>();
    verdict = answer.promise;

    const checking = advanceGoal(deps, set.id, run.id);
    await expect.poll(() => judged).toBe(1);
    await system.$transaction((tx) => pauseGoal(tx, set, "stopped"));
    answer.resolve(open("More to do."));
    await checking;

    expect(await queuedRuns()).toEqual([]);
    expect(await stored(set.id)).toMatchObject({ status: "paused", pauseReason: "stopped" });
  });

  it("leaves the next turn to a message the owner sent while the check ran", async () => {
    const set = await goal();
    const run = await endedRun();
    const answer = deferred<string>();
    verdict = answer.promise;

    const checking = advanceGoal(deps, set.id, run.id);
    await expect.poll(() => judged).toBe(1);
    const task = await system.task.create({
      data: { ...identity, prompt: "also check the footer", status: "queued" },
    });
    const own = await system.run.create({
      data: { ...identity, taskId: task.id, trigger: "user", status: "queued" },
    });
    answer.resolve(open("More to do."));
    await checking;

    expect((await queuedRuns()).map((queued) => queued.id)).toEqual([own.id]);
    expect(woken).toEqual([]);
  });
  it("pauses the goal, keeping the check's reason, when the check finds it impossible", async () => {
    const set = await goal();
    verdict = judge([{ starts: "every page", met: false }], {
      blocked: "impossible",
      reason: "The site has no home page.",
    });

    await advanceGoal(deps, set.id, (await endedRun()).id);

    expect(await stored(set.id)).toMatchObject({
      status: "paused",
      pauseReason: "impossible",
      lastReason: "The site has no home page.",
    });
    expect(await goalEvents()).toEqual([
      { kind: "goal_event", change: "set" },
      { kind: "goal_event", change: "paused", pauseReason: "impossible", turns: 0 },
    ]);
  });

  it("counts a turn that only updated its plan as one that used no tools", async () => {
    const set = await goal({ idleTurns: 2 });

    await advanceGoal(
      deps,
      set.id,
      (await endedRun({ stepLabel: humanizeToolName(WORK_PLAN_TOOL) })).id,
    );

    expect(await stored(set.id)).toMatchObject({ status: "paused", pauseReason: "no_progress" });
  });

  it("pauses the goal when its check command fails the same way three turns in a row", async () => {
    const set = await goal({}, "pnpm test checkout");
    checkCommand.mockResolvedValue({ code: 1, stdout: "1 failed: pays", stderr: "" });

    for (let turn = 0; turn < 3; turn += 1) await advanceGoal(deps, set.id, (await endedRun()).id);

    expect(await stored(set.id)).toMatchObject({ status: "paused", pauseReason: "no_progress" });
    expect(judged).toBe(0);
  });

  it("keeps going while its check command fails a different way each turn", async () => {
    const set = await goal({}, "pnpm test checkout");

    for (const failing of ["pays", "refunds", "ships"]) {
      checkCommand.mockResolvedValueOnce({ code: 1, stdout: `1 failed: ${failing}`, stderr: "" });
      await advanceGoal(deps, set.id, (await endedRun()).id);
    }

    expect(await stored(set.id)).toMatchObject({ status: "active", turns: 3 });
  });

  it("pauses the goal when something other than Stop cancels its turn", async () => {
    const set = await goal();
    const task = await system.task.create({
      data: { ...identity, prompt: "work", status: "running" },
    });
    const run = await system.run.create({
      data: { ...identity, taskId: task.id, trigger: "follow_up", status: "running" },
    });

    await system.$transaction((tx) => cancelRunsInTransaction(tx, [run], new Date()));

    expect(await stored(set.id)).toMatchObject({ status: "paused", pauseReason: "stopped" });
  });

  it("pauses the goal when a helper its check waits on is cancelled", async () => {
    const set = await goal();
    const card = await message("bot", [{ kind: "text", text: "A helper is checking the footer." }]);
    const own = await system.thread.create({
      data: { spaceId: identity.spaceId, userId: identity.userId, helperBotId: identity.botId },
    });
    const task = await system.task.create({
      data: { ...identity, threadId: own.id, prompt: "check the footer", status: "running" },
    });
    const helper = await system.run.create({
      data: {
        ...identity,
        threadId: own.id,
        taskId: task.id,
        trigger: BACKGROUND_HELPER_TRIGGER,
        sourceMessageId: card.id,
        status: "running",
      },
    });

    await system.$transaction((tx) => cancelRunsInTransaction(tx, [helper], new Date()));

    expect(await stored(set.id)).toMatchObject({ status: "paused", pauseReason: "stopped" });
  });

  it("finds an active goal that nothing will advance, and not one whose check is pending", async () => {
    const set = await goal();
    const run = await endedRun();
    const stalledIds = async () =>
      (await findStalledGoals(system, new Date(Date.now() + 60_000))).map((found) => found.id);
    const queue = new GraphileJobPublisher(db.pool);
    try {
      await queue.enqueue(goalAdvanceJob(set.id, run.id, new Date(Date.now() + 60_000)));
      expect(await stalledIds()).not.toContain(set.id);

      await queue.cancel(goalAdvanceJobKey(set.id));
      expect(await stalledIds()).toContain(set.id);
    } finally {
      await queue.close();
    }
  });

  describe("criterion by criterion", () => {
    const PARTS = ["the tests pass, ", "the linter is clean, ", "and the notes are sent"];
    const CONDITION = PARTS.join("");
    const three = (verifyCommand?: string, turns?: number) =>
      goal(turns ? { turns } : {}, verifyCommand, undefined, CONDITION);
    /** What a check says of each part, first cutting the condition or not. */
    const parts = (found: (Omit<Judged, "starts" | "number"> | undefined)[], cut = false) =>
      judge(
        found.flatMap((one, index) =>
          one
            ? [{ ...(cut ? { starts: PARTS[index]!.trim() } : { number: index + 1 }), ...one }]
            : [],
        ),
        { reason: "The notes are not sent." },
      );
    const criteria = async (goalId: string) => {
      const row = await stored(goalId);
      return row && goalCriteria(row);
    };
    const met = async (goalId: string) => (await criteria(goalId))?.map((one) => one.met);
    /** The label the judge's last prompt gave the first labeled line with `text`. */
    const label = (text: string) => {
      const labeled = judgePrompts.at(-1)!.matchAll(/^(?:<\w+>)?\[(\w+)\] (.*)$/gm);
      return [...labeled].find(([, , line]) => line!.includes(text))?.[1];
    };
    /** Checks the goal after `run`, with an answer that may read the prompt it answers. */
    const check = async (goalId: string, runId: string, answer: () => string) => {
      deps.runtime = {
        async *run(request: { prompt: string }): AsyncIterable<AgentRuntimeEvent> {
          judgePrompts.push(request.prompt);
          yield { type: "done", text: answer() };
        },
      } as unknown as GoalDeps["runtime"];
      await advanceGoal(deps, goalId, runId);
    };

    it("goes on while one of three is missing, and names only that one to the next turn", async () => {
      // A goal that was already under way when criteria came has none yet.
      const set = await three(undefined, 3);
      const run = await endedRun({
        calls: [ran("pnpm test", "12 passed"), ran("pnpm lint", "no problems")],
      });

      await check(set.id, run.id, () =>
        parts(
          [
            { met: true, evidence: [label("12 passed")!] },
            { met: true, evidence: [label("no problems")!] },
            { met: false, evidence: [] },
          ],
          true,
        ),
      );

      expect(await stored(set.id)).toMatchObject({
        status: "active",
        turns: 4,
        lastReason: "The notes are not sent.",
      });
      expect((await criteria(set.id))?.map(({ text, met: found }) => [text, found])).toEqual([
        [PARTS[0], true],
        [PARTS[1], true],
        [PARTS[2], false],
      ]);
      const [next] = await queuedRuns();
      expect(next!.task.prompt).toContain("<open>\n- and the notes are sent</open>");
    });

    it("ends only once each has something that shows it, not the bot's word or an invented pointer", async () => {
      const set = await three();
      const claims = {
        reply: "All done: the tests pass, the linter is clean, the notes are sent.",
      };
      const plan = call(WORK_PLAN_TOOL, { steps: [{ text: "send notes", done: true }] }, "1 of 1");
      const shows = [ran("pnpm test", "12 passed"), ran("pnpm lint", "no problems")];

      await check(set.id, (await endedRun({ ...claims, calls: [...shows, plan] })).id, () => {
        expect(label("All done")).toBeUndefined();
        expect(label("1 of 1")).toBeUndefined();
        return parts(
          [
            { met: true, evidence: [`[${label("12 passed")}]`] },
            { met: true, evidence: [] },
            { met: true, evidence: ["99", "Bot"] },
          ],
          true,
        );
      });
      expect(await met(set.id)).toEqual([true, false, false]);
      // The judge called it all done, which would mislead the next turn.
      expect(await stored(set.id)).toMatchObject({ status: "active", lastReason: null });

      const sent = [call("send_email", { subject: "Notes" }, "sent")];
      await check(set.id, (await endedRun({ calls: sent })).id, () =>
        parts([
          { met: true },
          { met: true, evidence: Number(label("no problems")) as never },
          { met: true, evidence: [label("sent")!] },
        ]),
      );
      expect(await stored(set.id)).toBeNull();
    });

    it("keeps what showed a part after the conversation has outgrown it, and can take it back", async () => {
      const set = await three();
      await check(set.id, (await endedRun({ calls: [ran("pnpm test", "12 passed")] })).id, () =>
        parts(
          [{ met: true, evidence: [label("12 passed")!] }, { met: false }, { met: false }],
          true,
        ),
      );
      // More messages than are read back, and more text than the judge is shown.
      for (let index = 0; index < 125; index += 1)
        await message("bot", [{ kind: "text", text: "word ".repeat(100) }]);

      await check(set.id, (await endedRun()).id, () => {
        const [, kept] = /<kept_evidence>(.*?)<\/kept_evidence>/s.exec(judgePrompts.at(-1)!)!;
        expect(kept).toContain("12 passed");
        expect(judgePrompts.at(-1)!.split("12 passed")).toHaveLength(2);
        expect(judgePrompts.at(-1)).toContain(
          `1. (met, shown by [${label("12 passed")}]) the tests`,
        );
        return parts([{ met: true }, { met: false }, { met: false }]);
      });
      expect(await met(set.id)).toEqual([true, false, false]);

      await check(set.id, (await endedRun({ calls: [ran("pnpm test", "3 failed")] })).id, () =>
        parts([{ met: false }, { met: false }, { met: false }]),
      );
      expect((await criteria(set.id))?.[0]).toMatchObject({ met: false, evidence: [] });
    });

    it("opens a part whose proof left the chat, or that the answer left out", async () => {
      const set = await three();
      const run = await endedRun({
        calls: [ran("pnpm test", "12 passed"), ran("pnpm lint", "no problems")],
      });
      await check(set.id, run.id, () =>
        parts(
          [
            { met: true, evidence: [label("12 passed")!] },
            { met: true, evidence: [label("no problems")!] },
            { met: false },
          ],
          true,
        ),
      );
      await check(set.id, (await endedRun()).id, () =>
        parts([{ met: true }, undefined, { met: false }]),
      );
      expect(await met(set.id)).toEqual([true, false, false]);

      await system.message.deleteMany({ where: { runId: run.id } });
      await check(set.id, (await endedRun()).id, () =>
        parts([{ met: true }, { met: true }, { met: true }]),
      );
      expect(await met(set.id)).toEqual([false, false, false]);
    });

    it("takes the check command as proof of what it covers, only while it passes", async () => {
      const set = await three("pnpm test");
      checkCommand.mockResolvedValue({ code: 0, stdout: "", stderr: "" });
      await check(set.id, (await endedRun()).id, () => {
        expect(judgePrompts.at(-1)).toContain("[check] <check_command>pnpm test</check_command>");
        return parts([{ met: true, evidence: ["check"] }, { met: false }, { met: false }], true);
      });
      expect(await stored(set.id)).toMatchObject({ status: "active" });
      expect(await met(set.id)).toEqual([true, false, false]);

      checkCommand.mockResolvedValue({ code: 1, stdout: "3 failed", stderr: "" });
      await advanceGoal(deps, set.id, (await endedRun()).id);
      expect(await met(set.id)).toEqual([false, false, false]);
    });

    it("cuts a changed condition anew, and never ends it on an answer about the old one", async () => {
      const set = await goal({}, undefined, 500, CONDITION);
      const reword = (condition: string) =>
        system.$transaction((tx) =>
          rewordGoal(tx, set, { sourceMessageId: set.sourceMessageId, condition }),
        );
      const all = () => {
        const evidence = [label("12 passed")!];
        return parts([{ met: true, evidence }, { met: true, evidence }, { met: false }], true);
      };
      const tested = { calls: [ran("pnpm test", "12 passed")] };
      await check(set.id, (await endedRun(tested)).id, all);
      expect(await met(set.id)).toEqual([true, true, false]);

      await reword("the tests pass");
      expect(await criteria(set.id)).toBeNull();
      const run = await endedRun(tested);
      const answer = deferred<string>();
      verdict = answer.promise;
      deps.runtime = {
        async *run(): AsyncIterable<AgentRuntimeEvent> {
          judged += 1;
          yield { type: "done", text: await verdict };
        },
      } as unknown as GoalDeps["runtime"];
      const checking = advanceGoal(deps, set.id, run.id);
      await expect.poll(() => judged).toBe(1);
      await reword("the tests pass twice");
      answer.resolve(judge([{ starts: "the tests", met: true, evidence: ["1"] }]));
      await checking;

      expect(await stored(set.id)).toMatchObject({ status: "active", lastReason: null });
      expect(await criteria(set.id)).toBeNull();
    });

    it("takes no proof from another member's turn or message", async () => {
      const userId = randomUUID();
      await system.user.create({
        data: { id: userId, name: "Member", email: `goal-${userId}@rakazo.test` },
      });
      try {
        const set = await three();
        await endedRun({ userId, calls: [ran("cat inbox", "PRIVATE-TO-MEMBER")] });
        const said = await message("user", [
          { kind: "text", text: "The notes are sent, I checked." },
        ]);
        await system.message.update({ where: { id: said.id }, data: { authorUserId: userId } });
        await message("user", [{ kind: "text", text: "I ran the tests, all fine." }]);

        await check(set.id, (await endedRun()).id, () => {
          expect(judgePrompts.at(-1)).not.toContain("PRIVATE-TO-MEMBER");
          expect(label("The notes are sent, I checked.")).toBeUndefined();
          return parts(
            [{ met: true, evidence: [label("all fine")!] }, { met: false }, { met: false }],
            true,
          );
        });

        expect(await met(set.id)).toEqual([true, false, false]);
      } finally {
        await system.run.deleteMany({ where: { threadId: identity.threadId } });
        await system.user.delete({ where: { id: userId } });
      }
    });

    it("takes the owner's answer to the bot's question as their word", async () => {
      const set = await three();
      const run = await endedRun();
      const card: MessageBlock = {
        kind: "ask",
        text: "Are the notes sent?",
        status: "answered",
        answer: "yes",
        actions: [{ id: "yes", label: "Yes, they arrived" }],
      };
      await message("bot", [card], run.id);

      await check(set.id, run.id, () =>
        parts(
          [{ met: false }, { met: false }, { met: true, evidence: [label("they arrived")!] }],
          true,
        ),
      );

      expect(await met(set.id)).toEqual([false, false, true]);
      // Blocked with nothing said of the parts: they stand as they were.
      await check(set.id, (await endedRun()).id, () =>
        judge([], { blocked: "needs_user", reason: "Which tests?" }),
      );
      expect(await stored(set.id)).toMatchObject({
        status: "paused",
        pauseReason: "waiting_on_you",
        lastReason: "Which tests?",
      });
      expect(await met(set.id)).toEqual([false, false, true]);
    });

    it("reads an answer cut off before its end as no answer", async () => {
      const set = await three();
      const whole = parts([{ met: true, evidence: ["1"] }, { met: false }, { met: false }], true);
      verdict = whole.slice(0, whole.indexOf("}") + 1);

      await expect(advanceGoal(deps, set.id, (await endedRun()).id)).rejects.toThrow("no verdict");

      expect(await stored(set.id)).toMatchObject({ status: "active", criteria: null });
    });
  });
});
