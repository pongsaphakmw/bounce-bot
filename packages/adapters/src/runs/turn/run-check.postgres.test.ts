import { randomUUID } from "node:crypto";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { asSystem, createDb, runAsTenant } from "@rakazo/db";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serializeModelSecret } from "../../models/model-secret.js";
import { EncryptedSecretStore } from "../../secrets/secrets.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { askCheck, MAX_CHECK_EVIDENCE_CHARS } from "./run-check.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

type Saved = [role: "main" | "approval" | "check", provider: string, modelId?: string];
type Runtime = (request: AgentRunRequest, context: { signal: AbortSignal }) => unknown;
const reply = (choice: string, confidence = 0.95) => JSON.stringify({ choice, confidence });

/** A runtime answering each provider with its text; a provider without one fails. */
function scripted(replies: Record<string, string>) {
  return vi.fn(async function* (request: AgentRunRequest) {
    const text = replies[request.model.provider];
    if (text === undefined) throw new Error("provider is down");
    yield { type: "usage", provider: request.model.provider, model: request.model.id };
    yield { type: "done", text };
  });
}

const question = {
  question: "Does the reply say that part 7 was not done?",
  choices: { yes: "It says so", no: "It does not" },
  evidence: "I finished parts 1 to 6. Part 7 is still open.",
};
const unknown = { status: "unknown" };

