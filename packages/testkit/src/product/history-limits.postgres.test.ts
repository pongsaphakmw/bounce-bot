import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentRuntime } from "@rakazo/adapter-kit";
import { historyLimitsJob, historyLimitsJobKey } from "@rakazo/adapter-kit";
import {
  createThreadMessage,
  LeaseHeldError,
  readHistoryLimitState,
  runAsTenant,
  storedHistoryLimits,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createExperiments } from "../../../adapters/src/analytics/experiments.js";
import { readChatLimits } from "../../../adapters/src/runtime/context/chat-limits-pass.js";
import { discardBotIntroRun } from "../discard-bot-intro.js";
import { sessionCookieHeader } from "../index.js";
import type { ModelEmulatorRequest, ModelEmulatorStep } from "../model-emulator.js";
import { startModelEmulator } from "../model-emulator.js";
import { asSystem } from "../system-db.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const origin = "http://127.0.0.1:5173";
const LIMIT = "Don't email customer A.";
/** Long enough that a few of them fill the older history a request may hold. */
const filler = (index: number) => `Note ${index}. ${"Weekly figures look steady. ".repeat(300)}`;

type App = Awaited<ReturnType<typeof import("@rakazo/api/app").createApp>>;

/** The pass's own request, told apart from a bot's turn by its instructions. */
const isLimitsRequest = (request: ModelEmulatorRequest) =>
  JSON.stringify(request.messages).includes("You read messages people sent a bot");

/** Answers each request by what it is: the pass gets the limit it was shown. */
const step: ModelEmulatorStep = {
  expect: () => {},
  response: (request) => {
    if (!isLimitsRequest(request)) return { type: "text", text: "Noted." };
    const seq = /#(\d+): \\"Don't email/.exec(JSON.stringify(request.messages))?.[1];
    const add = seq ? [{ seq: Number(seq), words: LIMIT }] : [];
    return { type: "text", text: JSON.stringify({ add, lift: [] }) };
  },
};

async function startApp(experiments: string | undefined) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-history-limits-"));
  const { createApp } = await import("@rakazo/api/app");
  // No context strategy: the product's default.
  const handles = await createApp({
    databaseUrl: process.env.DATABASE_URL!,
    realtimeDatabaseUrl: process.env.DATABASE_URL!,
    authUrl: origin,
    webOrigin: origin,
    dataDir,
    sandboxProvider: "fake",
    agentRuntime: "pi",
    wakeupDriver: "memory",
    signupsEnabled: "true",
    encryptionKey: "history-limits-fixture-key",
    experiments,
  });
  const stop = async () => {
    await handles.stop();
    await rm(dataDir, { recursive: true, force: true });
  };
  return { handles, stop };
}

/** A person with a bot on the fixture model; `variant` picks an account in that arm. */
async function person(handles: App, baseUrl: string, modelId: string, variant: "on" | "off") {
  const db = asSystem(handles.prisma);
  const arms = createExperiments("chat-limits");
  for (;;) {
    const email = `limits-${randomUUID()}@rakazo.test`;
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ email, password: "password12", name: "Limits fixture" }),
    });
    const user = await db.user.findUniqueOrThrow({ where: { email } });
    if (arms.variant("chat-limits", user.id) !== variant) continue;
    const cookie = sessionCookieHeader(signup);
    const rpc = async <T>(procedure: string, input: unknown): Promise<T> => {
      const response = await handles.app.request(`/rpc/${procedure}`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin },
        body: JSON.stringify({ json: input }),
      });
      const body = (await response.json()) as { json: T };
      expect(response.status).toBeLessThan(400);
      return body.json;
    };
    await rpc("models/connect", { provider: "openai-compatible", modelId, baseUrl });
    const bot = await rpc<{ id: string }>("bots/create", {
      name: "Limits fixture",
      title: "",
      description: "",
      instructions: "Complete the synthetic task.",
      notifyOnFinish: false,
    });
    await discardBotIntroRun(handles, cookie, bot.id);
    await rpc("bots/update", { botId: bot.id, modelProvider: "openai-compatible", modelId });
    const thread = await db.thread.findUniqueOrThrow({ where: { botId: bot.id } });
    const send = async (text: string) => {
      const sent = await rpc<{ runId: string }>("threads/send", { botId: bot.id, text });
      await expect
        .poll(async () => (await db.run.findUnique({ where: { id: sent.runId } }))?.status, {
          timeout: 20_000,
          interval: 50,
        })
        .toBe("completed");
    };
    return { db, rpc, bot, thread, send };
  }
}

