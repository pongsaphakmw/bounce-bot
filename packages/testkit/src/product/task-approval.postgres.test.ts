import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ComposioConnector,
  DestinationEmulator,
  FakeComposioClient,
  FakeWebProvider,
} from "@rakazo/adapters";
import type { createApp } from "@rakazo/api/app";
import type { MessageBlock } from "@rakazo/contracts";
import { ALLOW_FOR_TASK_ANSWER } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { runAsSystem, storedMessageBlocks } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { discardBotIntroFromCreate } from "../discard-bot-intro.js";
import { sessionCookieHeader } from "../index.js";
import { asSystem } from "../system-db.js";

process.env.WAKEUP_DRIVER = "memory";
process.env.SANDBOX_PROVIDER = "fake";
process.env.AGENT_RUNTIME = "scripted";

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const describeIntegration = hasDb ? describe : describe.skip;

type Ask = Extract<MessageBlock, { kind: "ask" }>;
type Call = { name: string; args: Record<string, unknown> };

const WRITE = "destination.write";
const write = (title: string): Call => ({ name: WRITE, args: { collection: "crm", title } });
const fetchPage = (url: string): Call => ({ name: "web_fetch", args: { url } });
const DRAFT = "GMAIL_CREATE_EMAIL_DRAFT";
const batch = (...tools: string[]): Call => ({
  name: "COMPOSIO_MULTI_EXECUTE_TOOL",
  args: {
    tools: tools.map((tool_slug, index) => ({
      tool_slug,
      arguments: { subject: `${tool_slug} ${index} of ${tools.length} ${randomUUID()}` },
    })),
  },
});

