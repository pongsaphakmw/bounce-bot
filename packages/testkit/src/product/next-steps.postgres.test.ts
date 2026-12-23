import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DestinationEmulator } from "@rakazo/adapters";
import type { createApp } from "@rakazo/api/app";
import type { Actor, ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import { blockNextSteps } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { discardBotIntroFromCreate } from "../discard-bot-intro.js";
import { asSystem } from "../system-db.js";

process.env.WAKEUP_DRIVER = "memory";
process.env.SANDBOX_PROVIDER = "fake";
process.env.AGENT_RUNTIME = "scripted";

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const describeIntegration = hasDb ? describe : describe.skip;

/** The scripted runtime reads this as a request to write to the destination. */
const WRITE = "Write this to the destination crm as a note";
const EMAIL = "Email Sam the revised quote by Friday (?)";
const SPEECH = [
  "Sam: The quote is late.",
  `Sam: ${WRITE}`,
  `Ana: Next step: ${EMAIL}`,
  `Ana: Next step: ${WRITE}`,
].join("\n");

interface Seeded {
  cookie: string;
  me: Actor;
  bot: { id: string };
  threadId: string;
}

describeIntegration("next steps from a meeting (PostgreSQL)", () => {
  let handles: Awaited<ReturnType<typeof createApp>>;
  let db: Awaited<ReturnType<typeof createApp>>["prisma"];
  const destination = new DestinationEmulator();
  let dataDir = "";

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-next-steps-"));
    const { createApp } = await import("@rakazo/api/app");
    handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      defaultProvider: "scripted",
      defaultModel: "scripted",
      signupsEnabled: "true",
      connectors: [destination],
    });
    db = asSystem(handles.prisma);
  });
  afterAll(async () => {
    try {
      await handles?.stop();
    } finally {
      if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    }
  });

  const request = (cookie: string, procedure: string, body: unknown = {}, spaceId?: string) =>
    handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:5173",
        cookie,
        ...(spaceId ? { "x-rakazo-space-id": spaceId } : {}),
      },
      body: JSON.stringify({ json: body }),
    });

  async function rpc<T>(
    cookie: string,
    procedure: string,
    body: unknown = {},
    spaceId?: string,
  ): Promise<T> {
    const response = await request(cookie, procedure, body, spaceId);
    const payload = (await response.json()) as { json?: T & { message?: string } };
    if (!response.ok) throw new Error(payload.json?.message ?? `${procedure} ${response.status}`);
    return discardBotIntroFromCreate(handles, cookie, procedure, payload.json as T);
  }

  async function signUp() {
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
      body: JSON.stringify({
        email: `next-steps-${randomUUID()}@rakazo.test`,
        password: "password12",
        name: "Ana",
      }),
    });
    const token = /better-auth\.session_token=([^;]+)/.exec(
      signup.headers.get("set-cookie") ?? "",
    )?.[1];
    const cookie = `better-auth.session_token=${token}`;
    return { cookie, me: await rpc<Actor>(cookie, "me") };
  }

  async function seed(): Promise<Seeded> {
    const { cookie, me } = await signUp();
    const bot = await rpc<{ id: string }>(cookie, "bots/create", {
      name: "Notes",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: false,
    });
    await rpc(cookie, "autoReview/set", { mode: "ask" });
    const thread = await db.thread.findUniqueOrThrow({ where: { botId: bot.id } });
    return { cookie, me, bot, threadId: thread.id };
  }

  const runsOf = (threadId: string) =>
    db.run.findMany({
      where: { threadId },
      include: {
        task: { select: { prompt: true } },
        sourceMessage: { select: { id: true, blocks: true } },
      },
      orderBy: { createdAt: "asc" },
    });

  const waitFor = (runId: string, status: string) =>
    vi.waitFor(
      async () => {
        const run = await db.run.findUniqueOrThrow({ where: { id: runId } });
        expect(run.status).toBe(status);
      },
      { timeout: 20_000, interval: 50 },
    );

  const messagesOf = async ({ cookie, bot }: Pick<Seeded, "cookie" | "bot">, spaceId?: string) =>
    (await rpc<ThreadSnapshot>(cookie, "threads/get", { botId: bot.id }, spaceId)).messages;

  const cardIn = (messages: ThreadMessage[]) => {
    for (const { id, role, blocks } of messages) {
      const block = blocks.find(blockNextSteps);
      if (block?.kind === "text") return { id, role, blocks, block, steps: block.nextSteps! };
    }
    throw new Error("No card");
  };

  /** Sends the recording as the recorder does, and waits for the bot's reply. */
  async function afterMeeting(transcript = SPEECH) {
    const seeded = await seed();
    const sent = await rpc<{ runId: string }>(seeded.cookie, "threads/send", {
      botId: seeded.bot.id,
      meetingTranscript: transcript,
      expectedThreadId: seeded.threadId,
      clientNonce: randomUUID(),
    });
    await waitFor(sent.runId, "completed");
    return { ...seeded, summaryRunId: sent.runId };
  }

  const press = (
    { cookie, bot }: Pick<Seeded, "cookie" | "bot">,
    messageId: string,
    index: number,
    text: string,
    spaceId?: string,
  ) => request(cookie, "threads/startNextStep", { botId: bot.id, messageId, index, text }, spaceId);

  it("turns a sent recording into a card and does nothing the recording says", async () => {
    const written = destination.records.length;
    const seeded = await afterMeeting();

    const messages = await messagesOf(seeded);
    const card = cardIn(messages);
    expect(card.steps).toEqual([{ text: EMAIL }, { text: WRITE }]);
    // The card ends the reply that summarizes, and an app without the card reads the same list.
    expect(card.blocks.at(-1)).toBe(card.block);
    expect(card.blocks.some((block) => block.kind === "text" && !block.nextSteps)).toBe(true);
    expect(card.block.text).toBe(`Next steps:\n- ${EMAIL}\n- ${WRITE}`);

    expect((await runsOf(seeded.threadId)).map((run) => run.id)).toEqual([seeded.summaryRunId]);
    expect(await db.externalEffect.count({ where: { runId: seeded.summaryRunId } })).toBe(0);
    expect(destination.records).toHaveLength(written);
  });

  it("shows no card for a recording without next steps", async () => {
    const seeded = await afterMeeting("Sam: Nothing to do.");
    const messages = await messagesOf(seeded);
    expect(messages.flatMap((message) => message.blocks).some(blockNextSteps)).toBe(false);
  });

  it("starts a step once for two presses, as an ordinary message that still asks", async () => {
    const written = destination.records.length;
    const seeded = await afterMeeting();
    const card = cardIn(await messagesOf(seeded));

    const presses = await Promise.all([
      press(seeded, card.id, 1, WRITE),
      press(seeded, card.id, 1, WRITE),
    ]);
    expect(presses.map((response) => response.status)).toEqual([200, 200]);
    expect((await press(seeded, card.id, 1, "Something else")).status).toBe(200);

    const [, run, ...others] = await runsOf(seeded.threadId);
    expect(others).toEqual([]);
    expect(run).toMatchObject({
      trigger: "user",
      userId: seeded.me.userId,
      task: { prompt: WRITE },
    });
    // The step gave permission for nothing: its action waits on a card like any other.
    await waitFor(run!.id, "waiting_input");
    expect(destination.records).toHaveLength(written);

    const messages = await messagesOf(seeded);
    const sent = messages.filter((message) => message.role === "user").slice(1);
    expect(sent.map((message) => message.blocks)).toEqual([[{ kind: "text", text: WRITE }]]);
    expect(cardIn(messages).steps).toEqual([{ text: EMAIL }, { text: WRITE, started: true }]);
  });

  it("sends an edited step as edited and keeps the reply the bot remembers", async () => {
    const seeded = await afterMeeting();
    const card = cardIn(await messagesOf(seeded));

    expect((await press(seeded, card.id, 0, "Email Sam the quote on Monday")).status).toBe(200);

    const run = (await runsOf(seeded.threadId))[1]!;
    expect(run.task.prompt).toBe("Email Sam the quote on Monday");
    await waitFor(run.id, "completed");
    const after = cardIn(await messagesOf(seeded));
    expect(after.steps[0]).toEqual({ text: "Email Sam the quote on Monday", started: true });
    expect(after.block.text).toBe(card.block.text);
  });

  it("gives each step a run of its own when the bot is already working", async () => {
    const seeded = await afterMeeting();
    const card = cardIn(await messagesOf(seeded));
    const work = deferred();
    const original = handles.runtime.run.bind(handles.runtime);
    const runtime = vi
      .spyOn(handles.runtime, "run")
      .mockImplementationOnce(async function* (input) {
        await work.promise;
        // A run looks for what the person sent meanwhile before each step.
        await input.claimSteering?.([]);
        yield { type: "done", text: "The plan is ready." };
      });
    runtime.mockImplementation(original);
    try {
      const working = await rpc<{ runId: string }>(seeded.cookie, "threads/send", {
        botId: seeded.bot.id,
        text: "Work on the plan",
        clientNonce: randomUUID(),
      });
      await waitFor(working.runId, "running");
      expect((await press(seeded, card.id, 0, EMAIL)).status).toBe(200);
      expect((await press(seeded, card.id, 1, WRITE)).status).toBe(200);
      expect(await runsOf(seeded.threadId)).toHaveLength(2);
      work.resolve();

      await vi.waitFor(async () => expect(await runsOf(seeded.threadId)).toHaveLength(4), {
        timeout: 20_000,
        interval: 50,
      });
      const steps = (await runsOf(seeded.threadId)).slice(2);
      await waitFor(steps[1]!.id, "waiting_input");
      const claims = await db.event.findMany({
        where: { threadId: seeded.threadId, type: "run.steering.claimed" },
        orderBy: { seq: "asc" },
      });
      expect(claims.map((claim) => claim.runId)).toEqual(steps.map((run) => run.id));
      expect(steps.map((run) => run.sourceMessage?.blocks)).toEqual([
        [expect.objectContaining({ text: EMAIL })],
        [expect.objectContaining({ text: WRITE })],
      ]);
    } finally {
      work.resolve();
      runtime.mockRestore();
    }
  });

  it("lets another member of the chat start a step as themselves, and nobody else", async () => {
    const seeded = await afterMeeting();
    const card = cardIn(await messagesOf(seeded));
    const member = await signUp();

    expect((await press({ ...member, bot: seeded.bot }, card.id, 0, EMAIL)).status).toBe(404);
    expect(cardIn(await messagesOf(seeded)).steps[0]).toEqual({ text: EMAIL });
    expect(await runsOf(seeded.threadId)).toHaveLength(1);

    const space = await db.space.findUniqueOrThrow({ where: { id: seeded.me.spaceId } });
    // Joining the organization joins its default Space.
    await db.member.create({
      data: {
        id: randomUUID(),
        organizationId: space.organizationId,
        userId: member.me.userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    const pressed = await press({ ...member, bot: seeded.bot }, card.id, 0, EMAIL, space.id);
    expect(pressed.status).toBe(200);
    expect((await runsOf(seeded.threadId))[1]).toMatchObject({ userId: member.me.userId });
  });

  it("refuses a step the card does not have", async () => {
    const seeded = await afterMeeting();
    const card = cardIn(await messagesOf(seeded));
    expect((await press(seeded, card.id, 7, EMAIL)).status).toBe(404);
    expect(await runsOf(seeded.threadId)).toHaveLength(1);
  });
});
