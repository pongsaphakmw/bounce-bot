import { randomUUID } from "node:crypto";
import type { GoalActivityCursor, HistoryToolStep, MessageBlock } from "@rakazo/contracts";
import { GoalActivitySchema } from "@rakazo/contracts";
import type { PrismaClient, ProvisionedMessagingIdentity } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createThreadMessageInTransaction,
  pauseGoal,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
  setGoal,
} from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadGoalActivity } from "./goal-activity.js";
import { goalRunNonce } from "./goal-advance.js";

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;

const PRIVATE = "PRIVATE-TOOL-OUTPUT";

describePostgres("a goal's activity log (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let owner: ProvisionedMessagingIdentity;
  let stranger: ProvisionedMessagingIdentity;
  const addresses = [
    `activity-${randomUUID()}@rakazo.test`,
    `activity-${randomUUID()}@rakazo.test`,
  ];

  beforeAll(async () => {
    db = createDb(url!);
    system = asSystem(db.prisma);
    const provision = (address: string) =>
      runAsSystem("goal activity fixture", () =>
        provisionMessagingIdentity(db.prisma, { provider: "email", address }),
      );
    // One at a time: the first account also sets up the deployment.
    owner = await provision(addresses[0]!);
    stranger = await provision(addresses[1]!);
  });
  beforeEach(async () => {
    const threads = [owner.threadId, stranger.threadId];
    await system.goal.deleteMany({ where: { threadId: { in: threads } } });
    await system.run.deleteMany({ where: { threadId: { in: threads } } });
    // Earlier cases date their rows ahead of the clock.
    await system.message.deleteMany({
      where: { threadId: { in: threads }, role: { in: ["bot", "system"] } },
    });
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

  async function goal(
    chat: Chat,
    setBy: { sourceMessageId: string; by: "bot" } | null = null,
    condition = "the test suite passes",
  ) {
    const { goal: set } = await system.$transaction((tx) =>
      setGoal(tx, {
        ...chatOf(chat),
        sourceMessageId: setBy?.sourceMessageId ?? null,
        condition,
        setBy: setBy?.by ?? "user",
        maxTurns: 50,
      }),
    );
    return set;
  }

  /** A run in the chat, started `at`, ending as `status` with one reply holding `blocks`. */
  async function run(
    chat: Chat,
    at: Date,
    end: {
      status: string;
      trigger?: string;
      clientNonce?: string;
      sourceMessageId?: string;
      blocks?: MessageBlock[];
    },
  ) {
    const task = await system.task.create({
      data: { ...chatOf(chat), prompt: "work", status: "running" },
    });
    const created = await system.run.create({
      data: {
        ...chatOf(chat),
        taskId: task.id,
        trigger: end.trigger ?? "user",
        status: "running",
        clientNonce: end.clientNonce,
        sourceMessageId: end.sourceMessageId,
        createdAt: at,
      },
    });
    if (end.blocks) {
      const blocks = end.blocks;
      // As a run writes its reply: the kept calls move out of the blocks into their own column.
      await system.$transaction((tx) =>
        createThreadMessageInTransaction(tx, {
          threadId: chat.threadId,
          botId: chat.botId,
          role: "bot",
          runId: created.id,
          blocks,
        }),
      );
    }
    await system.run.update({ where: { id: created.id }, data: { status: end.status } });
    return created;
  }

  const shell = (command: string, ended: { result?: string; failed?: true } = {}) => ({
    arguments: JSON.stringify({ command, timeout: 120 }),
    ...ended,
  });
  const stepsBlock = (...steps: HistoryToolStep[]): MessageBlock => ({ kind: "steps", steps });
  const later = (from: Date, seconds: number) => new Date(from.getTime() + seconds * 1000);

  // Parsed as the RPC's output is, so a page the contract refuses fails here.
  const read = async (goalId: string, before?: GoalActivityCursor) =>
    GoalActivitySchema.parse(
      await runAsTenant(owner, () => loadGoalActivity(db.prisma, owner, { goalId, before })),
    );

  it("lists the goal's changes and its chat's runs, each call worded as the chat showed it", async () => {
    const set = await goal(owner);
    const kickoff = await run(owner, later(set.createdAt, 1), {
      status: "completed",
      blocks: [
        stepsBlock(
          {
            label: "Shell",
            tool: "shell",
            count: 2,
            calls: [
              shell("pnpm test", { result: `${PRIVATE} 3 failed`, failed: true }),
              shell("pnpm test --filter web", { result: PRIVATE }),
            ],
            outcomes: { succeeded: 1, failed: 1 },
          },
          {
            label: "Write file",
            tool: "write_file",
            count: 1,
            calls: [
              {
                arguments: JSON.stringify({ path: "notes.md", content: "ARGUMENT-NOT-SHOWN" }),
                result: PRIVATE,
              },
            ],
            outcomes: { succeeded: 1 },
          },
        ),
        { kind: "text", text: "Two tests still fail." },
      ],
    });
    const turn = await run(owner, later(set.createdAt, 3), {
      status: "cancelled",
      trigger: "follow_up",
      clientNonce: goalRunNonce(set.id, 1),
      blocks: [
        stepsBlock({
          label: "Shell",
          tool: "shell",
          count: 2,
          calls: [shell("pnpm build", { result: PRIVATE }), shell("pnpm test")],
          outcomes: { succeeded: 1, stopped: 1 },
        }),
      ],
    });
    await system.$transaction((tx) => pauseGoal(tx, set, "stopped"));
    const pause = await system.message.findFirstOrThrow({
      where: { threadId: owner.threadId, role: "system" },
      orderBy: { seq: "desc" },
    });
    await system.message.update({
      where: { id: pause.id },
      data: { createdAt: later(set.createdAt, 4) },
    });

    const activity = await read(set.id);

    expect(activity.goal).toMatchObject({
      id: set.id,
      condition: "the test suite passes",
      verifyCommand: null,
      state: "paused",
      pauseReason: "stopped",
    });
    expect(activity.entries).toEqual([
      expect.objectContaining({ kind: "event", change: "paused", pauseReason: "stopped" }),
      {
        kind: "run",
        id: turn.id,
        at: later(set.createdAt, 3).toISOString(),
        turn: 1,
        status: "cancelled",
        calls: [
          {
            name: "Shell",
            activity: "Running: pnpm build",
            command: "pnpm build",
            outcome: "succeeded",
            count: 1,
          },
          {
            name: "Shell",
            activity: "Running: pnpm test",
            command: "pnpm test",
            outcome: "stopped",
            count: 1,
          },
        ],
      },
      {
        kind: "run",
        id: kickoff.id,
        at: later(set.createdAt, 1).toISOString(),
        turn: null,
        status: "completed",
        calls: [
          {
            name: "Shell",
            activity: "Running: pnpm test",
            command: "pnpm test",
            outcome: "failed",
            count: 1,
          },
          {
            name: "Shell",
            activity: "Running: pnpm test --filter web",
            command: "pnpm test --filter web",
            outcome: "succeeded",
            count: 1,
          },
          {
            name: "Write file",
            activity: "Writing notes.md",
            command: null,
            outcome: "succeeded",
            count: 1,
          },
        ],
      },
      // The change that set the goal is written with it, so it falls inside the goal's time.
      expect.objectContaining({ kind: "event", change: "set" }),
    ]);
    const json = JSON.stringify(activity);
    expect(json).not.toContain(PRIVATE);
    expect(json).not.toContain("ARGUMENT-NOT-SHOWN");
    expect(json).not.toContain("timeout");
  });

  it("names the calls of a run that showed no activity while it ran by their steps alone", async () => {
    const set = await goal(owner);
    await run(owner, later(set.createdAt, 1), {
      status: "completed",
      trigger: "routine",
      blocks: [
        stepsBlock({
          label: "Shell",
          tool: "shell",
          count: 3,
          calls: [shell("pnpm test"), shell("pnpm lint"), shell("pnpm build")],
          outcomes: { succeeded: 2, failed: 1 },
        }),
      ],
    });

    const [latest] = (await read(set.id)).entries;

    expect(latest).toMatchObject({
      kind: "run",
      calls: [
        { name: "Shell", activity: null, command: null, outcome: "succeeded", count: 2 },
        { name: "Shell", activity: null, command: null, outcome: "failed", count: 1 },
      ],
    });
    expect(JSON.stringify(latest)).not.toContain("pnpm");
  });

  it("shows each criterion with what met it, worded as the log words it", async () => {
    const parts = [
      "the tests pass, ",
      "the site is up, ",
      "I like the copy, ",
      "you have summed it up, ",
      "and lint is clean",
    ];
    const set = await goal(owner, null, parts.join(""));
    const reply = (end: Partial<Parameters<typeof run>[2]>, command: string) =>
      run(owner, later(set.createdAt, 1), {
        status: "completed",
        blocks: [
          stepsBlock({
            label: "Shell",
            tool: "shell",
            count: 1,
            calls: [shell(command, { result: PRIVATE })],
            outcomes: { succeeded: 1 },
          }),
        ],
        ...end,
      });
    const messageOf = async (of: { id: string }) =>
      (await system.message.findFirstOrThrow({ where: { runId: of.id } })).id;
    const shown = await messageOf(await reply({}, "pnpm test"));
    const hidden = await messageOf(await reply({ trigger: "routine" }, "curl site.test"));
    const card: MessageBlock = {
      kind: "ask",
      text: "Good copy?",
      status: "answered",
      answer: "Yes",
    };
    const answered = await messageOf(await reply({ blocks: [card] }, ""));
    const summary = `In short: ${"it works. ".repeat(40)}`;
    const summed = await messageOf(
      await reply(
        { blocks: [stepsBlock({ label: "Shell", count: 1 }), { kind: "text", text: summary }] },
        "",
      ),
    );
    const said = await system.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId: owner.threadId,
        role: "user",
        authorUserId: owner.userId,
        blocks: [{ kind: "text", text: "The copy reads well." }],
      }),
    );
    const evidence = [
      [
        { kind: "call", messageId: shown, call: 0 },
        { kind: "call", messageId: "gone", call: 0 },
      ],
      [{ kind: "call", messageId: hidden, call: 0 }],
      [
        { kind: "message", messageId: said.id },
        { kind: "message", messageId: answered },
      ],
      [{ kind: "reply", messageId: summed }],
      [],
    ];
    await system.goal.update({
      where: { id: set.id },
      data: {
        criteria: parts.map((text, index) => ({
          text,
          met: index < 4,
          evidence: evidence[index]!,
        })),
      },
    });

    const { goal: detail } = await read(set.id);

    const call = { name: "Shell", outcome: "succeeded", count: 1 };
    expect(detail.criteria).toEqual([
      {
        text: "the tests pass,",
        met: true,
        evidence: [
          {
            kind: "call",
            call: { ...call, activity: "Running: pnpm test", command: "pnpm test" },
          },
        ],
      },
      {
        text: "the site is up,",
        met: true,
        evidence: [{ kind: "call", call: { ...call, activity: null, command: null } }],
      },
      {
        text: "I like the copy,",
        met: true,
        evidence: [
          { kind: "message", text: "The copy reads well." },
          { kind: "message", text: "Good copy?\nYes" },
        ],
      },
      {
        text: "you have summed it up,",
        met: true,
        evidence: [{ kind: "message", text: summary.slice(0, 200) }],
      },
      { text: "and lint is clean", met: false, evidence: [] },
    ]);
    expect(JSON.stringify(detail)).not.toContain(PRIVATE);

    // One criterion is the goal itself, which is shown already.
    await system.goal.update({
      where: { id: set.id },
      data: { criteria: [{ text: parts.join(""), met: false, evidence: [] }] },
    });
    expect((await read(set.id)).goal.criteria).toBeNull();
  });

  it("includes the turn that set a goal the bot set, though it started first", async () => {
    const asked = await system.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId: owner.threadId,
        role: "user",
        authorUserId: owner.userId,
        blocks: [{ kind: "text", text: "Keep going until the tests pass." }],
      }),
    );
    const turn = await run(owner, new Date(Date.now() - 5_000), {
      status: "running",
      sourceMessageId: asked.id,
    });
    const set = await goal(owner, { sourceMessageId: asked.id, by: "bot" });

    const { entries } = await read(set.id);

    expect(entries.map((entry) => entry.id)).toContain(turn.id);
  });

  it("pages by run, with the goal's changes on the page they fall between", async () => {
    const set = await goal(owner);
    for (let second = 1; second <= 31; second += 1)
      await run(owner, later(set.createdAt, second), { status: "completed" });

    const first = await read(set.id);
    const rest = await read(set.id, first.nextCursor!);

    expect(first.entries).toHaveLength(30);
    expect(first.entries.every((entry) => entry.kind === "run")).toBe(true);
    expect(first.nextCursor).toMatchObject({ createdAt: later(set.createdAt, 2).toISOString() });
    expect(rest.entries).toEqual([
      expect.objectContaining({ kind: "run", at: later(set.createdAt, 1).toISOString() }),
      expect.objectContaining({ kind: "event", change: "set" }),
    ]);
    expect(rest.nextCursor).toBeNull();
  });

  it("finds no goal in a chat the reader cannot open", async () => {
    const theirs = await goal(stranger);

    await expect(read(theirs.id)).rejects.toMatchObject({ name: "ClientError", code: "NOT_FOUND" });
  });
});
