import { randomUUID } from "node:crypto";
import { goalAdvanceJob, goalAdvanceJobKey } from "@rakazo/adapter-kit";
import { GoalProgressSchema } from "@rakazo/contracts";
import type { PrismaClient, ProvisionedMessagingIdentity } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createRepos,
  pauseGoal,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
  setGoal,
  setGoalLimit,
} from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import type { ToolCall } from "../runs/tools/run-tool-gate.js";
import { goalTools } from "../runs/tools/run-tools-goals.js";
import { planTools } from "../runs/tools/run-tools-plan.js";
import { GraphileJobPublisher } from "../runs/wakeups/wakeup.js";
import { loadGoalActivity } from "./goal-activity.js";
import { goalRunNonce } from "./goal-advance.js";
import { goalSetRefusal } from "./goal-command.js";
import { listGoalProgress } from "./goal-progress.js";

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;

describePostgres("the goals a bot's panel lists (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let owner: ProvisionedMessagingIdentity;
  let stranger: ProvisionedMessagingIdentity;
  let child: { id: string; threadId: string };
  const addresses = [`panel-${randomUUID()}@rakazo.test`, `panel-${randomUUID()}@rakazo.test`];
  /** Past the ten minutes after which an active goal nothing advances counts as stalled. */
  const later = () => new Date(Date.now() + 11 * 60_000);

  beforeAll(async () => {
    db = createDb(url!);
    system = asSystem(db.prisma);
    const provision = (address: string) =>
      runAsSystem("goal panel fixture", () =>
        provisionMessagingIdentity(db.prisma, { provider: "email", address }),
      );
    // One at a time: the first account also sets up the deployment.
    owner = await provision(addresses[0]!);
    stranger = await provision(addresses[1]!);
    const actor = { ...owner, email: addresses[0]!, isDeploymentOwner: false };
    const created = await runAsTenant(owner, () =>
      createRepos(db.prisma).createBot(actor, {
        name: "Researcher",
        description: "",
        instructions: "",
        notifyOnFinish: true,
        parentBotId: owner.botId,
      }),
    );
    child = { id: created.id, threadId: created.threadId! };
  });
  beforeEach(async () => {
    const threads = [owner.threadId, child.threadId, stranger.threadId];
    await system.goal.deleteMany({ where: { threadId: { in: threads } } });
    await system.run.deleteMany({ where: { threadId: { in: threads } } });
  });
  afterAll(async () => {
    if (owner && stranger) {
      await system.messagingIdentity.deleteMany({ where: { address: { in: addresses } } });
      await system.organization.deleteMany({
        where: { id: { in: [owner.spaceId, stranger.spaceId] } },
      });
      await system.user.deleteMany({ where: { id: { in: [owner.userId, stranger.userId] } } });
    }
    if (db) {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  type Chat = { spaceId: string; userId: string; botId: string; threadId: string };
  const chatOf = ({ spaceId, userId, botId, threadId }: Chat): Chat => ({
    spaceId,
    userId,
    botId,
    threadId,
  });

  async function goal(chat: Chat) {
    const { goal: set } = await system.$transaction((tx) =>
      setGoal(tx, {
        ...chatOf(chat),
        sourceMessageId: null,
        condition: "every page loads",
        setBy: "user",
        maxTurns: 50,
      }),
    );
    return set;
  }

  // Parsed as the RPC's output is, so a row the contract refuses fails here.
  const list = async (botId: string, now?: Date) =>
    GoalProgressSchema.array().parse(
      await runAsTenant(owner, () => listGoalProgress(db.prisma, owner, botId, now)),
    );

  it("tells a goal nothing will advance from one waiting on its check", async () => {
    const lead = await goal(owner);
    const queue = new GraphileJobPublisher(db.pool);
    try {
      expect((await list(owner.botId))[0]).toMatchObject({ id: lead.id, state: "waiting" });
      expect((await list(owner.botId, later()))[0]).toMatchObject({ state: "stalled" });

      await queue.enqueue(goalAdvanceJob(lead.id, "run-checked", later()));
      expect((await list(owner.botId, later()))[0]).toMatchObject({ state: "waiting" });
    } finally {
      await queue.cancel(goalAdvanceJobKey(lead.id));
      await queue.close();
    }
  });

  it("does not call a goal whose turn waits for a usage limit to reset stalled", async () => {
    const lead = await goal(owner);
    const chat = chatOf(owner);
    const task = await system.task.create({ data: { ...chat, prompt: "work", status: "running" } });
    await system.run.create({
      data: {
        ...chat,
        taskId: task.id,
        trigger: "follow_up",
        clientNonce: goalRunNonce(lead.id, 1),
        status: "queued",
        checkpoint: "quota",
        wakeAt: new Date(Date.now() + 5 * 60 * 60_000),
      },
    });

    expect((await list(owner.botId, later()))[0]).toMatchObject({ id: lead.id, state: "working" });
  });

  it("lists the goals of the bots it created, working or paused", async () => {
    const childChat = { ...chatOf(owner), botId: child.id, threadId: child.threadId };
    const working = await goal(childChat);
    const task = await system.task.create({
      data: { ...childChat, prompt: "work", status: "running" },
    });
    await system.run.create({
      data: {
        ...childChat,
        taskId: task.id,
        trigger: "follow_up",
        status: "running",
      },
    });
    const paused = await goal(owner);
    await system.$transaction((tx) => pauseGoal(tx, paused, "turn_limit"));

    expect(await list(owner.botId, later())).toMatchObject([
      { id: paused.id, botId: owner.botId, state: "paused", pauseReason: "turn_limit" },
      {
        id: working.id,
        botId: child.id,
        botName: "Researcher",
        state: "working",
        pauseReason: null,
      },
    ]);
  });

  it("lists no goal in a chat the reader cannot open", async () => {
    // Another person's own Space, its bot linked to the reader's as if it had made it.
    await system.bot.update({ where: { id: stranger.botId }, data: { parentBotId: owner.botId } });
    await goal(stranger);

    expect(await list(owner.botId, later())).toEqual([]);
    expect(await list(stranger.botId, later())).toEqual([]);
  });

  it("shows a goal set in a private chat to that member alone", async () => {
    const chat = await system.thread.create({
      data: {
        spaceId: owner.spaceId,
        memberBotId: owner.botId,
        memberUserId: owner.userId,
        userId: owner.userId,
      },
    });
    await system.bot.update({
      where: { id: owner.botId },
      data: { conversationMode: "private" },
    });
    try {
      const shared = await goal(owner);
      const own = await goal({ ...chatOf(owner), threadId: chat.id });
      const other = { spaceId: owner.spaceId, userId: stranger.userId };
      // Read past row security, as a query that forgot the member filter would be.
      const listed = async (reader: typeof other) =>
        (await listGoalProgress(system, reader, owner.botId)).map((row) => row.id);
      expect(await listed(owner)).toEqual([own.id]);
      expect(await listed(other)).toEqual([]);
      await expect(loadGoalActivity(system, owner, { goalId: own.id })).resolves.toMatchObject({
        goal: { id: own.id },
      });
      for (const goalId of [own.id, shared.id])
        await expect(loadGoalActivity(system, other, { goalId })).rejects.toMatchObject({
          kind: "NOT_FOUND",
        });
      // Row security hides the private goal too, from a query with no filter of its own.
      const visibleTo = async (reader: typeof other) =>
        (await runAsTenant(reader, () => db.prisma.goal.findMany({ select: { id: true } })))
          .map((row) => row.id)
          .sort();
      expect(await visibleTo(owner)).toEqual([own.id, shared.id].sort());
      expect(await visibleTo(other)).toEqual([shared.id]);
    } finally {
      await system.bot.update({
        where: { id: owner.botId },
        data: { conversationMode: "shared" },
      });
      await system.thread.delete({ where: { id: chat.id } });
    }
  });

  it("shows a restricted bot's goal only to the people it is shared with", async () => {
    const other = { spaceId: owner.spaceId, userId: stranger.userId };
    const share = { ...other, botId: owner.botId };
    // Joining the organization also joins its first Space.
    const joined = {
      id: randomUUID(),
      organizationId: owner.spaceId,
      userId: stranger.userId,
      role: "member",
      createdAt: new Date(),
    };
    await system.member.create({ data: joined });
    const set = await goal(owner);
    const listed = async () =>
      (await runAsTenant(other, () => listGoalProgress(db.prisma, other, owner.botId))).map(
        (row) => row.id,
      );
    const refusal = () => system.$transaction((tx) => goalSetRefusal(tx, share, null, "npm test"));
    try {
      expect(await listed()).toEqual([set.id]);
      await system.bot.update({ where: { id: owner.botId }, data: { access: "selected" } });
      expect(await listed()).toEqual([]);
      await expect(
        runAsTenant(other, () => loadGoalActivity(db.prisma, other, { goalId: set.id })),
      ).rejects.toMatchObject({ kind: "NOT_FOUND" });
      expect(await refusal()).toMatch(/can edit this bot/);

      const member = await system.botMember.create({ data: { ...share, role: "user" } });
      expect(await listed()).toEqual([set.id]);
      // Its check command runs on the bot's computer after every turn, so using the bot is not enough.
      expect(await refusal()).toMatch(/can edit this bot/);
      await system.botMember.update({
        where: { botId_userId: { botId: member.botId, userId: member.userId } },
        data: { role: "editor" },
      });
      expect(await refusal()).toBeNull();
    } finally {
      await system.bot.update({ where: { id: owner.botId }, data: { access: "space" } });
      await system.member.delete({ where: { id: joined.id } });
    }
  });

  it("keeps a work plan's progress on the chat's active goal", async () => {
    const set = await goal(owner);
    const publishSpaceChange = vi.fn(async () => undefined);
    const ctx = {
      deps: { prisma: db.prisma, events: { publishSpaceChange } },
      run: { spaceId: owner.spaceId, userId: owner.userId },
      thread: { id: owner.threadId },
    } as unknown as RunContext;
    const call = {
      args: {
        steps: [
          { text: "Check the home page", done: true },
          { text: "Check the pricing page", done: false },
          { text: "Check the docs", done: false },
        ],
      },
      finish: async (result: unknown) => result,
    } as unknown as ToolCall;

    await runAsTenant(owner, () => planTools.work_plan!(ctx, call));

    expect((await list(owner.botId))[0]).toMatchObject({
      id: set.id,
      plan: { done: 1, total: 3, step: "Check the pricing page" },
    });
    expect(publishSpaceChange).toHaveBeenCalledWith(owner.spaceId, "goals");
  });

  it("lets the bot set and clear a goal only in its own chat, in a turn its owner started", async () => {
    const run = { spaceId: owner.spaceId, userId: owner.userId };
    const context = (extra: Record<string, unknown> = {}) =>
      ({
        deps: { prisma: db.prisma, events: { notify: async () => undefined } },
        run,
        bot: { id: owner.botId },
        thread: { id: owner.threadId, botId: owner.botId },
        source: { ownerStartedRun: true },
        ...extra,
      }) as unknown as RunContext;
    const call = {
      args: { condition: " All tests pass " },
      finish: async (result: unknown) => result,
    } as unknown as ToolCall;
    const use = (tool: "goal_set" | "goal_clear", ctx: RunContext) =>
      runAsTenant(owner, () => goalTools[tool]!(ctx, call));

    for (const elsewhere of [
      { source: { ownerStartedRun: false } },
      { run: { ...run, clientNonce: goalRunNonce("goal-1", 1) } },
      // A side chat belongs to a member, not to the bot's own chat.
      { thread: { id: owner.threadId, memberUserId: owner.userId } },
    ])
      expect(await use("goal_set", context(elsewhere))).toEqual({ error: expect.any(String) });
    expect(await system.goal.count({ where: { threadId: owner.threadId } })).toBe(0);

    expect(await use("goal_set", context())).toMatchObject({ set: true });
    expect(await system.goal.findUnique({ where: { threadId: owner.threadId } })).toMatchObject({
      condition: "All tests pass",
      setBy: "bot",
      userId: owner.userId,
    });

    expect(await use("goal_clear", context())).toEqual({ cleared: true });
    expect(await system.goal.count({ where: { threadId: owner.threadId } })).toBe(0);

    // A spending limit outlives both tools: neither a new condition nor clearing takes it away.
    const limited = await goal(owner);
    await system.$transaction((tx) => setGoalLimit(tx, limited, 500));
    const row = () => system.goal.findUnique({ where: { threadId: owner.threadId } });
    expect(await use("goal_set", context())).toMatchObject({ set: true });
    expect(await row()).toMatchObject({
      id: limited.id,
      condition: "All tests pass",
      limitCents: 500,
    });
    expect(await use("goal_clear", context())).toMatchObject({ stopped: true });
    expect(await row()).toMatchObject({ id: limited.id, status: "paused", limitCents: 500 });

    await system.goal.update({ where: { id: limited.id }, data: { pauseReason: "spend_limit" } });
    expect(await use("goal_set", context())).toEqual({ error: expect.any(String) });
    expect(await row()).toMatchObject({ status: "paused", pauseReason: "spend_limit" });
  });

  it("counts the criteria met, once a check has cut the goal into several", async () => {
    const lead = await goal(owner);
    expect((await list(owner.botId))[0]).toMatchObject({ criteria: null });
    const cut = (...texts: string[]) =>
      system.goal.update({
        where: { id: lead.id },
        data: {
          criteria: texts.map((text, index) => ({ text, met: index === 0, evidence: [] })),
        },
      });

    await cut("every page ", "loads");
    expect((await list(owner.botId))[0]).toMatchObject({ criteria: { met: 1, total: 2 } });

    // The pieces of another condition say nothing about this one.
    await cut("every link ", "works");
    expect((await list(owner.botId))[0]).toMatchObject({ criteria: null });
  });

  it("starts a goal that replaces another with no plan", async () => {
    const first = await goal(owner);
    await system.goal.update({
      where: { id: first.id },
      data: { planDone: 1, planTotal: 3, planStep: "Check the pricing page" },
    });

    await goal(owner);

    expect((await list(owner.botId))[0]).toMatchObject({ plan: null });
  });
});