describeIntegration("Allow for this task (PostgreSQL)", () => {
  let handles: Awaited<ReturnType<typeof createApp>>;
  let db: Awaited<ReturnType<typeof createApp>>["prisma"];
  let runScript: Awaited<ReturnType<typeof createApp>>["runtime"]["run"];
  const destination = new DestinationEmulator();
  const mail = new FakeComposioClient();
  let dataDir = "";

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-task-approval-"));
    const { createApp } = await import("@rakazo/api/app");
    handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      defaultProvider: "scripted",
      defaultModel: "scripted",
      composio: new ComposioConnector({ client: mail }),
      connectors: [destination],
      web: new FakeWebProvider(),
    });
    db = asSystem(handles.prisma);
    runScript = handles.runtime.run.bind(handles.runtime);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    mail.listsBatchTool = false;
    destination.records.length = 0;
  });
  afterAll(async () => {
    try {
      await handles?.stop();
    } finally {
      if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    }
  });

  async function rpc<T>(cookie: string, procedure: string, body: unknown = {}): Promise<T> {
    const response = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173", cookie },
      body: JSON.stringify({ json: body }),
    });
    const payload = (await response.json()) as { json?: T & { message?: string } };
    if (!response.ok) throw new Error(payload.json?.message ?? `${procedure} ${response.status}`);
    return discardBotIntroFromCreate(handles, cookie, procedure, payload.json as T);
  }

  /** A member in Ask mode with one bot. */
  async function member() {
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
      body: JSON.stringify({
        email: `task-approval-${randomUUID()}@rakazo.test`,
        password: "password12",
        name: "Asker",
      }),
    });
    const cookie = sessionCookieHeader(signup);
    const { userId, spaceId } = await rpc<{ userId: string; spaceId: string }>(cookie, "me");
    const bot = await rpc<{ id: string }>(cookie, "bots/create", {
      name: "Asker",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: false,
    });
    await rpc(cookie, "autoReview/set", { mode: "ask" });
    return { cookie, userId, spaceId, bot };
  }
  type Member = Awaited<ReturnType<typeof member>>;

  async function mailMember() {
    const owner = await member();
    await db.connection.create({
      data: {
        userId: owner.userId,
        spaceId: owner.spaceId,
        connectorId: "composio",
        provider: "GMAIL",
        displayName: "Personal",
        status: "connected",
        providerRef: mail.connect(owner.userId, "GMAIL"),
      },
    });
    return owner;
  }

  /**
   * A run whose bot makes these calls in order. `before` runs ahead of the call at its index, in
   * every attempt that reaches it.
   */
  async function start(
    { cookie, bot }: Member,
    calls: Call[],
    before: Record<number, () => Promise<unknown>> = {},
  ) {
    vi.spyOn(handles.runtime, "run").mockImplementation(async function* (request, context) {
      const script = [
        ...calls.map((call) => ({ toolCalls: [call] })),
        { assistant: "Done.", complete: true },
      ];
      let index = 0;
      for await (const event of runScript({ ...request, script }, context)) {
        if (event.type === "tool") await before[index++]?.();
        yield event;
      }
    });
    const { runId } = await rpc<{ runId: string }>(cookie, "threads/send", {
      botId: bot.id,
      text: "Please do it.",
    });
    return runId;
  }

  const waitFor = (runId: string, status: string) =>
    vi.waitFor(
      async () => {
        const run = await db.run.findUniqueOrThrow({ where: { id: runId } });
        expect(run.status, run.error ?? undefined).toBe(status);
      },
      { timeout: 20_000, interval: 50 },
    );

  /** Every approval card this run has posted, oldest first. */
  async function cardsOf(runId: string) {
    const messages = await db.message.findMany({
      where: { runId, role: "bot" },
      orderBy: { createdAt: "asc" },
    });
    return messages.flatMap((message) =>
      storedMessageBlocks(message)
        .filter((block): block is Ask => block.kind === "ask")
        .map((ask) => ({ id: message.id, ask })),
    );
  }

  const waitForCards = (runId: string, count: number) =>
    vi.waitFor(async () => expect(await cardsOf(runId)).toHaveLength(count), { timeout: 20_000 });

  /** The card this run waits on. */
  async function pending(runId: string) {
    await waitFor(runId, "waiting_input");
    const card = (await cardsOf(runId)).find(({ ask }) => ask.status === "pending");
    if (!card) throw new Error("No pending card");
    return card;
  }

  async function answer({ cookie, bot }: Member, runId: string, given: string) {
    const card = await pending(runId);
    await rpc(cookie, "threads/answer", {
      botId: bot.id,
      runId,
      messageId: card.id,
      answer: given,
    });
    return card.ask;
  }

  const ruleFor = (owner: Member, effect: string) =>
    db.userActionApprovalRule.create({
      data: { userId: owner.userId, effect, matchKind: "tool", matchValue: WRITE },
    });
  const written = () => destination.records.map(({ title }) => title);

  it("covers the run's later calls, also after a worker restart, and ends with the run", async () => {
    const owner = await member();
    const held = deferred();
    const before = { 2: vi.fn(() => held.promise) } as Record<number, () => Promise<unknown>>;
    const third = before[2];
    const runId = await start(owner, [write("one"), write("two"), write("three")], before);

    const card = await answer(owner, runId, ALLOW_FOR_TASK_ANSWER);
    // Apps that predate the answer still read a card they know.
    expect(card).toMatchObject({
      forTask: "offered",
      actions: [{ id: "allow" }, { id: "always" }, { id: "deny" }],
    });
    await vi.waitFor(() => expect(third).toHaveBeenCalled(), { timeout: 20_000 });
    expect(written()).toEqual(["one", "two"]);

    // That worker is gone, and another takes the run over.
    delete before[2];
    await db.run.update({
      where: { id: runId },
      data: { leaseOwner: "dead-worker", leaseExpiresAt: new Date(Date.now() - 60_000) },
    });
    await runAsSystem("background job run.continue", () =>
      handles.executor.continueRun(runId, "next-worker"),
    );
    await waitFor(runId, "completed");
    held.resolve();

    expect(written()).toEqual(["one", "two", "three"]);
    const cards = await cardsOf(runId);
    expect(cards.map(({ ask }) => ask)).toMatchObject([
      { status: "answered", answer: "allow", forTask: "allowed" },
    ]);
    expect(await db.userActionApprovalRule.count({ where: { userId: owner.userId } })).toBe(0);
    const decided = await db.securityEvent.findMany({
      where: { userId: owner.userId, type: "approval.decided" },
    });
    expect(decided.map(({ metadata }) => metadata)).toMatchObject([
      { decision: ALLOW_FOR_TASK_ANSWER, runId },
    ]);

    const next = await start(owner, [write("four")]);
    expect((await pending(next)).ask.forTask).toBe("offered");
    expect(written()).toHaveLength(3);
  });

  it("gives way to a rule saved while the run goes on", async () => {
    const blocked = await member();
    const refused = await start(blocked, [write("one"), write("two")], {
      1: () => ruleFor(blocked, "deny"),
    });
    await answer(blocked, refused, ALLOW_FOR_TASK_ANSWER);
    await waitFor(refused, "completed");
    expect(written()).toEqual(["one"]);
    expect(await cardsOf(refused)).toHaveLength(1);

    const asked = await member();
    const runId = await start(asked, [write("three"), write("four")], {
      1: () => ruleFor(asked, "require_approval"),
    });
    await answer(asked, runId, ALLOW_FOR_TASK_ANSWER);
    await waitForCards(runId, 2);
    // The rule is why this card exists, so it does not offer a way past it.
    expect((await pending(runId)).ask.forTask).toBeUndefined();
    expect(written()).toEqual(["one", "three"]);
  });

  it("ends for an action the person denies later in the run", async () => {
    const owner = await member();
    const runId = await start(owner, [write("one"), write("two"), write("three")], {
      1: () =>
        db.userActionApprovalRule.createMany({
          data: {
            userId: owner.userId,
            effect: "require_approval",
            matchKind: "tool",
            matchValue: WRITE,
          },
          skipDuplicates: true,
        }),
      2: () => db.userActionApprovalRule.deleteMany({ where: { userId: owner.userId } }),
    });
    await answer(owner, runId, ALLOW_FOR_TASK_ANSWER);
    await waitForCards(runId, 2);
    await answer(owner, runId, "deny");
    await waitFor(runId, "completed");
    expect(written()).toEqual(["one"]);
  });

  it("does not reach a routine written after the run read outside content", async () => {
    const owner = await member();
    const runId = await start(owner, [
      write("one"),
      write("two"),
      { name: "schedule_create", args: { name: "Digest", prompt: "Sum up", cron: "0 9 * * *" } },
    ]);
    await answer(owner, runId, ALLOW_FOR_TASK_ANSWER);
    await waitForCards(runId, 2);
    expect(written()).toEqual(["one", "two"]);
    expect((await pending(runId)).ask.forTask).toBeUndefined();
    await expect(answer(owner, runId, ALLOW_FOR_TASK_ANSWER)).rejects.toThrow();
    expect(await db.routine.count({ where: { botId: owner.bot.id } })).toBe(0);
  });

  it("can be given only by the person the run belongs to", async () => {
    const owner = await member();
    const runId = await start(owner, [write("one")]);
    await pending(runId);
    await db.run.update({ where: { id: runId }, data: { userId: "another-member" } });

    await expect(answer(owner, runId, ALLOW_FOR_TASK_ANSWER)).rejects.toThrow();
    expect((await pending(runId)).ask.status).toBe("pending");
    expect(await db.externalEffect.findMany({ where: { runId } })).toMatchObject([
      { status: "intended", taskAllowedAt: null },
    ]);
  });

  it("is not offered, and stops counting, where permanent approvals are off", async () => {
    const owner = await member();
    const { organizationId } = await db.space.findUniqueOrThrow({ where: { id: owner.spaceId } });
    const runId = await start(owner, [write("one"), write("two")], {
      1: () =>
        db.organization.update({
          where: { id: organizationId! },
          data: { allowPermanentApprovals: false },
        }),
    });
    await answer(owner, runId, ALLOW_FOR_TASK_ANSWER);
    await waitForCards(runId, 2);
    expect((await pending(runId)).ask.forTask).toBeUndefined();
    expect(written()).toEqual(["one"]);
  });

  it("covers only the actions of the batch it was given on, and no email", async () => {
    mail.listsBatchTool = true;
    const owner = await mailMember();
    const runId = await start(owner, [
      batch(DRAFT),
      batch(DRAFT, DRAFT),
      batch(DRAFT, "GMAIL_TRASH_MESSAGE"),
    ]);
    expect(await answer(owner, runId, ALLOW_FOR_TASK_ANSWER)).toMatchObject({ forTask: "offered" });
    await waitForCards(runId, 2);
    // The second batch ran on the answer; the third holds an action the answer did not name.
    expect((await pending(runId)).ask).toMatchObject({
      text: expect.stringContaining("trash message"),
      forTask: "offered",
    });

    const email = await start(await mailMember(), [batch(DRAFT, "GMAIL_SEND_EMAIL")]);
    const { ask } = await pending(email);
    expect(ask.actions?.map(({ id }) => id)).toEqual(["allow", "always", "deny"]);
    expect(ask.forTask).toBeUndefined();
  });

  it("covers only the site of the fetch it was given on", async () => {
    const owner = await member();
    const runId = await start(owner, [
      fetchPage("https://example.org/a"),
      fetchPage("https://example.org/b"),
      fetchPage("https://example.net/a"),
    ]);
    expect(await answer(owner, runId, ALLOW_FOR_TASK_ANSWER)).toMatchObject({
      site: "example.org",
      forTask: "offered",
    });
    await waitForCards(runId, 2);
    expect((await pending(runId)).ask.site).toBe("example.net");
  });
});