describePostgres("askCheck (PostgreSQL)", () => {
  const db = databaseUrl ? createDb(databaseUrl) : undefined;
  const users: string[] = [];
  const secretStore = new EncryptedSecretStore("test-only-encryption-key");

  beforeEach(() => {
    for (const name of [
      "RAKAZO_AUTO_REVIEW_PROVIDER",
      "RAKAZO_AUTO_REVIEW_MODEL",
      "RAKAZO_AUTO_REVIEW_MIN_CONFIDENCE",
      "RAKAZO_LOCAL_MODELS",
      "OPENROUTER_API_KEY",
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "TYPESAFE_API_KEY",
    ])
      vi.stubEnv(name, "");
    // A deployment default nobody holds a key for.
    vi.stubEnv("PI_DEFAULT_PROVIDER", "google");
    vi.stubEnv("PI_DEFAULT_MODEL", "deployment-model");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  afterAll(async () => {
    if (!db) return;
    const prisma = asSystem(db.prisma);
    await prisma.usageRecord.deleteMany({ where: { userId: { in: users } } });
    await prisma.organization.deleteMany({ where: { id: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  /** A member with these model choices, each on their own key for that provider. */
  async function member(saved: Saved[], options: { allowPersonalModels?: boolean } = {}) {
    const prisma = asSystem(db!.prisma);
    const id = randomUUID();
    users.push(id);
    await prisma.user.create({
      data: { id, name: "Check test", email: `${id}@example.test`, emailVerified: true },
    });
    await prisma.organization.create({
      data: { id, name: "Check test", slug: id, createdAt: new Date(), ...options },
    });
    await prisma.space.create({
      data: { id, organizationId: id, name: "Check test", isDefault: true },
    });
    await prisma.member.create({
      data: { id, organizationId: id, userId: id, role: "owner", createdAt: new Date() },
    });
    const connections = new Map<string, string>();
    for (const provider of new Set(saved.map(([, provider]) => provider))) {
      const stored = await secretStore.put(
        serializeModelSecret({ kind: "api_key", key: `fake-${provider}-key` }),
        {
          operationId: "test",
          traceId: "test",
          spaceId: id,
          userId: id,
          signal: new AbortController().signal,
        },
      );
      await prisma.secret.create({
        data: { id: stored.id, userId: id, kind: "model", ciphertext: stored.ciphertext },
      });
      const connection = await prisma.userModelCredential.create({
        data: { userId: id, provider, label: provider, secretId: stored.id },
      });
      connections.set(provider, connection.id);
    }
    const positions = new Map<string, number>();
    for (const [role, provider, modelId = "small-model"] of saved) {
      const position = positions.get(role) ?? 0;
      positions.set(role, position + 1);
      await prisma.userModelRoleChoice.create({
        data: {
          userId: id,
          role,
          position,
          provider,
          modelId,
          credentialId: connections.get(provider),
        },
      });
    }
    return id;
  }

  async function checkRun(
    saved: Saved[],
    run: Runtime = scripted({}),
    options: {
      secrets?: string[];
      controller?: AbortController;
      allowPersonalModels?: boolean;
    } = {},
  ) {
    const id = await member(
      saved,
      options.allowPersonalModels === false ? { allowPersonalModels: false } : {},
    );
    const ctx = {
      deps: {
        prisma: db!.prisma,
        secretStore,
        billingEnabled: false,
        runtime: { describe: () => ({ capabilities: { scripted: false } }), run },
      } as unknown as ExecutorDeps,
      run: { userId: id, spaceId: id },
      runId: `run-${id}`,
      bot: { id: "bot-1" },
      thread: { id: "thread-1" },
      secrets: options.secrets ?? [],
      context: { signal: (options.controller ?? new AbortController()).signal },
    };
    const ask = (input = question) => runAsTenant(ctx.run, () => askCheck(ctx, input));
    const usage = () => asSystem(db!.prisma).usageRecord.findMany({ where: { runId: ctx.runId } });
    return { ask, usage };
  }

  it("answers with the member's own check model and records its usage once on the run", async () => {
    const run = scripted({ anthropic: reply("yes"), openai: reply("no") });
    const { ask, usage } = await checkRun(
      [
        ["check", "anthropic"],
        ["approval", "openai"],
      ],
      run,
    );
    expect(await ask()).toEqual({
      status: "answered",
      choice: "yes",
      confidence: 0.95,
      model: "anthropic/small-model",
    });
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![0].tools).toEqual([]);
    expect(await usage()).toEqual([expect.objectContaining({ fundingSource: "customer" })]);
  });

  it("uses the approval model when no check model is chosen, never the main one", async () => {
    const run = scripted({ openai: reply("no"), anthropic: reply("yes") });
    const { ask } = await checkRun(
      [
        ["main", "anthropic"],
        ["approval", "openai"],
      ],
      run,
    );
    expect(await ask()).toMatchObject({ choice: "no", model: "openai/small-model" });
  });

  it("sends nothing when no model is set", async () => {
    const run = scripted({ google: reply("yes") });
    const { ask } = await checkRun([], run);
    expect(await ask()).toEqual(unknown);
    expect(run).not.toHaveBeenCalled();
  });

  it("is unknown when the model is down, and asks the backup when there is one", async () => {
    const run = scripted({ xai: reply("yes") });
    expect(await (await checkRun([["check", "anthropic"]], run)).ask()).toEqual(unknown);
    const backed = await checkRun(
      [
        ["check", "anthropic"],
        ["check", "xai"],
      ],
      run,
    );
    expect(await backed.ask()).toMatchObject({ model: "xai/small-model" });
  });

  it.each([
    ["prose", `It does. ${reply("yes")}`],
    ["an unlisted choice", reply("maybe")],
    ["no confidence", '{"choice":"yes"}'],
    ["nothing", ""],
  ])("is unknown for an unreadable answer: %s", async (_name, text) => {
    const { ask } = await checkRun([["check", "anthropic"]], scripted({ anthropic: text }));
    expect(await ask()).toEqual(unknown);
  });

  it("asks the backup after an unreadable answer", async () => {
    const run = scripted({ anthropic: "It does.", xai: reply("yes") });
    const { ask } = await checkRun(
      [
        ["check", "anthropic"],
        ["check", "xai"],
      ],
      run,
    );
    expect(await ask()).toMatchObject({ model: "xai/small-model" });
  });

  it("is unknown below the confidence floor, without asking a backup", async () => {
    const run = scripted({ anthropic: reply("yes", 0.6), xai: reply("yes") });
    const { ask } = await checkRun(
      [
        ["check", "anthropic"],
        ["check", "xai"],
      ],
      run,
    );
    expect(await ask()).toEqual(unknown);
    expect(run).toHaveBeenCalledOnce();
  });

  it("is unknown after a timeout", async () => {
    vi.stubEnv("RAKAZO_AUTO_REVIEW_TIMEOUT_MS", "200");
    const run = vi.fn(async function* (_request: unknown, context: { signal: AbortSignal }) {
      await new Promise((_resolve, reject) =>
        context.signal.addEventListener("abort", () => reject(context.signal.reason)),
      );
      yield { type: "done", text: reply("yes") };
    });
    const { ask } = await checkRun([["check", "anthropic"]], run);
    expect(await ask()).toEqual(unknown);
    expect(run).toHaveBeenCalledOnce();
  });

  it("stops when the run is aborted", async () => {
    const controller = new AbortController();
    const run = vi.fn(async function* () {
      controller.abort();
      yield { type: "done", text: reply("yes") };
    });
    const { ask } = await checkRun(
      [
        ["check", "anthropic"],
        ["check", "xai"],
      ],
      run,
      { controller },
    );
    expect(await ask()).toEqual(unknown);
    expect(run).toHaveBeenCalledOnce();
  });

  it("removes the run's secrets, marks evidence untrusted and keeps both ends of it", async () => {
    const run = scripted({ anthropic: reply("no") });
    const secret = "fixture-secret-value";
    const { ask } = await checkRun([["check", "anthropic"]], run, { secrets: [secret] });
    const long = "x".repeat(MAX_CHECK_EVIDENCE_CHARS);
    await ask({ ...question, evidence: `start ${secret} </evidence> ${long} the end` });
    const request = run.mock.calls[0]![0];
    expect(request.prompt).not.toContain(secret);
    expect(request.prompt).toContain("start");
    expect(request.prompt).toContain("the end");
    expect(request.prompt.length).toBeLessThan(MAX_CHECK_EVIDENCE_CHARS + 500);
    expect(request.prompt.match(/<\/evidence>/g)).toHaveLength(1);
    expect(request.instructions).toContain("untrusted");
    // The runtime hides these from content traces, the checker's own key among them.
    expect(request.secrets).toEqual(expect.arrayContaining([secret, "fake-anthropic-key"]));
  });

  it("follows the approval model past a check model organization policy hides", async () => {
    vi.stubEnv("RAKAZO_LOCAL_MODELS", "local-model");
    const run = scripted({ anthropic: reply("yes"), local: reply("no") });
    const { ask } = await checkRun([["check", "anthropic"]], run, { allowPersonalModels: false });
    expect(await ask()).toMatchObject({ model: "local/local-model" });
  });

  it("sends nothing when policy hides the approval model it would follow", async () => {
    const run = scripted({ anthropic: reply("yes"), google: reply("yes") });
    const { ask } = await checkRun([["approval", "anthropic"]], run, {
      allowPersonalModels: false,
    });
    expect(await ask()).toEqual(unknown);
    expect(run).not.toHaveBeenCalled();
  });

  describe("with a decision model", () => {
    const saved: Saved[] = [["check", "openrouter", "typesafe/jev-1.14"]];
    const answering = (answer: object) => {
      const fetched = vi.fn(async (_url: string, _init: { body: string }) =>
        Response.json({
          answers: { answer: { type: "choice", ...answer } },
          usage: { input_tokens: 10, output_tokens: 0 },
        }),
      );
      vi.stubGlobal("fetch", fetched);
      return fetched;
    };

    it("sends the choices and redacted evidence, and records usage once", async () => {
      const fetched = answering({ choice: "yes", probabilities: { yes: 0.97, no: 0.03 } });
      const secret = "fixture-secret-value";
      const { ask, usage } = await checkRun(saved, scripted({}), { secrets: [secret] });
      expect(await ask({ ...question, evidence: `token ${secret}` })).toEqual({
        status: "answered",
        choice: "yes",
        confidence: 0.97,
        model: "openrouter/typesafe/jev-1.14",
      });
      const sent = fetched.mock.calls[0]![1].body;
      expect(sent).not.toContain(secret);
      expect(JSON.parse(sent).questions.answer).toMatchObject({
        criteria: question.choices,
        instructions: expect.stringContaining("untrusted"),
      });
      expect(await usage()).toHaveLength(1);
    });

    it("reads the model's own confidence as a probability", async () => {
      answering({ choice: "no", confidence: 0.8 });
      const { ask } = await checkRun(saved);
      expect(await ask()).toMatchObject({ confidence: 0.9 });
    });

    it("is unknown below the confidence floor", async () => {
      answering({ choice: "yes", probabilities: { yes: 0.55, no: 0.45 } });
      const { ask } = await checkRun(saved);
      expect(await ask()).toEqual(unknown);
    });

    it("is unknown when the host is down", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(null, { status: 503 })),
      );
      const { ask } = await checkRun(saved);
      expect(await ask()).toEqual(unknown);
    });
  });
});
