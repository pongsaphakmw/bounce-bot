import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdapterContext, AgentRunRequest, JobPublisher } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import {
  answerRunInput,
  asSystem,
  clearThread,
  createDb,
  createThreadEvents,
  migrateContent,
  readAccountExport,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { serializeModelSecret } from "../../models/model-secret.js";
import { PostgresRealtimeFanout } from "../../notifications/realtime.js";
import { FakeSandboxProvider } from "../../providers/computer/fake/fake-sandbox.js";
import { ScriptedAgentRuntime } from "../../runtime/scripted-runtime.js";
import { EncryptedSecretStore } from "../../secrets/secrets.js";
import { LocalAgentHomeStore } from "../../storage/home.js";
import type { RunContext } from "../assembly/run-context.js";
import { createRunExecutor } from "../executor/executor.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { listFirstRequest, listJoinedRequests, openRequestParts } from "./request-list.js";
import { LONG_REQUEST_CHARS } from "./request-parts.js";
import { serializeTurnCheckpoint } from "./turn-checkpoint.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && databaseUrl ? describe : describe.skip;

type Checked = { prompt: string; instructions: string; signal: AbortSignal };
/** The check model's reply to one message; undefined is an outage. */
type Checker = (asked: Checked) => unknown;
type Turn = (request: AgentRunRequest, context: AdapterContext) => AsyncGenerator<unknown>;

/** Answers with these replies in turn. */
const replies = (...list: unknown[]) => vi.fn<Checker>(() => list.shift());
const asks = (...requests: string[]) => ({ requests });

describePostgres("the list of what a run was asked (PostgreSQL)", () => {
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
    dataDir = await mkdtemp(join(tmpdir(), "rakazo-request-list-"));
    const model = { defaultModelProvider: "openrouter", defaultModelId: "openai/gpt-4o" };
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
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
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

  async function person(spaceId?: string) {
    const id = randomUUID();
    users.push(id);
    await system.user.create({
      data: { id, name: "List test", email: `${id}@example.test`, emailVerified: true },
    });
    const organizationId = spaceId ?? id;
    if (!spaceId) {
      await system.organization.create({
        data: { id, name: "List test", slug: id, createdAt: new Date() },
      });
      await system.space.create({
        data: { id, organizationId: id, name: "List test", isDefault: true },
      });
    }
    // The database adds an organization's member to its default Space.
    await system.member.create({
      data: { id, organizationId, userId: id, role: "owner", createdAt: new Date() },
    });
    return id;
  }

  /** The member's check model: a chat model, or one that can only pick. */
  async function setCheckModel(userId: string, provider: string, modelId = "small-model") {
    const stored = await secretStore.put(
      serializeModelSecret({ kind: "api_key", key: `fake-${provider}-key` }),
      {
        operationId: "test",
        traceId: "test",
        spaceId: userId,
        userId,
        signal: new AbortController().signal,
      },
    );
    await system.secret.create({
      data: { id: stored.id, userId, kind: "model", ciphertext: stored.ciphertext },
    });
    const { id: credentialId } = await system.userModelCredential.create({
      data: { userId, provider, label: provider, secretId: stored.id },
    });
    const role = { userId, role: "check", position: 0 };
    await system.userModelRoleChoice.deleteMany({ where: role });
    await system.userModelRoleChoice.create({
      data: { ...role, provider, modelId, credentialId },
    });
  }

  /** One person's bot, its chat, and the ways a message or an attempt reaches a run there. */
  async function chat(options: { variant?: string; checker?: Checker; turn?: Turn } = {}) {
    const id = await person();
    await setCheckModel(id, "anthropic");
    const computer = await system.computer.create({
      data: { spaceId: id, userId: id, scopeKey: id, homeKey: id, kind: "fake", state: "running" },
    });
    const bot = await system.bot.create({
      data: { spaceId: id, userId: id, name: "Fixture", color: "test", computerId: computer.id },
    });
    const thread = await system.thread.create({ data: { spaceId: id, userId: id, botId: bot.id } });
    const owner = { spaceId: id, userId: id };
    const events = createThreadEvents(db.prisma, realtime);
    const checker = options.checker ?? replies();
    const variant = vi.fn(() => options.variant ?? "tracked");
    const prompts: string[] = [];
    const runtime = {
      describe: () => ({
        ...new ScriptedAgentRuntime().describe(),
        capabilities: { streaming: true, compaction: false, tools: true, scripted: false },
      }),
      abort: async () => undefined,
      async *run(request: AgentRunRequest, context: AdapterContext) {
        if (request.runId!.endsWith(":check")) {
          const { prompt, instructions } = request;
          const reply = await checker({
            prompt,
            instructions: instructions ?? "",
            signal: context.signal,
          });
          if (reply === undefined) throw new Error("provider is down");
          yield { type: "done", text: typeof reply === "string" ? reply : JSON.stringify(reply) };
          return;
        }
        prompts.push(JSON.stringify([request.instructions, request.prompt, request.tools]));
        yield* options.turn!(request, context);
      },
    };
    const deps = {
      prisma: db.prisma,
      events,
      realtime,
      jobs: {
        ...{ enqueue: vi.fn(async () => undefined), enqueueIn: vi.fn(async () => undefined) },
        ...{ cancel: vi.fn(async () => undefined), cancelIn: vi.fn(async () => undefined) },
      } as unknown as JobPublisher,
      sandbox: new FakeSandboxProvider(),
      runtime,
      home: new LocalAgentHomeStore(dataDir),
      memory: { read: async () => ({ documents: [] }) },
      memoryProviders: { resolve: async () => null },
      secretStore,
      secrets: [],
      deploymentModelKey: "fake-fixture-model-key",
      deploymentModelConfigured: true,
      billingEnabled: false,
      experiments: { variant, tags: () => undefined },
      dataDir,
    } as unknown as ExecutorDeps;
    const asOwner = <T>(work: () => Promise<T>) => runAsTenant(owner, work);

    const send = (
      text: string | MessageBlock[],
      sent: { authorUserId?: string | null; clientNonce?: string; trigger?: "messaging" } = {},
    ) => {
      const blocks = typeof text === "string" ? [{ kind: "text" as const, text }] : text;
      return asOwner(() =>
        events.sendUserMessage({
          ...owner,
          threadId: thread.id,
          botId: bot.id,
          authorUserId: sent.authorUserId === null ? undefined : (sent.authorUserId ?? id),
          blocks,
          prompt: "fixture",
          trigger: sent.trigger ?? "user",
          clientNonce: sent.clientNonce,
        }),
      );
    };
    /** A worker's hold on a run, without a turn. `fence` is the attempt it belongs to. */
    const hold = async (runId: string, fence = 1, workerId = `worker-${fence}`) => {
      const run = await system.run.update({
        where: { id: runId },
        data: { status: "running", leaseOwner: workerId, leaseFence: fence },
      });
      const ctx = {
        deps,
        run,
        runId,
        workerId,
        fence,
        bot,
        thread,
        secrets: [] as string[],
        context: { signal: new AbortController().signal },
        state: {},
      } as unknown as RunContext;
      return {
        ctx,
        start: (routineInstructions?: string) =>
          asOwner(async () => {
            listFirstRequest(ctx, routineInstructions);
            await ctx.state.requestList;
          }),
        /** The messages sent since join the run, as between two model calls. */
        join: () =>
          asOwner(async () => {
            const lease = { leaseOwner: workerId, leaseFence: fence };
            const claimed = await events.claimSteering({
              ...lease,
              threadId: thread.id,
              botId: bot.id,
              runId,
              seenIds: [],
            });
            listJoinedRequests(ctx, claimed);
            return claimed;
          }),
        open: () => asOwner(async () => (await openRequestParts(ctx)).map((part) => part.words)),
        parts: () => asOwner(() => openRequestParts(ctx)),
      };
    };
    /** Sends a message that starts a run, lists it and returns the run's hold. */
    const started = async (...sent: Parameters<typeof send>) => {
      const { runId, messageId } = await send(...sent);
      const held = await hold(runId!);
      await held.start();
      return { ...held, runId: runId!, messageId };
    };
    const rows = () => system.runRequest.findMany({ where: { spaceId: id } });
    const execute = (runId: string, workerId: string) =>
      asOwner(() =>
        createRunExecutor(deps as Parameters<typeof createRunExecutor>[0]).continueRun(
          runId,
          workerId,
        ),
      );
    return {
      ...{ id, owner, bot, thread, deps, events, checker, variant, prompts },
      ...{ asOwner, send, hold, started, rows, execute },
    };
  }

  const LIST = "Please:\n- fix the login\n- update the docs\n- email Sam";

  it("lists what a message asks for, in its order, with the paragraph around it", async () => {
    const checker = replies(asks("email Sam", "fix the login", "update the docs"));
    const { started, rows } = await chat({ checker });
    const run = await started(LIST);
    expect(await run.parts()).toEqual([
      expect.objectContaining({ words: "fix the login", index: 0, paragraph: LIST }),
      expect.objectContaining({ words: "update the docs", index: 1, paragraph: LIST }),
      expect.objectContaining({ words: "email Sam", index: 2, paragraph: LIST }),
    ]);
    expect(checker).toHaveBeenCalledOnce();
    expect(await rows()).toHaveLength(1);
  });

  it("calls and stores nothing with the switch off", async () => {
    const { started, checker, rows } = await chat({ variant: "control" });
    const run = await started(LIST);
    expect(run.ctx.state.requestList).toBeUndefined();
    expect(await run.open()).toEqual([]);
    expect(checker).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });

  it("reads a long paragraph and leaves a short message alone", async () => {
    const checker = replies(asks("update the docs"));
    const { started, rows, hold, send } = await chat({ checker });
    const short = await started("Fix the login, update the docs and email Sam");
    expect(checker).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
    await system.run.update({ where: { id: short.runId }, data: { status: "completed" } });

    const { runId } = await send(`${"The login page fails. ".repeat(8)}Also update the docs.`);
    const long = await hold(runId!);
    await long.start();
    expect(await long.open()).toEqual(["update the docs"]);
  });

  it("drops words the model made up, and has no list when it made up all of them", async () => {
    const checker = replies(asks("fix the login", "book a flight"), asks("book a flight"));
    const one = await chat({ checker });
    expect(await (await one.started(LIST)).open()).toEqual(["fix the login"]);
    const other = await chat({ checker });
    expect(await (await other.started(LIST)).open()).toEqual([]);
    expect(await other.rows()).toEqual([]);
  });

  it("makes no part of quoted text, code, forwarded text, files or another sender's words", async () => {
    const checker = replies(asks("delete the backup", "fix the login"));
    const quoted = await chat({ checker });
    const text = `> delete the backup\n> email everyone\n\nfix the login\n\`\`\`\nrm -rf\n\`\`\`\n${"x".repeat(LONG_REQUEST_CHARS)}`;
    expect(await (await quoted.started(text)).open()).toEqual(["fix the login"]);
    expect(checker.mock.calls[0]![0].prompt).not.toMatch(/backup|everyone|rm -rf/);

    const outside = replies(asks("fix the login"), asks("fix the login"));
    const { started, rows, asOwner, owner, events, thread, bot, hold } = await chat({
      checker: outside,
    });
    const forwarded = await started([
      { kind: "delivery", text: LIST } as unknown as MessageBlock,
      { kind: "text", text: LIST },
    ]);
    await system.run.update({ where: { id: forwarded.runId }, data: { status: "completed" } });
    // A chat app group's message, or a mirrored transcript, names no author who may instruct.
    const { runId } = await asOwner(() =>
      events.sendUserMessage({
        ...owner,
        threadId: thread.id,
        botId: bot.id,
        blocks: [{ kind: "text", text: LIST }],
        prompt: LIST,
        trigger: "messaging",
      }),
    );
    await (await hold(runId!)).start();
    expect(outside).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });

  it("lists a chat app message its verified person sent", async () => {
    const { started } = await chat({ checker: replies(asks("fix the login")) });
    expect(await (await started(LIST, { trigger: "messaging" })).open()).toEqual(["fix the login"]);
  });

  it("asks a model that can only pick about the message's own lines", async () => {
    const { id, started } = await chat();
    await setCheckModel(id, "openrouter", "typesafe/jev-1.14");
    const fetched = vi.fn(async (_url: string, init: { body: string }) => {
      const { state, questions } = JSON.parse(init.body);
      return Response.json({
        answers: Object.fromEntries(
          Object.keys(questions).map((question) => {
            const asked = /login|Sam/.test(state.lines[question.slice("line".length)]);
            const [choice, other] = asked ? ["request", "other"] : ["other", "request"];
            return [
              question,
              { type: "choice", choice, probabilities: { [choice!]: 0.98, [other!]: 0.02 } },
            ];
          }),
        ),
        usage: { input_tokens: 10, output_tokens: 0 },
      });
    });
    vi.stubGlobal("fetch", fetched);
    expect(await (await started(LIST)).open()).toEqual(["fix the login", "email Sam"]);
    expect(fetched).toHaveBeenCalledOnce();
  });

  it("has no list after an outage, an unreadable answer or a timeout, and tries again later", async () => {
    const answers: Checker[] = [
      () => undefined,
      () => "I would list the login.",
      ({ signal }) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        ),
      () => asks("fix the login"),
    ];
    vi.stubEnv("RAKAZO_AUTO_REVIEW_TIMEOUT_MS", "300");
    const { send, hold, rows } = await chat({ checker: (asked) => answers.shift()!(asked) });
    const { runId } = await send(LIST);
    for (const fence of [1, 2, 3]) {
      const attempt = await hold(runId!, fence);
      await attempt.start();
      expect(await attempt.open()).toEqual([]);
      expect(await rows()).toEqual([]);
    }
    const attempt = await hold(runId!, 4);
    await attempt.start();
    expect(await attempt.open()).toEqual(["fix the login"]);
  });

  it("adds and withdraws parts with messages that join the run, two at once included", async () => {
    const checker = replies(
      asks("fix the login", "update the docs", "email Sam"),
      { requests: ["email Kim instead"], withdrawn: [{ id: 3, words: "Don't email Sam" }] },
      { requests: ["add a test"], withdrawn: [{ id: 1, words: "the login is fine" }] },
    );
    const { started, send, rows } = await chat({ checker });
    const run = await started(LIST);
    await send("Don't email Sam, email Kim instead");
    await send("add a test. the login is fine");
    expect(await run.join()).toHaveLength(2);
    expect(await run.open()).toEqual(["update the docs", "email Kim instead", "add a test"]);
    // The second was read against the list the first one left.
    expect(checker.mock.calls[2]![0].prompt).toMatch(/3\. email Kim instead/);
    expect(await rows()).toHaveLength(3);
    // Claimed again by a restarted attempt, they are not read twice.
    await run.join();
    expect(await run.open()).toHaveLength(3);
    expect(checker).toHaveBeenCalledTimes(3);
  });

  it("lists an answer typed to the run's question, and a waiting message only once it is read", async () => {
    const checker = replies(asks("fix the login"), asks("email Sam"), asks("update the docs"));
    const { id, bot, started, send, hold } = await chat({ checker });
    const run = await started(LIST);
    const linked = async (text: string) => {
      const { messageId } = await send(text);
      return system.message.update({ where: { id: messageId }, data: { runId: run.runId } });
    };
    const answer = await linked("Yes, and email Sam");
    await system.steeringMessage.deleteMany({ where: { messageId: answer.id } });
    await linked("then update the docs");
    const resumed = await hold(run.runId, 2);
    await resumed.start();
    expect(await resumed.open()).toEqual(["fix the login", "email Sam"]);
    await resumed.join();
    expect(await resumed.open()).toEqual(["fix the login", "email Sam", "update the docs"]);
    expect(await system.steeringMessage.count({ where: { userId: id, botId: bot.id } })).toBe(1);
  });

  it("takes nothing from another person in the chat", async () => {
    const checker = replies(asks("fix the login"), {
      requests: [],
      withdrawn: [{ id: 1, words: "drop the login" }],
    });
    const { id, started, send, asOwner, checker: asked } = await chat({ checker });
    const run = await started(LIST);
    const other = await person(id);
    const { messageId } = await send("drop the login", { authorUserId: other });
    await asOwner(async () => listJoinedRequests(run.ctx, [{ messageId, origin: "user" }]));
    expect(await run.open()).toEqual(["fix the login"]);
    expect(asked).toHaveBeenCalledOnce();
  });

  it.each([
    ["an attempt that lost the run", { leaseFence: 2, leaseOwner: "worker-2" }],
    ["a run that ended", { status: "completed" }],
    ["a stopped run", { status: "cancelled" }],
  ])("saves nothing for %s", async (_name, change) => {
    const asked = deferred();
    const answer = deferred();
    const { send, hold, rows } = await chat({
      checker: async () => {
        asked.resolve();
        await answer.promise;
        return asks("fix the login");
      },
    });
    const { runId } = await send(LIST);
    const listed = (await hold(runId!)).start();
    await asked.promise;
    await system.run.update({ where: { id: runId! }, data: change });
    answer.resolve();
    await listed;
    expect(await rows()).toEqual([]);
  });

  it("lists a routine's own instruction, and not a skill's text in it", async () => {
    const checker = replies(asks("fix the login"));
    const { send, hold } = await chat({ checker });
    const { runId } = await send("Hi");
    await system.run.update({
      where: { id: runId! },
      data: { trigger: "routine", sourceMessageId: null },
    });
    const run = await hold(runId!);
    await run.start(`Use skill: tidy\n\n${LIST}`);
    expect(checker).not.toHaveBeenCalled();
    await run.start(LIST);
    await run.start(LIST);
    expect(await run.open()).toEqual(["fix the login"]);
    expect(checker).toHaveBeenCalledOnce();
  });

  it("lists a goal's condition once, and its next turn goes on with what is left", async () => {
    const checker = replies(asks("fix the login", "update the docs"), {
      requests: [],
      withdrawn: [{ id: 1, words: "leave the login" }],
    });
    const { id, bot, thread, send, hold } = await chat({ checker });
    const { runId, messageId } = await send(`/goal ${LIST}\nverify: pnpm test`);
    const goal = {
      ...{ spaceId: id, botId: bot.id, threadId: thread.id, userId: id },
      ...{ condition: LIST, setBy: "user" },
    };
    const refused = await hold(runId!);
    await refused.start();
    expect(checker).not.toHaveBeenCalled();
    await system.goal.create({ data: { ...goal, sourceMessageId: messageId } });
    const first = await hold(runId!, 2);
    await first.start();
    expect(checker.mock.calls[0]![0].prompt).not.toMatch(/verify|goal/);
    await send("leave the login");
    await first.join();
    expect(await first.open()).toEqual(["update the docs"]);

    const { taskId } = first.ctx.run;
    await system.run.update({ where: { id: runId! }, data: { status: "completed" } });
    const next = await system.run.create({
      data: {
        ...{ spaceId: id, botId: bot.id, threadId: thread.id, userId: id, taskId },
        ...{ status: "queued", trigger: "follow_up", sourceMessageId: messageId },
      },
    });
    const turn = await hold(next.id);
    await turn.start();
    expect(await turn.open()).toEqual(["update the docs"]);
    expect(checker).toHaveBeenCalledTimes(2);
  });

  it("removes the run's secrets from what is asked and stored", async () => {
    const secret = "fixture-secret-value";
    const checker = vi.fn<Checker>(({ prompt }) => asks(/- (use .*)/.exec(prompt)![1]!));
    const { send, hold, rows } = await chat({ checker });
    const { runId } = await send(`Please\n- use ${secret} to sign in`);
    const run = await hold(runId!);
    run.ctx.secrets.push(secret);
    await run.start();
    expect(await run.open()).toEqual([expect.stringMatching(/^use .* to sign in$/)]);
    expect(JSON.stringify([checker.mock.calls, await rows()])).not.toContain(secret);
  });

  it("is encrypted, kept from other people, cleared with its chat and in the account export by message", async () => {
    const checker = replies(asks("fix the login"), asks("fix the login"));
    const { id, owner, bot, thread, started, rows } = await chat({ checker });
    const run = await started(LIST);
    // A routine's instruction has no message to be deleted with.
    await run.start(LIST);
    expect(await rows()).toHaveLength(2);
    /** How many of the two rows can be read in the database itself. */
    const readable = async () => {
      const { rows } = await runAsSystem("read stored requests", () =>
        db.pool.query<{ request: string }>(
          `SELECT request::text AS request FROM run_requests WHERE "runId" = $1`,
          [run.runId],
        ),
      );
      expect(rows).toHaveLength(2);
      return rows.filter(({ request }) => request.includes("fix the login")).length;
    };
    expect(await readable()).toBe(0);
    await migrateContent(system, { mode: "decrypt" });
    expect(await readable()).toBe(2);
    expect(await run.open()).toEqual(["fix the login", "fix the login"]);
    await migrateContent(system, { mode: "encrypt" });
    expect(await readable()).toBe(0);
    expect(await run.open()).toEqual(["fix the login", "fix the login"]);

    const stranger = await person();
    const seen = (actor: { spaceId: string; userId: string }) =>
      runAsTenant(actor, () => db.prisma.runRequest.count({ where: { runId: run.runId } }));
    expect(await seen(owner)).toBe(2);
    expect(await seen({ spaceId: stranger, userId: stranger })).toBe(0);
    const colleague = { spaceId: id, userId: await person(id) };
    expect(await seen(colleague)).toBe(2);
    const shared = { botId: bot.id, memberBotId: null, memberUserId: null };
    const privateChat = { botId: null, memberBotId: bot.id, memberUserId: id };
    await system.thread.update({ where: { id: thread.id }, data: privateChat });
    expect(await seen(colleague)).toBe(0);
    expect(await seen(owner)).toBe(2);
    await system.thread.update({ where: { id: thread.id }, data: shared });

    // The export carries the words once, in the message, as it does for every run.
    const exported: string[] = [];
    for (const space of (await readAccountExport(db.prisma, id)).spaces)
      for await (const record of space.records()) exported.push(JSON.stringify(record));
    expect(exported.filter((record) => record.includes("fix the login"))).toHaveLength(1);

    await clearThread(system, { spaceId: id, botId: bot.id, threadId: thread.id });
    expect(await rows()).toEqual([]);
  });

  describe("in a real run", () => {
    const approve = async (id: string, threadId: string, runId: string) => {
      const card = await system.message.findFirstOrThrow({
        where: { runId, role: "bot" },
        orderBy: { seq: "desc" },
      });
      expect(
        await runAsTenant({ spaceId: id, userId: id }, () =>
          answerRunInput(db.prisma, {
            spaceId: id,
            threadId,
            runId,
            messageId: card.id,
            answeredByUserId: id,
            answer: "allow",
          }),
        ),
      ).toBe(true);
    };

    it("keeps the list through an approval, a worker restart and a model change", async () => {
      const checker = replies(asks("fix the login", "update the docs", "email Sam"));
      const write = ["write_file", { path: "notes.txt", content: "saved" }, "list-write"] as const;
      const turn: Turn = async function* (request) {
        if (!request.turnCheckpoint) {
          await request.onCheckpoint?.(
            () =>
              serializeTurnCheckpoint({
                version: 1,
                provider: request.model.provider,
                model: request.model.id,
                systemPrompt: "",
                pendingToolCallId: write[2],
                messages: [
                  {
                    role: "assistant",
                    content: [
                      { type: "toolCall", id: write[2], name: write[0], arguments: write[1] },
                    ],
                  },
                ],
              } as never),
            write[2],
          );
        }
        const result = await request.executeTool!(...write);
        if (JSON.stringify(result ?? null).includes("approval")) return;
        yield { type: "done", text: "Done." };
      };
      const { id, thread, send, hold, execute, rows } = await chat({ checker, turn });
      await system.userActionApprovalRule.create({
        data: {
          ...{ userId: id, effect: "require_approval" },
          ...{ matchKind: "tool", matchValue: "write_file" },
        },
      });
      const { runId } = await send(LIST);
      await execute(runId!, "first-worker");
      expect(await system.run.findUniqueOrThrow({ where: { id: runId! } })).toMatchObject({
        status: "waiting_input",
        error: null,
      });
      await vi.waitFor(async () => expect(await rows()).toHaveLength(1));

      const fetched = vi.fn();
      vi.stubGlobal("fetch", fetched);
      await setCheckModel(id, "openrouter", "typesafe/jev-1.14");
      await system.run.update({
        where: { id: runId! },
        data: { modelProvider: "openrouter", modelId: "openai/gpt-4o-mini" },
      });
      await approve(id, thread.id, runId!);
      await execute(runId!, "second-worker");
      const run = await system.run.findUniqueOrThrow({ where: { id: runId! } });
      expect(run).toMatchObject({ status: "completed", leaseFence: 2 });
      expect(await (await hold(runId!, 3)).open()).toEqual([
        "fix the login",
        "update the docs",
        "email Sam",
      ]);
      expect(checker).toHaveBeenCalledOnce();
      expect(fetched).not.toHaveBeenCalled();
    });

    it("replies without waiting for the list, and prompts the same with the switch on or off", async () => {
      const prompts: string[] = [];
      for (const variant of ["tracked", "control"]) {
        const answer = deferred();
        const checker = vi.fn<Checker>(async () => {
          await answer.promise;
          return asks("fix the login");
        });
        const fixture = await chat({
          variant,
          checker,
          turn: async function* () {
            yield { type: "done", text: "Done." };
          },
        });
        const { runId } = await fixture.send(LIST);
        await fixture.execute(runId!, "worker");
        expect(await system.run.findUniqueOrThrow({ where: { id: runId! } })).toMatchObject({
          status: "completed",
        });
        // Ids and the clock differ between any two runs.
        prompts.push(fixture.prompts.join().replace(/[\w-]{20,}|\d+/g, "#"));
        if (variant === "control") expect(checker).not.toHaveBeenCalled();
        answer.resolve();
      }
      expect(prompts[0]).toBe(prompts[1]);
    });

    it("lists a message that joins the turn under way", async () => {
      const checker = replies(asks("fix the login", "email Sam"), {
        requests: [],
        withdrawn: [{ id: 2, words: "no need to email" }],
      });
      let join: () => Promise<unknown> = async () => undefined;
      const fixture = await chat({
        checker,
        turn: async function* (request) {
          await join();
          expect(await request.claimSteering!([])).toHaveLength(1);
          yield { type: "done", text: "Done." };
          await vi.waitFor(() => expect(checker).toHaveBeenCalledTimes(2));
        },
      });
      join = () => fixture.send("no need to email");
      const { runId } = await fixture.send(LIST);
      await fixture.execute(runId!, "worker");
      expect(checker).toHaveBeenCalledTimes(2);
    });
  });
});