describe.skipIf(!enabled)("chat limits under the default context strategy", () => {
  it.each(["on", "off"] as const)(
    "with the switch %s, a limit that left the recent history is in the request only when on",
    async (variant) => {
      const model = await startModelEmulator({ steps: Array.from({ length: 200 }, () => step) });
      const app = await startApp(variant === "on" ? "chat-limits" : undefined);
      try {
        const { jobs } = app.handles;
        const enqueued = vi.spyOn(jobs, "enqueueIn");
        const cancelled = vi.spyOn(jobs, "cancel");
        const chat = await person(app.handles, model.baseUrl, model.model.id, variant);
        const limitsRequests = () => model.requests.filter(isLimitsRequest).length;
        for (let index = 1; index <= 45; index += 1) {
          await chat.send(index === 20 ? LIMIT : filler(index));
          // Fewer than eight unread messages cost no call.
          if (index === 7) expect(limitsRequests()).toBe(0);
        }
        await chat.send("Email customer A the figures.");

        const ask = model.requests.filter((request) => !isLimitsRequest(request)).at(-1)!;
        const messages = ask.messages.map((message) => JSON.stringify(message.content));
        const stored = await chat.db.thread.findUniqueOrThrow({ where: { id: chat.thread.id } });
        // The message itself is long gone from the request.
        expect(messages.some((content) => content.includes("Note 19. "))).toBe(false);
        if (variant === "off") {
          expect(JSON.stringify(messages)).not.toContain(LIMIT);
          expect(limitsRequests()).toBe(0);
          expect(stored.historyLimits).toBeNull();
          return;
        }
        const limits = messages.filter((content) => content.includes("<chat_limits>"));
        expect(limits).toHaveLength(1);
        expect(limits[0]).toContain(`: \\"${LIMIT}\\"`);
        // Each read is recorded as a job in the run's transaction and dropped once done.
        const key = historyLimitsJobKey(chat.thread.id);
        expect(enqueued.mock.calls.map(([, job]) => job.name)).toContain("history.limits");
        await expect.poll(() => cancelled.mock.calls.map(([name]) => name)).toContain(key);
        const [raw] = await chat.db.$queryRaw<Array<{ limits: string }>>`
          SELECT "historyLimits" AS limits FROM threads WHERE id = ${chat.thread.id}`;
        expect(raw!.limits).toMatch(/^rkz1:/);
        await chat.rpc("threads/clear", { botId: chat.bot.id });
        const cleared = await chat.db.thread.findUniqueOrThrow({ where: { id: chat.thread.id } });
        expect(cleared.historyLimits).toBeNull();
      } finally {
        await app.stop();
        await model.close();
      }
    },
    180_000,
  );
});

