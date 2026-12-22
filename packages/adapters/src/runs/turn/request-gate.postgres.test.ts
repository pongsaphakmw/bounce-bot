import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobPublisher } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { answerRunInput, asSystem, createDb, createThreadEvents, runAsTenant } from "@rakazo/db";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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

const MAIN_MODEL = "openai/gpt-4o";
const CHECK_MODEL = "openai/gpt-4o-mini";

type Answer = { text?: string; call?: { name: string; args: Record<string, unknown> } };
type Request = { messages: { role: string; content: unknown }[]; tools?: unknown };
/** The check model's reply about the open parts. Undefined is an outage. */
type Judge = (prompt: string, signal: AbortSignal) => unknown;

/** Verdicts on the parts in their order; a second value sets how sure the check is. */
const judged = (...parts: (string | [string, number])[]) =>
  vi.fn<Judge>(() => ({
    parts: parts.map((part, index) => {
      const [choice, confidence] = typeof part === "string" ? [part, 0.95] : part;
      return { id: index + 1, choice, confidence };
    }),
  }));

const PARTS = ["fix the login", "update the docs", "email Sam"];
const LIST = `Please:\n${PARTS.map((part) => `- ${part}`).join("\n")}`;
const write = (path: string): Answer => ({
  call: { name: "write_file", args: { path, content: "saved" } },
});

