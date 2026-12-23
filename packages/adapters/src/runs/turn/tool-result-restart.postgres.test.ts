import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectorProvider, JobPublisher } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import {
  answerRunInput,
  asSystem,
  createDb,
  createThreadEvents,
  loadRunTurnCheckpoint,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createExperiments } from "../../analytics/experiments.js";
import { serializeModelSecret } from "../../models/model-secret.js";
import { PostgresRealtimeFanout } from "../../notifications/realtime.js";
import { FakeSandboxProvider } from "../../providers/computer/fake/fake-sandbox.js";
import { PiAgentRuntime } from "../../runtime/pi/pi-runtime.js";
import { EncryptedSecretStore } from "../../secrets/secrets.js";
import { LocalAgentHomeStore } from "../../storage/home.js";
import { createRunExecutor } from "../executor/executor.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && databaseUrl ? describe : describe.skip;

type Message = { role: string; content: unknown };
type Answer = { text?: string; call?: { name: string; args: Record<string, unknown> } };
type Step = (messages: Message[]) => Answer;

const MODEL = "openai/gpt-4o";
const SECRET = "fixture-run-secret-value";
const NEEDLE = "the-part-that-was-cut";
const RECORDS = {
  records: `${SECRET} ${"Opening line. ".repeat(3_000)}${NEEDLE} ${"Closing line. ".repeat(3_000)}`,
};
/** Where the cut part stands in the result as the bot reads it back, secrets redacted. */
const NEEDLE_OFFSET = JSON.stringify(RECORDS).replace(SECRET, "[redacted]").indexOf(NEEDLE) - 100;

const list: Step = () => ({ call: { name: "list_records", args: {} } });
const say =
  (text: string): Step =>
  () => ({ text });
const toolTexts = (messages: Message[]) =>
  messages.flatMap((message) => (message.role === "tool" ? [JSON.stringify(message.content)] : []));
const noticeId = (messages: Message[]) => /id \\+"([\w-]{12})/.exec(toolTexts(messages)[0]!)![1]!;
const readCut =
  (id: () => string): Step =>
  () => ({ call: { name: "read_tool_result", args: { id: id(), offset: NEEDLE_OFFSET } } });

