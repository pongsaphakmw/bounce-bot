import { randomUUID } from "node:crypto";
import type { AgentRuntimeEvent } from "@rakazo/adapter-kit";
import type { HistoryToolStep, MessageBlock } from "@rakazo/contracts";
import { humanizeToolName } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createThreadMessageInTransaction,
  goalSelect,
  provisionMessagingIdentity,
  runAsSystem,
  setGoal,
} from "@rakazo/db";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import type { GoalDeps } from "./goal-advance.js";

export interface Judged {
  starts?: string;
  number?: number;
  in_chat?: boolean;
  met: boolean;
  evidence?: (string | number)[];
}
/** The judge's answer. `starts` cuts the condition in a first check; `number` names a criterion. */
export const judge = (
  criteria: Judged[],
  { reason = "", blocked = null }: { reason?: string; blocked?: string | null } = {},
) => JSON.stringify({ criteria, blocked, reason });

/** One kept call, in the shape a run hands its reply over in. */
export const call = (tool: string, args: object, result: string): HistoryToolStep => ({
  label: humanizeToolName(tool),
  tool,
  count: 1,
  calls: [{ arguments: JSON.stringify(args), result }],
  outcomes: { succeeded: 1 },
});

/** What checking a goal needs, with `answer` as the judge. */
export const goalDeps = (
  prisma: PrismaClient,
  answer: (request: { prompt: string; secrets?: string[] }) => string | Promise<string>,
) =>
  ({
    prisma,
    jobs: {
      enqueue: async () => undefined,
      cancel: async () => undefined,
      enqueueIn: async () => undefined,
    },
    events: { notify: async () => undefined },
    runtime: {
      async *run(request: Parameters<typeof answer>[0]): AsyncIterable<AgentRuntimeEvent> {
        yield { type: "done", text: await answer(request) };
      },
    },
    resolveModel: async () => ({ provider: "scripted", id: "scripted" }),
    secretStore: new EncryptedSecretStore("test-only-encryption-key"),
  }) as unknown as GoalDeps;

/** A bot's chat, emptied before each test, with a goal and the turns that worked on it. */
export function goalChat(databaseUrl: string) {
  const address = `goal-${randomUUID()}@rakazo.test`;
  const chat = {} as {
    db: ReturnType<typeof createDb>;
    system: PrismaClient;
    identity: { userId: string; spaceId: string; botId: string; threadId: string };
  };
  beforeAll(async () => {
    chat.db = createDb(databaseUrl);
    chat.system = asSystem(chat.db.prisma);
    const { userId, spaceId, botId, threadId } = await runAsSystem("goal fixture", () =>
      provisionMessagingIdentity(chat.db.prisma, { provider: "email", address }),
    );
    chat.identity = { userId, spaceId, botId, threadId };
  });
  beforeEach(async () => {
    const where = { threadId: chat.identity.threadId };
    await chat.system.goal.deleteMany({ where });
    await chat.system.run.deleteMany({ where });
    await chat.system.message.deleteMany({ where });
  });
  afterAll(async () => {
    const { db, system, identity } = chat;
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
    const { system, identity } = chat;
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
    const { system, identity } = chat;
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
      /** Null for a reply made only of its steps. */
      reply?: string | null;
      usedTools?: boolean;
      stepLabel?: string;
      /** What its tools were sent and returned, as a reply keeps them. */
      calls?: HistoryToolStep[];
      userId?: string;
    } = {},
  ) {
    const { system, identity } = chat;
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
    const { reply = "I checked the home page." } = options;
    const blocks: MessageBlock[] = reply === null ? [] : [{ kind: "text", text: reply }];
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
    chat.system.goal.findUnique({ where: { id: goalId }, select: goalSelect });
  const queuedRuns = () =>
    chat.system.run.findMany({
      where: { threadId: chat.identity.threadId, status: "queued" },
      include: { task: { select: { prompt: true } } },
    });
  return { chat, message, goal, endedRun, stored, queuedRuns };
}