describePostgres("the look for a passed-over request before a run ends (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let dataDir: string;
  let realtime: PostgresRealtimeFanout;
  let sink: ReturnType<typeof createTestSink>;
  const users: string[] = [];
  const secretStore = new EncryptedSecretStore("test-only-encryption-key");

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    system = asSystem(db.prisma);
    realtime = new PostgresRealtimeFanout({ connectionString: databaseUrl!, publisher: db.pool });
    dataDir = await mkdtemp(join(tmpdir(), "rakazo-request-gate-"));
    const model = { defaultModelProvider: "openrouter", defaultModelId: MAIN_MODEL };
    await system.deploymentSettings.upsert({
      where: { id: "default" },
      create: { id: "default", ...model },
      update: model,
    });
  });
  beforeEach(() => {
    for (const name of [
      "RAKAZO_AUTO_REVIEW_PROVIDER",
      "RAKAZO_AUTO_REVIEW_MODEL",
      "RAKAZO_AUTO_REVIEW_MIN_CONFIDENCE",
      "OPENROUTER_API_KEY",
      "ANTHROPIC_API_KEY",
      "TYPESAFE_API_KEY",
    ])
      vi.stubEnv(name, "");
    sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
  });
  afterAll(async () => {
    if (!db) return;
    await system.organization.deleteMany({ where: { id: { in: users } } });
    await system.user.deleteMany({ where: { id: { in: users } } });
    await realtime.close();
    await db.prisma.$disconnect();
    await db.pool.end();
    await rm(dataDir, { recursive: true, force: true });
  });

  /**
   * One person's chat with the product's own runtime, executor and defaults. Only the providers'
   * replies are scripted: `answers` are the bot's, in order, and `judge` is the check before the
   * run ends. `lists` are what each message asks for; the first asks for `PARTS`.
   */
  async function chat(options: {
    answers: (Answer | (() => Promise<Answer>))[];
    lists?: unknown[];
    judge?: Judge;
    checkModel?: string;
    experiments?: string;
    runLimitCents?: number;
  }) {
    const id = randomUUID();
    users.push(id);
    const created = { id, name: "Gate test" };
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
    const { id: credentialId } = await system.userModelCredential.create({
      data: { userId: id, provider: "openrouter", label: "openrouter", secretId: stored.id },
    });
    await system.userModelRoleChoice.create({
      data: {
        ...{ userId: id, role: "check", position: 0 },
        ...{ provider: "openrouter", modelId: options.checkModel ?? CHECK_MODEL, credentialId },
      },
    });
    const computer = await system.computer.create({
      data: { spaceId: id, userId: id, scopeKey: id, homeKey: id, kind: "fake", state: "running" },
    });
    const bot = await system.bot.create({
      data: {
        spaceId: id,
        userId: id,
        name: "Fixture",
        color: "test",
        computerId: computer.id,
        runLimitCents: options.runLimitCents,
      },
    });
    const thread = await system.thread.create({ data: { spaceId: id, userId: id, botId: bot.id } });
    const owner = { spaceId: id, userId: id };
    const events = createThreadEvents(db.prisma, realtime);

    const judge = options.judge ?? judged("done", "done", "done");
    const requests: Request[] = [];
    const lists = options.lists ?? [{ requests: PARTS }];
    const listed = vi.fn(() => lists.shift());
    const modelFetch = async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Request & { model: string };
      const signal = init?.signal ?? new AbortController().signal;
      if (body.model !== CHECK_MODEL) {
        requests.push(body);
        const answer = options.answers[requests.length - 1] ?? { text: "Extra." };
        return completion(typeof answer === "function" ? await answer() : answer);
      }
      const prompt = JSON.stringify(body.messages);
      const reply = prompt.includes("<parts>") ? await judge(prompt, signal) : listed();
      if (reply === undefined) return new Response("down", { status: 401 });
      return completion({ text: typeof reply === "string" ? reply : JSON.stringify(reply) });
    };
    const deps = {
      ...{ prisma: db.prisma, events, realtime, secretStore, dataDir },
      jobs: Object.fromEntries(
        ["enqueue", "enqueueIn", "cancel", "cancelIn"].map((name) => [name, async () => undefined]),
      ) as unknown as JobPublisher,
      sandbox: new FakeSandboxProvider(),
      runtime: new PiAgentRuntime({ modelFetch: modelFetch as typeof fetch }),
      home: new LocalAgentHomeStore(dataDir),
      memory: { read: async () => ({ documents: [] }) },
      memoryProviders: { resolve: async () => null },
      secrets: [],
      deploymentModelKey: "fake-fixture-model-key",
      deploymentModelConfigured: true,
      billingEnabled: false,
      experiments: createExperiments(options.experiments ?? "request-tracking:tracked"),
    } as unknown as ExecutorDeps;

    const send = async (text: string) => {
      const sent = await runAsTenant(owner, () =>
        events.sendUserMessage({
          ...owner,
          ...{ threadId: thread.id, botId: bot.id, authorUserId: id, trigger: "user" },
          ...{ blocks: [{ kind: "text", text }], prompt: text },
        }),
      );
      return sent.runId!;
    };
    let worker = 0;
    const execute = (runId: string) =>
      runAsTenant(owner, () =>
        createRunExecutor(deps as Parameters<typeof createRunExecutor>[0]).continueRun(
          runId,
          `worker-${++worker}`,
        ),
      );
    const run = async (text = LIST) => {
      const runId = await send(text);
      await execute(runId);
      return runId;
    };
    const status = async (runId: string) =>
      (await system.run.findUniqueOrThrow({ where: { id: runId } })).status;
    /** What the person reads, one entry a message. */
    const said = async () => {
      const messages = await system.message.findMany({
        where: { threadId: thread.id, role: "bot" },
        orderBy: { seq: "asc" },
      });
      return messages.flatMap(({ blocks }) => {
        const text = (blocks as { kind: string; text?: string }[])
          .flatMap((block) => (block.kind === "text" ? [block.text] : []))
          .join("");
        return text ? [text] : [];
      });
    };
    /** The reminder a request to the bot's model ends with. */
    const reminder = (request: number) => JSON.stringify(requests[request]!.messages.at(-1));
    const finished = (runId: string) =>
      sink.events.find((event) => event.message === "run.finished" && event["run.id"] === runId);
    return {
      ...{ id, bot, thread, deps, judge, listed, requests, send, execute, run },
      ...{ status, said, reminder, finished },
    };
  }

  /** Lets the deadline of `ms` pass `after` that long, and no other. */
  const onlyDeadline = (ms?: number, after = 0) => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((given) =>
      given === ms ? timeout(after) : new AbortController().signal,
    );
  };

  it("sends the run on once with what the reply passed over, and the first reply stays", async () => {
    const judge = judged("done", "missed", "told");
    const { run, requests, reminder, said, status, finished } = await chat({
      answers: [
        write("login.txt"),
        { text: "The login is fixed. I need Sam's address." },
        write("docs.txt"),
        { text: "The docs are updated." },
      ],
      judge,
    });
    const runId = await run();
    expect(await status(runId)).toBe("completed");
    expect(requests).toHaveLength(4);
    expect(reminder(2)).toContain("update the docs");
    expect(reminder(2)).not.toMatch(/fix the login|email Sam/);
    // Nothing sent before was changed, so the provider's cache of it still holds.
    const { messages, ...rest } = requests[1]!;
    expect(requests[2]).toMatchObject(rest);
    expect(requests[2]!.messages.slice(0, messages.length)).toEqual(messages);
    expect(await said()).toEqual([
      "The login is fixed. I need Sam's address.",
      "The docs are updated.",
    ]);
    expect(judge).toHaveBeenCalledOnce();
    const [prompt] = judge.mock.calls[0]!;
    expect(prompt).toContain("The login is fixed. I need Sam's address.");
    expect(prompt).toMatch(/write_file .*login\.txt.* succeeded/);
    expect(finished(runId)).toMatchObject({
      "run.requests_open": 3,
      "run.requests_missed": 1,
      "run.requests_continued": true,
      "run.work_plan_reminders": 0,
      "experiment.request-tracking": "tracked",
    });
  });

  it("takes a reason why a missed part is not done, and does not ask again", async () => {
    const judge = judged("done", "done", "missed");
    const { run, requests, said, status } = await chat({
      answers: [
        { text: "Login and docs are done." },
        { text: "I cannot email Sam: no mail account is connected." },
      ],
      judge,
    });
    expect(await status(await run())).toBe("completed");
    expect(requests).toHaveLength(2);
    expect(judge).toHaveBeenCalledOnce();
    expect((await said()).at(-1)).toBe("I cannot email Sam: no mail account is connected.");
  });

  it("sends the same requests and asks nothing with the switch off", async () => {
    const sent: string[] = [];
    for (const variant of ["tracked", "control"]) {
      const { run, requests, judge, listed, said, finished } = await chat({
        answers: [{ text: "All three are done." }],
        experiments: `request-tracking:${variant}`,
      });
      const runId = await run();
      expect(await said()).toEqual(["All three are done."]);
      expect(requests).toHaveLength(1);
      // Ids and the clock differ between any two runs.
      sent.push(JSON.stringify(requests).replace(/[\w-]{20,}|\d+/g, "#"));
      const calls = variant === "tracked" ? 1 : 0;
      expect(judge).toHaveBeenCalledTimes(calls);
      expect(listed).toHaveBeenCalledTimes(calls);
      expect(finished(runId)).toMatchObject({ "experiment.request-tracking": variant });
      expect(finished(runId)?.["run.requests_open"]).toBe(variant === "tracked" ? 3 : undefined);
    }
    expect(sent[0]).toBe(sent[1]);
  });

  it("makes no call when nothing was asked in parts", async () => {
    const { run, requests, judge } = await chat({ answers: [{ text: "Hello!" }] });
    await run("Hi");
    expect(requests).toHaveLength(1);
    expect(judge).not.toHaveBeenCalled();
  });

  it("names open plan steps and missed parts in one message", async () => {
    const plan = (done: boolean): Answer => ({
      call: { name: "work_plan", args: { steps: [{ text: "Check the build", done }] } },
    });
    const { run, requests, reminder, finished } = await chat({
      answers: [plan(false), { text: "The login is fixed." }, plan(true), { text: "All done." }],
      judge: judged("done", "missed", "missed"),
    });
    const runId = await run();
    expect(requests).toHaveLength(4);
    expect(reminder(2)).toMatch(/update the docs.*email Sam.*Check the build/);
    expect(finished(runId)).toMatchObject({
      "run.requests_missed": 2,
      "run.work_plan_reminders": 1,
    });
  });

  it.each<[string, Judge, number | undefined]>([
    ["is not sure", judged(["missed", 0.6], "unclear", "done"), 0],
    ["is down", () => undefined, undefined],
    ["cannot be read", () => "I think the docs are missing.", undefined],
  ])("lets the reply stand when the check %s", async (_name, judge, missed) => {
    const { run, requests, said, finished, status } = await chat({
      answers: [{ text: "The login is fixed." }],
      judge,
    });
    const runId = await run();
    expect(await status(runId)).toBe("completed");
    expect(requests).toHaveLength(1);
    expect(await said()).toEqual(["The login is fixed."]);
    expect(finished(runId)).toMatchObject({
      "run.requests_open": 3,
      "run.requests_continued": false,
    });
    expect(finished(runId)?.["run.requests_missed"]).toBe(missed);
  });

  it("counts its check toward the run's spending limit, and leaves out one that does not fit", async () => {
    for (const spentUsd of [0, 99.99]) {
      const judge = judged("done", "done", "done");
      const { id, listed, run, requests, said, finished, status } = await chat({
        answers: [
          async () => {
            // The list of what was asked is made beside the reply, by the same small model.
            await vi.waitFor(() => expect(listed).toHaveBeenCalled());
            const { id: runId } = await system.run.findFirstOrThrow({ where: { userId: id } });
            // As a helper of the run would.
            await system.usageRecord.create({
              data: {
                ...{ userId: id, spaceId: id, parentRunId: runId, costUsd: spentUsd },
                ...{ provider: "openrouter", model: MAIN_MODEL },
              },
            });
            return { text: "The login is fixed." };
          },
        ],
        judge,
        runLimitCents: 10_000,
      });
      const runId = await run();
      expect(judge).toHaveBeenCalledTimes(spentUsd ? 0 : 1);
      const checks = await system.usageRecord.findMany({
        where: { parentRunId: runId, model: { contains: "gpt-4o-mini" } },
      });
      expect(checks).toHaveLength(spentUsd ? 1 : 2);
      expect(checks.every(({ heldUsd }) => heldUsd !== null)).toBe(true);
      // The reply was whole, so nothing about a limit is added to it.
      expect(requests).toHaveLength(1);
      expect(await said()).toEqual(["The login is fixed."]);
      expect(await status(runId)).toBe("completed");
      expect(finished(runId)?.["run.end_reason"]).toBe("completed");
    }
  });

  it("asks a model that can only pick one question a part, in one call", async () => {
    const asked: Record<string, unknown>[] = [];
    const answers = async (_url: string, init: { body: string }) => {
      const { state, questions } = JSON.parse(init.body);
      asked.push(state);
      const choices = state.parts
        ? ["done", "missed", "told"]
        : Object.values<string>(state.lines).map((line) =>
            PARTS.some((part) => line.includes(part)) ? "request" : "other",
          );
      return Response.json({
        answers: Object.fromEntries(
          Object.keys(questions).map((id, index) => [
            id,
            { type: "choice", choice: choices[index], probabilities: { [choices[index]!]: 0.98 } },
          ]),
        ),
        usage: { input_tokens: 10, output_tokens: 0 },
      });
    };
    vi.stubGlobal("fetch", vi.fn(answers));
    const { run, requests, reminder } = await chat({
      answers: [{ text: "The login is fixed. I need Sam's address." }, { text: "Docs updated." }],
      checkModel: "typesafe/jev-1.14",
    });
    await run();
    expect(asked).toHaveLength(2);
    expect(asked[1]).toMatchObject({
      request: LIST,
      parts: { p1: PARTS[0], p2: PARTS[1], p3: PARTS[2] },
      reply: "The login is fixed. I need Sam's address.",
    });
    expect(requests).toHaveLength(2);
    expect(reminder(1)).toContain("update the docs");
    expect(reminder(1)).not.toContain("email Sam");
  });

  it("lets the reply stand when the check takes too long", async () => {
    onlyDeadline(10_000, 300);
    const { run, requests, said, status } = await chat({
      answers: [{ text: "The login is fixed." }],
      judge: () => new Promise(() => undefined),
    });
    expect(await status(await run())).toBe("completed");
    expect(requests).toHaveLength(1);
    expect(await said()).toEqual(["The login is fixed."]);
  });

  /** A check that answers only after the test acted, with a missed part. No deadline ends it. */
  const slowJudge = () => {
    onlyDeadline();
    const asked = deferred();
    const answer = deferred();
    const judge = vi.fn<Judge>(async (prompt, signal) => {
      asked.resolve();
      await answer.promise;
      return judged("missed", "missed", "missed")(prompt, signal);
    });
    return { asked, answer, judge };
  };

  it("lets a message from the person win over the check", async () => {
    const { asked, answer, judge } = slowJudge();
    const { send, execute, requests, said, status, thread } = await chat({
      answers: [{ text: "The login is fixed." }],
      judge,
    });
    const runId = await send(LIST);
    const running = execute(runId);
    await asked.promise;
    await send("Leave the rest, what time is it?");
    await running;
    answer.resolve();
    expect(await status(runId)).toBe("completed");
    expect(requests).toHaveLength(1);
    expect(await said()).toEqual(["The login is fixed."]);
    // The message is answered next, by a run of its own.
    expect(
      await system.run.count({
        where: { threadId: thread.id, status: "queued", id: { not: runId } },
      }),
    ).toBe(1);
  });

  it("can be stopped while the check runs", async () => {
    const { asked, answer, judge } = slowJudge();
    const { send, execute, requests, status } = await chat({
      answers: [{ text: "The login is fixed." }],
      judge,
    });
    const runId = await send(LIST);
    const running = execute(runId);
    await asked.promise;
    await system.run.update({ where: { id: runId }, data: { status: "cancelled" } });
    await running;
    answer.resolve();
    expect(await status(runId)).toBe("cancelled");
    expect(requests).toHaveLength(1);
  });

  it("does not bring back a part the person withdrew during the run", async () => {
    const judge = judged("missed", "done");
    let withdraw = async () => {};
    const { send, run, requests, reminder } = await chat({
      answers: [
        async () => {
          await withdraw();
          return write("docs.txt");
        },
        { text: "The docs are updated." },
        { text: "The login is fixed too." },
      ],
      lists: [
        { requests: PARTS },
        { requests: [], withdrawn: [{ id: 3, words: "No need to email Sam" }] },
      ],
      judge,
    });
    withdraw = async () => {
      await send("No need to email Sam");
    };
    await run();
    expect(requests).toHaveLength(3);
    const parts = /<parts>(.*)<\/parts>/.exec(judge.mock.calls[0]![0])![1];
    expect(parts).toMatch(/fix the login.*update the docs/);
    expect(parts).not.toContain("Sam");
    expect(reminder(2)).toContain("fix the login");
  });

  it("judges a routine by its own instruction", async () => {
    const { id, bot, thread, deps, execute, said, reminder, status } = await chat({
      answers: [{ text: "The login is fixed." }, { text: "The docs are updated." }],
      judge: judged("done", "missed", "done"),
    });
    const due = new Date();
    const routine = await system.routine.create({
      data: {
        ...{ spaceId: id, botId: bot.id, userId: id, threadId: thread.id },
        ...{ name: "Upkeep", prompt: LIST, crons: ["* * * * *"], active: true, nextRunAt: due },
      },
    });
    const executor = createRunExecutor(deps as Parameters<typeof createRunExecutor>[0]);
    await runAsTenant({ spaceId: id, userId: id }, () =>
      executor.wakeRoutine(routine.id, due.toISOString()),
    );
    const run = await system.run.findFirstOrThrow({ where: { routineId: routine.id } });
    await execute(run.id);
    expect(await status(run.id)).toBe("completed");
    expect(reminder(1)).toContain("update the docs");
    expect(await said()).toEqual(["The login is fixed.", "The docs are updated."]);
  });

  it("leaves a goal to the goal's own check", async () => {
    const { send, execute, id, bot, thread, requests, judge, listed } = await chat({
      answers: [{ text: "The login is fixed." }],
    });
    const runId = await send(`/goal ${LIST}`);
    const { sourceMessageId } = await system.run.findUniqueOrThrow({ where: { id: runId } });
    await system.goal.create({
      data: {
        ...{ spaceId: id, botId: bot.id, threadId: thread.id, userId: id, sourceMessageId },
        ...{ condition: LIST, setBy: "user" },
      },
    });
    await execute(runId);
    expect(listed).toHaveBeenCalledOnce();
    expect(judge).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });

  it("goes on after an approval with the work done before it, and reminds once in all", async () => {
    const judge = judged("done", "missed", "told");
    const { id, thread, run, execute, status, said, requests, reminder, finished } = await chat({
      answers: [
        write("login.txt"),
        { text: "The login is fixed." },
        write("docs.txt"),
        { text: "The docs are updated." },
      ],
      judge,
    });
    await system.userActionApprovalRule.create({
      data: {
        ...{ userId: id, effect: "require_approval" },
        ...{ matchKind: "tool", matchValue: "write_file" },
      },
    });
    const approve = async (runId: string) => {
      expect(await status(runId)).toBe("waiting_input");
      const card = await system.message.findFirstOrThrow({
        where: { runId, role: "bot" },
        orderBy: { seq: "desc" },
      });
      const answer = { spaceId: id, threadId: thread.id, runId, messageId: card.id };
      await runAsTenant({ spaceId: id, userId: id }, () =>
        answerRunInput(db.prisma, { ...answer, answeredByUserId: id, answer: "allow" }),
      );
      await execute(runId);
    };
    const runId = await run();
    await approve(runId);
    // Resumed, it saw the approved call, missed the docs and stops for the next approval.
    expect(judge.mock.calls[0]![0]).toMatch(/write_file .*login\.txt.* succeeded/);
    expect(reminder(2)).toContain("update the docs");
    await approve(runId);
    expect(await status(runId)).toBe("completed");
    expect(requests).toHaveLength(4);
    expect(judge).toHaveBeenCalledOnce();
    expect(await said()).toEqual(expect.arrayContaining(["The login is fixed."]));
    expect((await said()).at(-1)).toBe("The docs are updated.");
    expect(finished(runId)).toMatchObject({ "run.requests_continued": true });
  });
});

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
