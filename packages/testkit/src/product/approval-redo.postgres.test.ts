import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BackgroundJob } from "@rakazo/adapter-kit";
import { DestinationEmulator } from "@rakazo/adapters";
import type { createApp } from "@rakazo/api/app";
import type { MessageBlock } from "@rakazo/contracts";
import { saveStandingApproval, storedMessageBlocks } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { discardBotIntroFromCreate } from "../discard-bot-intro.js";
import { asSystem } from "../system-db.js";

process.env.WAKEUP_DRIVER = "memory";
process.env.SANDBOX_PROVIDER = "fake";
process.env.AGENT_RUNTIME = "scripted";

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const describeIntegration = hasDb ? describe : describe.skip;

/** The scripted runtime reads this as a request to write to the destination. */
const PROMPT = "write this to the destination crm as a note";

type Ask = Extract<MessageBlock, { kind: "ask" }>;

describeIntegration("expired cards on runs nobody watches (PostgreSQL)", () => {
  let handles: Awaited<ReturnType<typeof createApp>>;
  let db: Awaited<ReturnType<typeof createApp>>["prisma"];
  const destination = new DestinationEmulator();
  let dataDir = "";
  const scheduled: BackgroundJob[] = [];

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-approval-redo-"));
    const { createApp } = await import("@rakazo/api/app");
    handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      defaultProvider: "scripted",
      defaultModel: "scripted",
      connectors: [destination],
    });
    db = asSystem(handles.prisma);
  });
  beforeEach(() => {
    const enqueueIn = handles.jobs.enqueueIn.bind(handles.jobs);
    vi.spyOn(handles.jobs, "enqueueIn").mockImplementation((tx, job) => {
      if (job.name === "approval.expire") scheduled.push(job);
      return enqueueIn(tx, job);
    });
  });
  afterEach(() => {
    scheduled.length = 0;
  });
  afterAll(async () => {
    try {
      await handles?.stop();
    } finally {
      if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    }
  });

  async function request(cookie: string, procedure: string, body: unknown = {}) {
    return handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173", cookie },
      body: JSON.stringify({ json: body }),
    });
  }

  async function rpc<T>(cookie: string, procedure: string, body: unknown = {}): Promise<T> {
    const response = await request(cookie, procedure, body);
    const payload = (await response.json()) as { json?: T & { message?: string } };
    if (!response.ok) throw new Error(payload.json?.message ?? `${procedure} ${response.status}`);
    return discardBotIntroFromCreate(handles, cookie, procedure, payload.json as T);
  }

  /** A queued run of one member's bot, as a routine or a person would start it. */
  async function seed(trigger: string, prompt = PROMPT, clientNonce?: string) {
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
      body: JSON.stringify({
        email: `redo-${randomUUID()}@rakazo.test`,
        password: "password12",
        name: "Redo",
      }),
    });
    const token = /better-auth\.session_token=([^;]+)/.exec(
      signup.headers.get("set-cookie") ?? "",
    )?.[1];
    const cookie = `better-auth.session_token=${token}`;
    const me = await rpc<{ userId: string; spaceId: string }>(cookie, "me");
    const bot = await rpc<{ id: string }>(cookie, "bots/create", {
      name: "Redo",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: false,
    });
    await rpc(cookie, "autoReview/set", { mode: "ask" });
    const thread = await db.thread.findUniqueOrThrow({ where: { botId: bot.id } });
    const work = {
      spaceId: me.spaceId,
      botId: bot.id,
      threadId: thread.id,
      userId: me.userId,
    };
    const task = await db.task.create({ data: { ...work, prompt, status: "queued" } });
    const run = await db.run.create({
      data: { ...work, taskId: task.id, status: "queued", trigger, clientNonce },
    });
    await handles.jobs.enqueue({ name: "run.continue", payload: { runId: run.id } });
    return { cookie, me, bot, thread, run };
  }

  const waitFor = (runId: string, status: string) =>
    vi.waitFor(
      async () => {
        const run = await db.run.findUniqueOrThrow({ where: { id: runId } });
        expect(run.status).toBe(status);
      },
      { timeout: 20_000, interval: 50 },
    );

  async function cardOf(runId: string) {
    const messages = await db.message.findMany({ where: { runId, role: "bot" } });
    for (const message of messages) {
      const ask = storedMessageBlocks(message).find((block): block is Ask => block.kind === "ask");
      if (ask) return { id: message.id, ask };
    }
    throw new Error("No card");
  }

  /** Runs the job the pause scheduled, as if its window had passed. */
  async function expire() {
    const job = scheduled.at(-1);
    if (!job) throw new Error("No expiry was scheduled");
    await handles.jobs.enqueue({ ...job, availableAt: undefined });
  }

  async function expiredApproval() {
    const seeded = await seed("routine");
    await waitFor(seeded.run.id, "waiting_input");
    await expire();
    await waitFor(seeded.run.id, "completed");
    return { ...seeded, card: await cardOf(seeded.run.id) };
  }

  const press = (
    seeded: { cookie: string; bot: { id: string }; card: { id: string } },
    text = PROMPT,
  ) =>
    request(seeded.cookie, "threads/redoSkipped", {
      botId: seeded.bot.id,
      messageId: seeded.card.id,
      text,
    });

  const redoRuns = (threadId: string) =>
    db.run.findMany({ where: { threadId, redoOfEffectId: { not: null } } });

  it.each(["ask", "never"])(
    "asks again for the skipped step in %s mode, despite an always-allow rule",
    async (mode) => {
      const written = destination.records.length;
      const seeded = await expiredApproval();
      expect(seeded.card.ask).toMatchObject({ expired: true, redoUserId: seeded.me.userId });
      expect(destination.records).toHaveLength(written);
      const activity = async () => {
        const { runs } = await rpc<{ runs: Array<{ runId: string; outcome?: unknown }> }>(
          seeded.cookie,
          "runs/list",
          { filter: "recent" },
        );
        return runs.find((run) => run.runId === seeded.run.id);
      };
      await expect(activity()).resolves.toMatchObject({ outcome: { kind: "skipped", count: 1 } });
      await saveStandingApproval(
        db,
        { userId: seeded.me.userId, spaceId: seeded.me.spaceId },
        { matchKind: "tool", matchValue: "destination.write" },
      );
      await rpc(seeded.cookie, "autoReview/set", { mode });
      const prompts: string[] = [];
      const original = handles.runtime.run.bind(handles.runtime);
      const runtime = vi.spyOn(handles.runtime, "run").mockImplementation((input, context) => {
        prompts.push(input.prompt);
        return original(input, context);
      });
      try {
        const { json } = (await (await press(seeded)).json()) as { json: { runId: string } };
        await waitFor(json.runId, "waiting_input");
        expect(destination.records).toHaveLength(written);
        expect(prompts[0]).toContain('<skipped_step tool="destination.write">');
        const next = await cardOf(json.runId);
        expect(next.ask.status).toBe("pending");
        expect((await cardOf(seeded.run.id)).ask).toMatchObject({ redone: true, expired: true });
        // The chat now waits on the new card, so the earlier run is not shown as done.
        const skipped = await activity();
        expect(skipped?.outcome).toEqual({ kind: "needs_input" });

        // A second press is the same turn.
        await expect((await press(seeded)).json()).resolves.toEqual({ json });
        expect(await redoRuns(seeded.thread.id)).toHaveLength(1);

        await rpc(seeded.cookie, "threads/answer", {
          botId: seeded.bot.id,
          runId: json.runId,
          messageId: next.id,
          answer: "allow",
        });
        await waitFor(json.runId, "completed");
        expect(destination.records).toHaveLength(written + 1);
        const effects = await db.externalEffect.findMany({
          where: { runId: seeded.run.id, kind: "destination.write" },
        });
        expect(effects.map((effect) => effect.status)).toEqual(["denied"]);
        // Pressing created no rule; only the one saved above exists.
        expect(await db.userActionApprovalRule.count({ where: { userId: seeded.me.userId } })).toBe(
          1,
        );
      } finally {
        runtime.mockRestore();
      }
    },
  );

  it("asks before the skipped tool runs again, even one that needs no approval", async () => {
    const seeded = await expiredApproval();
    // As for a step that asked only because nobody was watching its run.
    await db.externalEffect.updateMany({
      where: { runId: seeded.run.id, kind: "destination.write" },
      data: { kind: "list_files" },
    });

    const { json } = (await (await press(seeded, "silent routine fixture")).json()) as {
      json: { runId: string };
    };

    await waitFor(json.runId, "waiting_input");
    expect((await cardOf(json.runId)).ask.status).toBe("pending");
  });

  it("starts one turn for two presses at once", async () => {
    const seeded = await expiredApproval();
    const responses = await Promise.all([press(seeded), press(seeded)]);
    const [first, second] = await Promise.all(responses.map((response) => response.json()));

    expect(second).toEqual(first);
    expect(await redoRuns(seeded.thread.id)).toHaveLength(1);
    expect(await db.message.count({ where: { threadId: seeded.thread.id, role: "user" } })).toBe(1);
  });

  it("refuses someone who could not have answered, an archived bot and a cleared chat", async () => {
    const other = await expiredApproval();
    await db.run.update({ where: { id: other.run.id }, data: { userId: "another-member" } });
    expect((await press(other)).status).toBeGreaterThanOrEqual(400);

    const archived = await expiredApproval();
    await rpc(archived.cookie, "bots/archive", { botId: archived.bot.id });
    expect((await press(archived)).status).toBeGreaterThanOrEqual(400);

    const cleared = await expiredApproval();
    await rpc(cleared.cookie, "threads/clear", { botId: cleared.bot.id });
    expect((await press(cleared)).status).toBeGreaterThanOrEqual(400);

    for (const seeded of [other, archived, cleared]) {
      expect(await redoRuns(seeded.thread.id)).toHaveLength(0);
    }
  });

  it("lets an unanswered question expire and tells the bot it was not a yes", async () => {
    const seeded = await seed("routine", "ask me which city to check");
    await waitFor(seeded.run.id, "waiting_input");
    // The scripted runtime would ask again on anything but an answer.
    vi.spyOn(handles.runtime, "run").mockImplementation(async function* () {
      yield { type: "done", text: "Nobody told me which city." };
    });
    await expire();
    await waitFor(seeded.run.id, "completed");

    const card = await cardOf(seeded.run.id);
    expect(card.ask).toMatchObject({ status: "answered", expired: true, answer: "" });
    expect(card.ask.redoUserId).toBeUndefined();
    const run = await db.run.findUniqueOrThrow({
      where: { id: seeded.run.id },
      include: { task: true },
    });
    expect(run.task.prompt).toContain("That is not a yes");
    expect((await press({ ...seeded, card })).status).toBeGreaterThanOrEqual(400);
  });

  it.each([
    { label: "a chat someone is in", trigger: "user", nonce: undefined },
    {
      label: "a daily check-in",
      trigger: "routine",
      nonce: `strategic-initiative:${randomUUID()}`,
    },
  ])("keeps a question open in $label", async ({ trigger, nonce }) => {
    const seeded = await seed(trigger, "ask me which city to check", nonce);
    await waitFor(seeded.run.id, "waiting_input");

    expect(scheduled).toEqual([]);
  });
});