describe.skipIf(!enabled)("reading a chat for limits", () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  let model: Awaited<ReturnType<typeof startModelEmulator>>;

  beforeAll(async () => {
    model = await startModelEmulator({ steps: Array.from({ length: 10 }, () => step) });
    app = await startApp("chat-limits");
  });
  afterAll(async () => {
    await app?.stop();
    await model?.close();
  });

  /** A chat whose messages were written without a run ending, and a scripted pass over it. */
  async function unread(count: number) {
    const chat = await person(app.handles, model.baseUrl, model.model.id, "on");
    const { db, thread } = chat;
    const seqs: number[] = [];
    const add = async (text: string) => {
      const message = await createThreadMessage(db, {
        threadId: thread.id,
        role: "user",
        authorUserId: thread.userId,
        blocks: [{ kind: "text", text }],
      });
      seqs.push(message.seq);
    };
    for (let index = 0; index < count; index += 1)
      await add(index === 0 ? LIMIT : `Note ${index}.`);

    const prompts: string[] = [];
    let answer: () => Promise<string> = async () =>
      JSON.stringify({ add: [{ seq: seqs[0], words: LIMIT }], lift: [] });
    const runtime = {
      describe: () => ({ capabilities: { compaction: true } }),
      async *run(request: { prompt: string }) {
        prompts.push(request.prompt);
        yield { type: "done", text: await answer() };
      },
    } as unknown as AgentRuntime;
    const read = () =>
      runAsTenant({ spaceId: thread.spaceId, userId: thread.userId }, () =>
        readChatLimits(
          {
            prisma: app.handles.prisma,
            jobs: app.handles.jobs,
            runtime,
            experiments: createExperiments("chat-limits"),
            resolveModel: async () => ({ provider: "fixture", id: "fixture" }) as never,
          },
          thread.id,
          thread.userId,
        ),
      );
    const state = async () => {
      const row = await db.thread.findUniqueOrThrow({ where: { id: thread.id } });
      return readHistoryLimitState(row.historyLimits, row.historyCompactionGeneration);
    };
    const reply = (next: () => Promise<string>) => {
      answer = next;
    };
    return { ...chat, seqs, add, prompts, read, state, reply };
  }

  it("keeps the limits and the position when a call fails, and waits for newer messages", async () => {
    const chat = await unread(8);
    await chat.read();
    const before = await chat.state();
    for (let index = 0; index < 8; index += 1) await chat.add(`More ${index}.`);
    chat.reply(async () => {
      throw new Error("model unavailable");
    });
    await chat.read();
    await chat.read();

    expect(chat.prompts).toHaveLength(2);
    expect(await chat.state()).toEqual({ ...before, failedThroughSeq: chat.seqs.at(-1) });

    chat.reply(async () => "not an answer");
    for (let index = 0; index < 8; index += 1) await chat.add(`Later ${index}.`);
    await chat.read();
    // The messages of the failed call are sent again.
    expect(chat.prompts[2]).toContain("More 0.");
    expect((await chat.state()).limits).toEqual(before.limits);
  });

  it("is read by the backup job when the process that ended the run died first", async () => {
    const chat = await unread(8);
    await app.handles.jobs.enqueue(historyLimitsJob(chat.thread.id, chat.thread.userId));

    await expect
      .poll(async () => (await chat.state()).limits, { timeout: 20_000 })
      .toEqual([{ seq: chat.seqs[0], words: LIMIT }]);
  });

  it("asks in parts when the unread messages do not fit in one call", async () => {
    const chat = await unread(8);
    for (let index = 0; index < 8; index += 1) await chat.add(filler(index).repeat(2));
    await chat.read();

    expect(chat.prompts.length).toBeGreaterThan(1);
    // The later call is shown what the earlier one kept.
    expect(chat.prompts[1]).toContain("Limits already kept");
    expect((await chat.state()).readThroughSeq).toBe(chat.seqs.at(-1));
  });

  it("reads once when two runs end at once", async () => {
    const chat = await unread(8);
    const results = await Promise.allSettled([chat.read(), chat.read()]);

    expect(chat.prompts).toHaveLength(1);
    for (const result of results) {
      if (result.status === "rejected") expect(result.reason).toBeInstanceOf(LeaseHeldError);
    }
    expect((await chat.state()).limits).toEqual([{ seq: chat.seqs[0], words: LIMIT }]);
  });

  it("writes nothing when the chat is cleared while it reads", async () => {
    const chat = await unread(8);
    chat.reply(async () => {
      await chat.rpc("threads/clear", { botId: chat.bot.id });
      return JSON.stringify({ add: [{ seq: chat.seqs[0], words: LIMIT }], lift: [] });
    });
    await chat.read();

    const row = await chat.db.thread.findUniqueOrThrow({ where: { id: chat.thread.id } });
    expect(row.historyLimits).toBeNull();
  });

  it("reads only the last 200 messages of a long chat, once", async () => {
    const chat = await unread(2_000);
    await chat.read();
    await chat.read();

    expect(chat.prompts).toHaveLength(1);
    expect(chat.prompts[0]!.match(/^#\d+/gm)).toHaveLength(200);
    expect((await chat.state()).readThroughSeq).toBe(chat.seqs.at(-1));
  }, 120_000);

  it("starts over when a release without limits cleared the chat", async () => {
    const chat = await unread(8);
    await chat.db.thread.update({
      where: { id: chat.thread.id },
      data: {
        historyLimits: storedHistoryLimits(0, {
          limits: [{ seq: 1, words: "Never call." }],
          readThroughSeq: 10_000,
        }),
        historyCompactionGeneration: { increment: 1 },
      },
    });
    await chat.read();

    expect(chat.prompts[0]).not.toContain("Never call.");
    expect((await chat.state()).limits).toEqual([{ seq: chat.seqs[0], words: LIMIT }]);
  });
});
