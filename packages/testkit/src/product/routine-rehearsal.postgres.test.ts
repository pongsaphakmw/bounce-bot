import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AdapterContext,
  ConnectorCall,
  ConnectorEvent,
  ConnectorProvider,
  ConnectorTool,
} from "@rakazo/adapter-kit";
import { FakeSandboxProvider, PiAgentRuntime } from "@rakazo/adapters";
import type { createApp } from "@rakazo/api/app";
import type { RoutineHistory, ThreadSnapshot } from "@rakazo/contracts";
import { blockRehearsal } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { createThreadMessage, runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { discardBotIntroRun } from "../discard-bot-intro.js";
import { sessionCookieHeader } from "../index.js";
import type { ModelEmulatorRequest, ModelEmulatorStep } from "../model-emulator.js";
import { startModelEmulator } from "../model-emulator.js";
import { asSystem } from "../system-db.js";

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const describeIntegration = hasDb ? describe : describe.skip;
const ORIGIN = "http://127.0.0.1:5173";

/** A connected shop: one tool it calls a read, one write, and one it says nothing about. */
class ShopConnector implements ConnectorProvider {
  readonly calls: string[] = [];

  describe() {
    return {
      id: "shop",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { discover: true, oauth: false, secretsBrokered: false },
    };
  }

  async discoverTools(_context: AdapterContext): Promise<ConnectorTool[]> {
    const tool = (name: string, readOnly?: boolean): ConnectorTool => ({
      name,
      description: name,
      inputSchema: { type: "object", properties: { item: { type: "string" } } },
      ...(readOnly === undefined ? {} : { readOnly }),
      route: { connectorId: "shop", toolName: name },
    });
    // Its name passes for a read, which is enough for an ordinary run and not for a rehearsal.
    return [tool("list_orders", true), tool("place_order", false), tool("get_report")];
  }

  async *execute(call: ConnectorCall, _context: AdapterContext): AsyncIterable<ConnectorEvent> {
    this.calls.push(call.tool);
    yield { type: "result", data: { orders: ["Tea"] } };
  }
}

type Call = { id: string; name: string; arguments: Record<string, unknown> };
const call = (name: string, args: Record<string, unknown> = {}): Call => ({
  id: `call-${name}`,
  name,
  arguments: args,
});
const callsTools = (...calls: Call[]): ModelEmulatorStep => ({
  expect() {},
  response: { type: "tools", calls },
});
const says = (text: string): ModelEmulatorStep => ({
  expect() {},
  response: { type: "text", text },
});
const resultsIn = (request: ModelEmulatorRequest) =>
  Object.fromEntries(
    request.messages
      .filter(({ role }) => role === "tool")
      .map(({ tool_call_id, content }) => [tool_call_id, String(content)]),
  );

describeIntegration("rehearsing a routine (PostgreSQL)", () => {
  let handles: Awaited<ReturnType<typeof createApp>>;
  let db: Awaited<ReturnType<typeof createApp>>["prisma"];
  const shop = new ShopConnector();
  const models: Awaited<ReturnType<typeof startModelEmulator>>[] = [];
  let dataDir = "";

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-rehearsal-"));
    const { createApp } = await import("@rakazo/api/app");
    handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "pi",
      runtime: new PiAgentRuntime(),
      wakeupDriver: "memory",
      signupsEnabled: "true",
      connectors: [shop],
      encryptionKey: "offline-rehearsal-encryption-key",
    });
    db = asSystem(handles.prisma);
  });
  afterAll(async () => {
    try {
      await handles?.stop();
    } finally {
      await Promise.all(models.map((model) => model.close()));
      if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    }
  });

  async function rpc<T>(cookie: string, procedure: string, body: unknown = {}): Promise<T> {
    const response = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie },
      body: JSON.stringify({ json: body }),
    });
    const payload = (await response.json()) as { json?: T & { message?: string } };
    if (!response.ok) throw new Error(payload.json?.message ?? `${procedure} ${response.status}`);
    return payload.json as T;
  }

  /** A routine whose bot takes these model steps, in Never ask: nothing but the rehearsal stops it. */
  async function routineWith(steps: ModelEmulatorStep[]) {
    const model = await startModelEmulator({ steps, apiKey: "offline" });
    models.push(model);
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({
        email: `rehearsal-${randomUUID()}@rakazo.test`,
        password: "password12",
        name: "Ana",
      }),
    });
    const cookie = sessionCookieHeader(signup);
    await rpc(cookie, "models/connect", {
      provider: model.model.provider,
      modelId: model.model.id,
      baseUrl: model.baseUrl,
      apiKey: "offline",
      contextWindow: 160_000,
      maxTokens: 4096,
    });
    const bot = await rpc<{ id: string }>(cookie, "bots/create", {
      name: "Shopper",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: false,
    });
    await discardBotIntroRun(handles, cookie, bot.id);
    await rpc(cookie, "bots/update", {
      botId: bot.id,
      modelProvider: model.model.provider,
      modelId: model.model.id,
    });
    await rpc(cookie, "autoReview/set", { mode: "never" });
    const routine = await rpc<{ id: string }>(cookie, "routines/create", {
      botId: bot.id,
      name: "Restock",
      prompt: "Order more tea when it runs low.",
      crons: ["0 9 * * *"],
      timezone: "UTC",
      active: true,
      notify: true,
    });
    return { cookie, bot, routine, model };
  }
  type Seeded = Awaited<ReturnType<typeof routineWith>>;

  const rehearse = ({ cookie, routine }: Seeded) =>
    rpc<{ runId: string }>(cookie, "routines/rehearse", { routineId: routine.id });

  const waitFor = (runId: string, status: string) =>
    vi.waitFor(
      async () => {
        const run = await db.run.findUniqueOrThrow({ where: { id: runId } });
        // Says which step of the model's script did not match.
        if (run.status === "failed" && status !== "failed") models.at(-1)!.assertComplete();
        expect(run.status, run.error ?? undefined).toBe(status);
      },
      { timeout: 20_000, interval: 50 },
    );

  async function replyTo(runId: string, { cookie, bot }: Seeded) {
    const { messages } = await rpc<ThreadSnapshot>(cookie, "threads/get", { botId: bot.id });
    const replies = messages.filter((message) => message.runId === runId);
    const blocks = replies.flatMap((message) => message.blocks);
    return { blocks, rehearsal: blocks.map(blockRehearsal).find(Boolean) };
  }

  /** The routine as stored, with the items it remembers. */
  const stored = ({ routine }: Seeded) =>
    db.routine.findUniqueOrThrow({ where: { id: routine.id }, include: { items: true } });

  it("runs the reads, lists every other step and leaves the routine as it was", async () => {
    shop.calls.length = 0;
    const held = [
      call("write_file", { path: "notes/tea.txt", content: "Ordered." }),
      call("remember", { operations: [{ action: "add", content: "Tea was ordered." }] }),
      call("schedule_create", { name: "Again", prompt: "Order tea.", cron: "0 10 * * *" }),
      call("place_order", { item: "Tea" }),
      call("get_report", { item: "Tea" }),
      call("shell", { command: "touch ordered" }),
      call("ask_user", { question: "Which tea?", options: ["Green", "Black"] }),
      call("use_tool", {
        name: "spawn_bot",
        arguments: { name: "Buyer", prompt: "Order tea." },
      }),
    ];
    const seeded = await routineWith([
      callsTools(call("list_orders"), call("schedule_list"), ...held),
      {
        expect(request) {
          const results = resultsIn(request);
          expect(results["call-list_orders"]).toContain("Tea");
          expect(results["call-schedule_list"]).toContain("Restock");
          for (const { id } of held) expect(results[id], id).toContain("this is a rehearsal");
        },
        response: { type: "text", text: "I ordered the tea." },
      },
      {
        expect(request) {
          expect(JSON.stringify(request.messages)).not.toContain("I ordered the tea.");
        },
        response: { type: "text", text: "Tea is low." },
      },
    ]);
    const sandbox = handles.sandbox as FakeSandboxProvider;
    expect(sandbox).toBeInstanceOf(FakeSandboxProvider);
    const executed = vi.spyOn(sandbox, "execute");
    const written = vi.spyOn(sandbox, "writeFile");
    const before = await stored(seeded);

    const { runId } = await rehearse(seeded);
    await waitFor(runId, "completed");

    expect(shop.calls).toEqual(["list_orders"]);
    expect(executed).not.toHaveBeenCalled();
    expect(written).not.toHaveBeenCalled();
    // Nothing was asked, recorded as done, left allowed or started.
    const { blocks, rehearsal } = await replyTo(runId, seeded);
    expect(blocks.map(({ kind }) => kind)).toEqual(["steps", "text", "text"]);
    expect(rehearsal).toEqual({
      held: [
        { title: "Write file", detail: "Path: notes/tea.txt\nContent: Ordered." },
        { title: "Remember", detail: expect.stringContaining("Tea was ordered.") },
        { title: "Schedule create", detail: expect.stringContaining("Cron: 0 10 * * *") },
        { title: "Place order", detail: "Item: Tea" },
        { title: "Get report", detail: "Item: Tea" },
        { title: "Shell", detail: "Command: touch ordered" },
        { title: "Ask user", detail: expect.stringContaining("Which tea?") },
        { title: "Spawn bot", detail: "Name: Buyer\nPrompt: Order tea." },
      ],
    });
    expect(
      await db.externalEffect.findMany({ where: { runId }, select: { kind: true, status: true } }),
    ).toEqual([{ kind: "list_orders", status: "completed" }]);
    expect(await db.userActionApprovalRule.count({ where: { userId: before.userId } })).toBe(0);
    expect(await db.bot.count({ where: { userId: before.userId } })).toBe(1);
    expect(await stored(seeded)).toEqual(before);

    const { runs } = await rpc<RoutineHistory>(seeded.cookie, "routines/history", {
      routineId: seeded.routine.id,
    });
    expect(runs).toMatchObject([{ id: runId, rehearsal: true }]);

    // The next real run must not take what the rehearsal said it did for done.
    const real = await rpc<{ runId: string }>(seeded.cookie, "routines/testRun", {
      routineId: seeded.routine.id,
    });
    await waitFor(real.runId, "completed");
    seeded.model.assertComplete();
    expect((await replyTo(real.runId, seeded)).rehearsal).toBeUndefined();
  });

  it("stays a rehearsal after a restart, which a server without rehearsals cannot take over", async () => {
    shop.calls.length = 0;
    const waiting = deferred<void>();
    const seeded = await routineWith([
      callsTools(call("place_order", { item: "Tea" })),
      { expect() {}, response: { type: "hold", onOpen: () => waiting.resolve() } },
      // The next worker starts the turn over.
      callsTools(call("place_order", { item: "Tea" }), call("shell", { command: "touch ordered" })),
      says("Done."),
    ]);
    const { runId } = await rehearse(seeded);
    await waiting.promise;
    await db.run.update({
      where: { id: runId },
      data: { leaseOwner: "dead-worker", leaseExpiresAt: new Date(Date.now() - 60_000) },
    });

    // What the previous release's worker writes when it claims a run.
    await expect(
      db.run.update({
        where: { id: runId },
        data: { status: "leased", leaseOwner: "old-worker", leaseFence: { increment: 1 } },
      }),
    ).rejects.toThrow("runs_rehearsal_fence_check");

    await runAsSystem("background job run.continue", () =>
      handles.executor.continueRun(runId, "next-worker"),
    );
    await waitFor(runId, "completed");
    seeded.model.assertComplete();
    expect(shop.calls).toEqual([]);
    expect((await replyTo(runId, seeded)).rehearsal?.held).toHaveLength(2);
  });

  /** A rehearsal still at its first step until `release`, with the replies that follow it. */
  async function rehearsalAtWork(...replies: string[]) {
    const [started, thinking] = [deferred<void>(), deferred<void>()];
    const seeded = await routineWith([
      {
        async expect() {
          started.resolve();
          await thinking.promise;
        },
        response: { type: "tools", calls: [call("schedule_list")] },
      },
      ...replies.map(says),
    ]);
    const { runId } = await rehearse(seeded);
    await started.promise;
    return { seeded, runId, release: () => thinking.resolve() };
  }
  const textsOf = async (runId: string, seeded: Seeded) =>
    (await replyTo(runId, seeded)).blocks.flatMap((block) =>
      block.kind === "text" && !block.rehearsal ? [block.text] : [],
    );

  it("answers a message sent meanwhile in a run of its own", async () => {
    const { seeded, runId, release } = await rehearsalAtWork("Ordering it.", "Tea is low.");
    const sent = await rpc<{ runId: string }>(seeded.cookie, "threads/send", {
      botId: seeded.bot.id,
      text: "Order the tea now, please.",
    });
    expect(sent.runId).not.toBe(runId);
    await waitFor(sent.runId, "completed");
    expect(await db.run.findUniqueOrThrow({ where: { id: sent.runId } })).toMatchObject({
      trigger: "user",
    });
    release();
    await waitFor(runId, "completed");
    seeded.model.assertComplete();
    // It held nothing back, and says so.
    expect((await replyTo(runId, seeded)).rehearsal).toEqual({ held: [] });
  });

  it("passes on a message that a server without rehearsals handed it", async () => {
    const { seeded, runId, release } = await rehearsalAtWork("Tea is low.", "Ordering it.");
    const { threadId, userId } = await db.run.findUniqueOrThrow({ where: { id: runId } });
    const message = await createThreadMessage(db, {
      threadId,
      role: "user",
      authorUserId: userId,
      blocks: [{ kind: "text", text: "Order the tea now, please." }],
    });
    await db.steeringMessage.create({
      data: { messageId: message.id, botId: seeded.bot.id, userId, runId },
    });
    release();
    await waitFor(runId, "completed");
    const next = await vi.waitFor(() =>
      db.run.findFirstOrThrow({ where: { threadId, trigger: "follow_up" } }),
    );
    await waitFor(next.id, "completed");
    expect(await textsOf(runId, seeded)).toEqual(["Tea is low."]);
    expect(await textsOf(next.id, seeded)).toEqual(["Ordering it."]);
  });

  it("counts a failed rehearsal against nothing", async () => {
    const seeded = await routineWith([
      { expect() {}, response: { type: "error", status: 400, message: "No." } },
    ]);
    const before = await stored(seeded);
    const { runId } = await rehearse(seeded);
    await waitFor(runId, "failed");
    expect(await stored(seeded)).toEqual(before);
    expect(await db.run.count({ where: { routineId: seeded.routine.id } })).toBe(1);
  });
});