describePostgres("shortened tool results after a restart (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let dataDir: string;
  let realtime: PostgresRealtimeFanout;
  const users: string[] = [];
  const secretStore = new EncryptedSecretStore("test-only-encryption-key");

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    system = asSystem(db.prisma);
    realtime = new PostgresRealtimeFanout({ connectionString: databaseUrl!, publisher: db.pool });
    dataDir = await mkdtemp(join(tmpdir(), "rakazo-tool-result-restart-"));
    const model = { defaultModelProvider: "openrouter", defaultModelId: MODEL };
    await system.deploymentSettings.upsert({
      where: { id: "default" },
      create: { id: "default", ...model },
      update: model,
    });
  });
  beforeEach(() => {
    for (const name of ["OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "TYPESAFE_API_KEY"])
      vi.stubEnv(name, "");
  });
  afterAll(async () => {
    if (!db) return;
    vi.unstubAllEnvs();
    await system.organization.deleteMany({ where: { id: { in: users } } });
    await system.user.deleteMany({ where: { id: { in: users } } });
    await realtime.close();
    await db.prisma.$disconnect();
    await db.pool.end();
    await rm(dataDir, { recursive: true, force: true });
  });

  /**
   * One person's chat with the product's own runtime, executor and defaults. Only the model's
   * replies are scripted, one step per request.
   */
  async function chat(steps: Step[]) {
    const id = randomUUID();
    users.push(id);
    const created = { id, name: "Restart test" };
    await system.user.create({
      data: { ...created, email: `${id}@example.test`, emailVerified: true },
    });
    await system.organization.create({ data: { ...created, slug: id, createdAt: new Date() } });
    await system.space.create({ data: { ...created, organizationId: id, isDefault: true } });
    await system.member.create({
      data: { id, organizationId: id, userId: id, role: "owner", createdAt: new Date() },
    });
    const stored = await secretStore.put(
      serializeModelSecret({ kind: "api_key", key: "fake-openrouter-key" }),
      {
        ...{ operationId: "test", traceId: "test", spaceId: id, userId: id },
        signal: new AbortController().signal,
      },
    );
    await system.secret.create({
      data: { id: stored.id, userId: id, kind: "model", ciphertext: stored.ciphertext },
    });
    await system.userModelCredential.create({
      data: { userId: id, provider: "openrouter", label: "openrouter", secretId: stored.id },
    });
    const computer = await system.computer.create({
      data: { spaceId: id, userId: id, scopeKey: id, homeKey: id, kind: "fake", state: "running" },
    });
    const bot = await system.bot.create({
      data: { spaceId: id, userId: id, name: "Fixture", color: "test", computerId: computer.id },
    });
    const thread = await system.thread.create({ data: { spaceId: id, userId: id, botId: bot.id } });
    const owner = { spaceId: id, userId: id };
    const events = createThreadEvents(db.prisma, realtime);

    const requests: Message[][] = [];
    const stop = new AbortController();
    const modelFetch = async (_url: unknown, init?: RequestInit) => {
      const { messages } = JSON.parse(String(init?.body)) as { messages: Message[] };
      requests.push(messages);
      return completion((steps.shift() ?? say("Extra."))(messages));
    };
    const connector = {
      discoverTools: async () => [
        {
          name: "list_records",
          description: "List records",
          inputSchema: { type: "object", properties: {} },
          readOnly: true,
          route: { connectorId: "fixture", toolName: "list_records" },
        },
      ],
      async *execute() {
        yield { type: "result" as const, data: RECORDS };
      },
    } as unknown as ConnectorProvider;
    const deps = {
      ...{ prisma: db.prisma, events, realtime, secretStore, dataDir, connector },
      jobs: Object.fromEntries(
        ["enqueue", "enqueueIn", "cancel", "cancelIn"].map((name) => [name, async () => undefined]),
      ) as unknown as JobPublisher,
      sandbox: new FakeSandboxProvider(),
      runtime: new PiAgentRuntime({ modelFetch: modelFetch as typeof fetch }),
      home: new LocalAgentHomeStore(dataDir),
      memory: { read: async () => ({ documents: [] }) },
      memoryProviders: { resolve: async () => null },
      secrets: [SECRET],
      deploymentModelKey: "fake-fixture-model-key",
      deploymentModelConfigured: true,
      billingEnabled: false,
      experiments: createExperiments(""),
      stoppingSignal: stop.signal as AbortSignal | undefined,
    };

    let worker = 0;
    const execute = (runId: string) =>
      runAsTenant(owner, () =>
        createRunExecutor(deps as unknown as ExecutorDeps).continueRun(runId, `worker-${++worker}`),
      );
    const run = async () => {
      const text = "Look through the records.";
      const sent = await runAsTenant(owner, () =>
        events.sendUserMessage({
          ...owner,
          ...{ threadId: thread.id, botId: bot.id, authorUserId: id, trigger: "user" },
          ...{ blocks: [{ kind: "text", text }], prompt: text },
        }),
      );
      await execute(sent.runId!);
      return sent.runId!;
    };
    /** A run of the same bot in the same chat that no message of the person started. */
    const routineRun = async () => {
      const scope = { ...owner, botId: bot.id, threadId: thread.id };
      const task = await system.task.create({
        data: { ...scope, prompt: "Look again.", status: "queued" },
      });
      const { id: runId } = await system.run.create({
        data: { ...scope, taskId: task.id, trigger: "routine", status: "queued" },
      });
      await execute(runId);
      return runId;
    };
    /** The worker that runs next is a new process, which is not stopping. */
    const restart = async (runId: string) => {
      deps.stoppingSignal = undefined;
      await execute(runId);
    };
    const status = async (runId: string) =>
      (await system.run.findUniqueOrThrow({ where: { id: runId } })).status;
    const rows = (runId: string) =>
      system.externalEffect.findMany({ where: { runId, kind: "runtime_checkpoint" } });
    const saved = async (runId: string) =>
      JSON.parse(
        (await runAsTenant(owner, () =>
          loadRunTurnCheckpoint(db.prisma, { id: runId, spaceId: id }),
        ))!,
      ) as { toolResults: { id: string; text: string }[] };
    const approve = async (runId: string) => {
      const card = await system.message.findFirstOrThrow({
        where: { runId, role: "bot" },
        orderBy: { seq: "desc" },
      });
      await runAsTenant(owner, () =>
        answerRunInput(db.prisma, {
          ...{ spaceId: id, threadId: thread.id, runId, messageId: card.id },
          ...{ answeredByUserId: id, answer: "allow" },
        }),
      );
      await restart(runId);
    };
    const askFirst = () =>
      system.userActionApprovalRule.create({
        data: {
          ...{ userId: id, effect: "require_approval" },
          ...{ matchKind: "tool", matchValue: "write_file" },
        },
      });
    return {
      ...{ id, bot, thread, deps, stop, requests, run, restart, status, rows, saved },
      ...{ approve, askFirst, events, routineRun },
    };
  }

  const write: Step = () => ({
    call: { name: "write_file", args: { path: "notes.txt", content: "saved" } },
  });

  it("reads the cut part with the same id after the worker stops", async () => {
    let stopping: AbortController;
    const t = await chat([
      list,
      () => {
        stopping.abort();
        return write([]);
      },
      readCut(() => noticeId(t.requests[1]!)),
      say("Found it."),
    ]);
    stopping = t.stop;
    const runId = await t.run();
    expect(await t.status(runId)).toBe("queued");
    const [row] = await t.rows(runId);
    expect(JSON.stringify(row!.result)).not.toContain(SECRET);
    const [kept] = (await t.saved(runId)).toolResults;
    expect(kept!.text).toContain(NEEDLE);
    expect(kept!.text).not.toContain(SECRET);

    await t.restart(runId);
    expect(await t.status(runId)).toBe("completed");
    expect(toolTexts(t.requests[1]!)[0]).not.toContain(NEEDLE);
    expect(noticeId(t.requests[1]!)).toBe(kept!.id);
    // What the model was already sent goes out again byte for byte.
    expect(toolTexts(t.requests[2]!)[0]).toBe(toolTexts(t.requests[1]!)[0]);
    expect(toolTexts(t.requests[3]!).at(-1)).toContain(NEEDLE);
    expect(await t.rows(runId)).toEqual([]);
  });

  it("sends a page it had already read again, byte for byte", async () => {
    let stopping: AbortController;
    const t = await chat([
      list,
      readCut(() => noticeId(t.requests[1]!)),
      () => {
        stopping.abort();
        return write([]);
      },
      say("Found it."),
    ]);
    stopping = t.stop;
    const runId = await t.run();
    expect(await t.status(runId)).toBe("queued");
    const [row] = await t.rows(runId);
    // The full text is saved once; the page is rebuilt from it.
    expect(JSON.stringify(row!.result)).not.toContain(SECRET);

    await t.restart(runId);
    expect(await t.status(runId)).toBe("completed");
    const page = toolTexts(t.requests[2]!)[1]!;
    expect(page).toContain(NEEDLE);
    expect(toolTexts(t.requests[3]!).slice(0, 2)).toEqual(toolTexts(t.requests[2]!));
  });

  it("reads the cut part after an approval", async () => {
    const t = await chat([list, write, readCut(() => noticeId(t.requests[1]!)), say("Done.")]);
    await t.askFirst();
    const runId = await t.run();
    expect(await t.status(runId)).toBe("waiting_input");
    await t.approve(runId);
    expect(await t.status(runId)).toBe("completed");
    expect(toolTexts(t.requests[2]!)[0]).toBe(toolTexts(t.requests[1]!)[0]);
    expect(toolTexts(t.requests[3]!).at(-1)).toContain(NEEDLE);
  });

  it("keeps the results from another run and drops them with the chat", async () => {
    let first = "";
    const t = await chat([
      list,
      write,
      // Another run of the same bot and chat asks for the first run's result by its id.
      list,
      readCut(() => first),
      say("Done."),
    ]);
    await t.askFirst();
    const waiting = await t.run();
    first = noticeId(t.requests[1]!);
    expect((await t.saved(waiting)).toolResults[0]!.id).toBe(first);

    const other = await t.routineRun();
    expect(await t.status(other)).toBe("completed");
    expect(toolTexts(t.requests[4]!).at(-1)).toContain("unavailable");
    expect(toolTexts(t.requests[4]!).at(-1)).not.toContain(NEEDLE);
    expect((await t.saved(waiting)).toolResults[0]!.text).toContain(NEEDLE);

    await runAsTenant({ spaceId: t.id, userId: t.id }, () =>
      t.events.clearThread({ spaceId: t.id, threadId: t.thread.id, botId: t.bot.id }),
    );
    expect(await t.rows(waiting)).toEqual([]);
  });

  it("goes on as before when the turn cannot be saved", async () => {
    let stopping: AbortController;
    const t = await chat([
      list,
      () => {
        stopping.abort();
        return write([]);
      },
      readCut(() => noticeId(t.requests[1]!)),
      say("Found it."),
    ]);
    stopping = t.stop;
    const refused = vi.fn(async () => {
      throw new Error("the database refused the write");
    });
    t.deps.prisma = refusingSaves(db.prisma, refused);
    const runId = await t.run();
    expect(refused).toHaveBeenCalled();
    expect(await t.status(runId)).toBe("completed");
    expect(toolTexts(t.requests[3]!).at(-1)).toContain(NEEDLE);
  });

  it("drops the results with the account's Space", async () => {
    const t = await chat([list, write]);
    await t.askFirst();
    const runId = await t.run();
    expect(await t.rows(runId)).toHaveLength(1);
    await system.organization.delete({ where: { id: t.id } });
    expect(await t.rows(runId)).toEqual([]);
  });
});

/** The client with every write of a saved turn failing. */
function refusingSaves(prisma: PrismaClient, upsert: () => Promise<never>): PrismaClient {
  const wrap = <T extends object>(target: T, overrides: Record<string, unknown>) =>
    new Proxy(target, {
      get: (value, key) => (key in overrides ? overrides[key as string] : Reflect.get(value, key)),
    });
  return wrap(prisma, {
    $transaction: (work: (tx: object) => Promise<unknown>, options?: object) =>
      prisma.$transaction(
        (tx) => work(wrap(tx, { externalEffect: wrap(tx.externalEffect, { upsert }) })),
        options,
      ),
  });
}

/** One streamed reply of a provider that speaks chat completions. */
function completion({ text, call }: Answer): Response {
  const chunk = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({ id: randomUUID(), choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const calls = call && [
    {
      ...{ index: 0, id: `call-${randomUUID()}`, type: "function" },
      function: { name: call.name, arguments: JSON.stringify(call.args) },
    },
  ];
  return new Response(
    `${chunk({ role: "assistant", content: text ?? null, tool_calls: calls }, calls ? "tool_calls" : "stop")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}
