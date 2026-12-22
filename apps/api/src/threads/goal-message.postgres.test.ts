import { randomUUID } from "node:crypto";
import type { PrismaClient, ProvisionedMessagingIdentity } from "@rakazo/db";
import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sendThreadMessage } from "./thread-dispatch.js";
import { resolveThreadTarget } from "./thread-target.js";

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;

describePostgres("a /goal message in a bot's chat (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let owner: ProvisionedMessagingIdentity;
  let other: ProvisionedMessagingIdentity;
  const addresses = [`goal-${randomUUID()}@rakazo.test`, `goal-${randomUUID()}@rakazo.test`];

  beforeAll(async () => {
    db = createDb(url!);
    system = asSystem(db.prisma);
    const provision = (address: string) =>
      runAsSystem("goal message fixture", () =>
        provisionMessagingIdentity(db.prisma, { provider: "email", address }),
      );
    // One at a time: the first account also sets up the deployment.
    owner = await provision(addresses[0]!);
    other = await provision(addresses[1]!);
  });
  beforeEach(async () => {
    const { threadId } = owner;
    await system.goal.deleteMany({ where: { threadId } });
    await system.run.deleteMany({ where: { threadId } });
    await system.message.deleteMany({ where: { threadId } });
  });
  afterAll(async () => {
    if (owner && other) {
      await system.messagingIdentity.deleteMany({ where: { address: { in: addresses } } });
      await system.organization.deleteMany({
        where: { id: { in: [owner.spaceId, other.spaceId] } },
      });
      await system.user.deleteMany({ where: { id: { in: [owner.userId, other.userId] } } });
    }
    if (db) {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  /** Sends the message and returns the task of the turn it started, which it then ends. */
  async function send(text: string): Promise<string> {
    const { userId, spaceId, botId, threadId } = owner;
    const actor = { userId, spaceId, email: "goal@example.test", isDeploymentOwner: false };
    const jobs = { enqueue: async () => {}, enqueueIn: async () => {} } as never;
    const events = { notify: async () => {}, publishSpaceChange: async () => {} } as never;
    await runAsTenant(actor, async () => {
      const target = await resolveThreadTarget(db.prisma, actor, { botId });
      await sendThreadMessage(
        { prisma: db.prisma, jobs, sandbox: {} as never, events },
        actor,
        target,
        { text, clientNonce: randomUUID() },
      );
    });
    const run = await system.run.findFirstOrThrow({
      where: { threadId, status: "queued" },
      include: { task: { select: { prompt: true } } },
    });
    await system.run.update({ where: { id: run.id }, data: { status: "completed" } });
    return run.task.prompt;
  }
  const goal = () => system.goal.findUnique({ where: { threadId: owner.threadId } });

  it("sets the goal and has the bot confirm it before any work", async () => {
    const prompt = await send("/goal Every page loads\nand no link is broken\nverify: pnpm test");

    expect(await goal()).toMatchObject({
      condition: "Every page loads\nand no link is broken",
      verifyCommand: "pnpm test",
      userId: owner.userId,
      botId: owner.botId,
      setBy: "user",
      status: "active",
      turns: 0,
    });
    expect(prompt).toContain("Before any work, confirm it once: call ask_user");
    expect(prompt).toContain("Every page loads");
  });

  it("stops, resumes and clears the goal between its turns", async () => {
    await send("/goal Every page loads");

    expect(await send("stop")).toContain("The user stopped this chat's goal");
    expect(await goal()).toMatchObject({ status: "paused", pauseReason: "stopped" });

    expect(await send("/goal")).toContain("It is paused");

    // Agreed already, so a resumed goal goes straight to work.
    const resumed = await send("/goal resume");
    expect(resumed).toContain("Work toward it now");
    expect(resumed).not.toContain("confirm it once");
    expect(await goal()).toMatchObject({ status: "active", pauseReason: null });

    expect(await send("/goal clear")).toContain("The user cleared this chat's goal");
    expect(await goal()).toBeNull();
  });

  it("leaves the goal alone for an ordinary message", async () => {
    await send("/goal Every page loads");
    const before = await goal();

    expect(await send("How far along are you?")).toBe("How far along are you?");
    expect(await goal()).toEqual(before);
  });

  it("lets only the person who set the goal change it", async () => {
    await send("/goal Every page loads");
    await system.goal.updateMany({
      where: { threadId: owner.threadId },
      data: { userId: other.userId },
    });
    const before = await goal();

    for (const text of ["/goal Something else", "/goal resume", "/goal clear"])
      expect(await send(text)).toContain("only they can change it");
    expect(await goal()).toEqual(before);
  });
});
