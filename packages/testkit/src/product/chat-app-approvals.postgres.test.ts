import { randomInt, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BackgroundJob } from "@rakazo/adapter-kit";
import type { MessagingEnvironmentValues } from "@rakazo/adapters";
import {
  ChatSdkMessagingSurface,
  DestinationEmulator,
  messagingPlatformsFromEnv,
} from "@rakazo/adapters";
import type { createApp } from "@rakazo/api/app";
import type { MessageBlock } from "@rakazo/contracts";
import { storedMessageBlocks } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { discardBotIntroFromCreate } from "../discard-bot-intro.js";
import { sessionCookieHeader } from "../index.js";
import { asSystem } from "../system-db.js";
import type { TelegramChatMessage } from "../telegram-bot-api-fake.js";
import { TelegramBotApiFake } from "../telegram-bot-api-fake.js";

process.env.WAKEUP_DRIVER = "memory";
process.env.SANDBOX_PROVIDER = "fake";
process.env.AGENT_RUNTIME = "scripted";

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const describeIntegration = hasDb ? describe : describe.skip;

type App = Awaited<ReturnType<typeof createApp>>;
type Ask = Extract<MessageBlock, { kind: "ask" }>;
type Call = { name: string; args: Record<string, unknown> };
type Person = {
  cookie: string;
  userId: string;
  spaceId: string;
  botId: string;
  /** Their Telegram account, which is also their private chat with the bot. */
  chatId: number;
  identityId: string;
};
/** An approval as Telegram shows it, with what its two buttons carry. */
type Shown = { message: TelegramChatMessage; allow: string; deny: string };

const WRITE = "destination.write";
const write = (title: string): Call => ({ name: WRITE, args: { collection: "crm", title } });
const SECRET = "test-webhook-secret";
const ORIGIN = "http://127.0.0.1:5173";
const IN_APP = "Answer this in the app.";

const telegram = new TelegramBotApiFake();

/** The API with Telegram connected, talking to the fake Bot API; everything else is the product's. */
async function startApp(messagingEnv: MessagingEnvironmentValues = {}) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-chat-approvals-"));
  const destination = new DestinationEmulator();
  const { createApp } = await import("@rakazo/api/app");
  const handles = await createApp({
    databaseUrl: process.env.DATABASE_URL!,
    dataDir,
    sandboxProvider: "fake",
    agentRuntime: "scripted",
    wakeupDriver: "memory",
    defaultProvider: "scripted",
    defaultModel: "scripted",
    webOrigin: ORIGIN,
    connectors: [destination],
    // The test runner never mounts chat apps from the environment, so the same call does it here.
    messaging: new ChatSdkMessagingSurface(
      messagingPlatformsFromEnv({
        telegramBotToken: "test-token",
        telegramWebhookSecret: SECRET,
        ...messagingEnv,
      }),
    ),
  });
  const stop = async () => {
    await handles.stop();
    rmSync(dataDir, { recursive: true, force: true });
  };
  return { handles, destination, stop };
}

/** What a person and their bot do with one running API. */
function journeys({ handles, destination }: { handles: App; destination: DestinationEmulator }) {
  const db = asSystem(handles.prisma);
  const runScript = handles.runtime.run.bind(handles.runtime);

  async function rpc<T>(cookie: string, procedure: string, body: unknown = {}): Promise<T> {
    const response = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie },
      body: JSON.stringify({ json: body }),
    });
    const payload = (await response.json()) as { json?: T & { message?: string } };
    if (!response.ok) throw new Error(payload.json?.message ?? `${procedure} ${response.status}`);
    return discardBotIntroFromCreate(handles, cookie, procedure, payload.json as T);
  }

  const webhook = (update: Record<string, unknown>, secret = SECRET) =>
    handles.app.request("/api/v1/messaging/webhook/telegram", {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
      body: JSON.stringify({ update_id: randomInt(1, 2 ** 31), ...update }),
    });

  /** A message the person types in their private chat with the bot. */
  const say = async (chatId: number, text: string) => {
    const response = await webhook({ message: telegram.privateMessage(chatId, text) });
    expect(response.status).toBe(200);
  };

  /** Signs up, makes a bot, links a Telegram account with a code, and turns approvals on there. */
  async function person({ approvals = true } = {}): Promise<Person> {
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({
        email: `chat-approvals-${randomUUID()}@rakazo.test`,
        password: "password12",
        name: "Ada",
      }),
    });
    const cookie = sessionCookieHeader(signup);
    const { userId, spaceId } = await rpc<{ userId: string; spaceId: string }>(cookie, "me");
    const bot = await rpc<{ id: string }>(cookie, "bots/create", {
      name: "Scout",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: false,
    });
    await rpc(cookie, "autoReview/set", { mode: "ask" });
    const chatId = randomInt(1_000_000, 2 ** 31);
    const { code } = await rpc<{ code: string }>(cookie, "messaging/link/start", { botId: bot.id });
    await say(chatId, code);
    const identity = await vi.waitFor(() =>
      db.messagingIdentity.findUniqueOrThrow({
        where: { provider_address: { provider: "telegram", address: String(chatId) } },
      }),
    );
    if (approvals)
      await rpc(cookie, "messaging/identities/setApprovals", {
        identityId: identity.id,
        enabled: true,
      });
    return { cookie, userId, spaceId, botId: bot.id, chatId, identityId: identity.id };
  }

  /** Has the bot make these calls, one after the other, in the runs that follow. */
  const script = (...calls: Call[]) =>
    vi.spyOn(handles.runtime, "run").mockImplementation(async function* (request, context) {
      const turns = [
        ...calls.map((call) => ({ toolCalls: [call] })),
        { assistant: "Done.", complete: true },
      ];
      yield* runScript({ ...request, script: turns }, context);
    });

  /** Asks for these calls in the linked chat; the run that answers it, once it waits. */
  async function ask(owner: Person, ...calls: Call[]) {
    script(...calls);
    const words = `Please do this ${randomUUID()}`;
    await say(owner.chatId, words);
    return vi.waitFor(
      () =>
        db.run.findFirstOrThrow({
          where: { botId: owner.botId, status: "waiting_input" },
          orderBy: { createdAt: "desc" },
        }),
      { timeout: 20_000, interval: 50 },
    );
  }

  /** The last approval this chat shows with buttons, as Telegram got it. */
  const shownApproval = async (chatId: number, title: string): Promise<Shown> => {
    const message = await vi.waitFor(
      () => {
        const found = telegram.messages.find(
          (sent) => sent.chatId === chatId && sent.text.includes(title) && sent.buttons.length > 0,
        );
        if (!found) throw new Error(`No buttons for ${title}: ${telegram.textsTo(chatId)}`);
        return found;
      },
      { timeout: 20_000, interval: 50 },
    );
    const [allow, deny] = message.buttons;
    // The press only counts once the send is recorded.
    await vi.waitFor(
      () =>
        db.messagingOutbound.findFirstOrThrow({
          where: { providerHandle: `${chatId}:${message.messageId}`, status: "sent" },
        }),
      { timeout: 10_000, interval: 20 },
    );
    return { message, allow: allow!.callback_data, deny: deny!.callback_data };
  };

  /** Presses a button; what Telegram is told to show the presser. */
  async function press(
    shown: Shown,
    data: string,
    change: { from?: number; chat?: Record<string, unknown>; messageId?: number } = {},
  ): Promise<string | undefined> {
    const id = randomUUID();
    const response = await webhook({
      callback_query: {
        id,
        from: { id: change.from ?? shown.message.chatId, is_bot: false, first_name: "Ada" },
        chat_instance: "1",
        data,
        message: {
          message_id: change.messageId ?? shown.message.messageId,
          date: 1_700_000_000,
          chat: change.chat ?? { id: shown.message.chatId, type: "private", first_name: "Ada" },
          from: { id: 999, is_bot: true, first_name: "Test Bot" },
          text: shown.message.text,
        },
      },
    });
    expect(response.status).toBe(200);
    return telegram.pressAnswers.get(id);
  }

  const waitFor = (runId: string, status: string) =>
    vi.waitFor(
      async () => {
        const run = await db.run.findUniqueOrThrow({ where: { id: runId } });
        expect(run.status, run.error ?? undefined).toBe(status);
      },
      { timeout: 20_000, interval: 50 },
    );

  async function cardsOf(runId: string) {
    const messages = await db.message.findMany({
      where: { runId, role: "bot" },
      orderBy: { createdAt: "asc" },
    });
    return messages.flatMap((message) =>
      storedMessageBlocks(message)
        .filter((block): block is Ask => block.kind === "ask")
        .map((card) => ({ ...card, messageId: message.id })),
    );
  }

  const answerInApp = async (owner: Person, runId: string, answer: string) => {
    const card = (await cardsOf(runId)).find(({ status }) => status === "pending");
    if (!card) throw new Error("No pending card");
    const { messageId } = card;
    return rpc(owner.cookie, "threads/answer", { botId: owner.botId, runId, messageId, answer });
  };

  /** Runs the job the database queued when the run stopped waiting, as a worker would. */
  async function runSettleJob(runId: string) {
    const key = `messaging.approval_settle:${runId}`;
    const jobs = await db.$queryRaw<{ key: string }[]>`
      SELECT key FROM graphile_worker.jobs WHERE key = ${key}`;
    expect(jobs).toHaveLength(1);
    await handles.jobs.enqueue({
      name: "messaging.approval_settle",
      payload: { runId },
      idempotencyKey: key,
    } as BackgroundJob);
  }

  const written = () => destination.records.map(({ title }) => title);

  return {
    db,
    rpc,
    webhook,
    say,
    person,
    script,
    ask,
    shownApproval,
    press,
    waitFor,
    cardsOf,
    answerInApp,
    runSettleJob,
    written,
  };
}

/** What a chat with no buttons gets, in the Markdown Telegram is sent: a title and a link. */
const plainAsk = (title: string, botId: string) => {
  const path = `:5173/app/${botId}`;
  const link = `[http://127\\.0\\.0\\.1${path}](http://127.0.0.1${path})`;
  return `Allow Destination write → ${title}?\nAnswer in the app: ${link}`;
};

describeIntegration("approvals answered from a linked chat app (PostgreSQL)", () => {
  let running: Awaited<ReturnType<typeof startApp>>;
  let j: ReturnType<typeof journeys>;
  let uninstall: () => void;

  beforeAll(async () => {
    uninstall = telegram.install();
    running = await startApp();
    j = journeys(running);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    telegram.reset();
    running.destination.records.length = 0;
  });
  afterAll(async () => {
    await running?.stop();
    uninstall();
  });

  /** A person whose bot waits on this write, shown in their chat with buttons. */
  async function waiting(title: string) {
    const owner = await j.person();
    const run = await j.ask(owner, write(title));
    return { owner, run, shown: await j.shownApproval(owner.chatId, title) };
  }

  /** Nothing happened to the request: it still waits, and the write was not made. */
  async function stillWaits(runId: string, written: string[] = []) {
    const run = await j.db.run.findUniqueOrThrow({ where: { id: runId } });
    expect(run.status).toBe("waiting_input");
    expect((await j.cardsOf(runId)).at(-1)).toMatchObject({ status: "pending" });
    expect(j.written()).toEqual(written);
  }

  it("shows the whole request, and one press allows it once", async () => {
    const { owner, run, shown } = await waiting("Monday lead");
    const [card] = await j.cardsOf(run.id);
    const request = `${card!.text}\n${card!.detail}`;
    const body = `Approval needed\n\n${request}\n\nOr answer in the app: ${ORIGIN}/app/${owner.botId}`;
    expect(shown.message.text).toBe(body);
    expect(request).toContain("Monday lead");
    expect(shown.message.buttons.map(({ text }) => text)).toEqual(["Allow once", "Deny"]);

    await expect(j.press(shown, shown.allow)).resolves.toBe("Allowed once");
    await j.waitFor(run.id, "completed");
    expect(j.written()).toEqual(["Monday lead"]);
    expect(shown.message).toMatchObject({ buttons: [], text: `Allowed once\n\n${request}` });

    // The card and the audit log say where the answer came from; nothing was allowed for later.
    expect(await j.cardsOf(run.id)).toMatchObject([
      { status: "answered", answer: "allow", answeredIn: "telegram" },
    ]);
    const audited = await j.db.securityEvent.findMany({
      where: { spaceId: owner.spaceId, type: { startsWith: "approval." } },
    });
    expect(audited).toContainEqual(
      expect.objectContaining({
        userId: owner.userId,
        metadata: expect.objectContaining({ runId: run.id, via: "telegram" }),
      }),
    );
    expect(await j.db.userActionApprovalRule.count({ where: { userId: owner.userId } })).toBe(0);
  });

  it("denies with the other button", async () => {
    const { run, shown } = await waiting("Tuesday lead");
    await expect(j.press(shown, shown.deny)).resolves.toBe("Denied");
    await j.waitFor(run.id, "completed");
    expect(j.written()).toEqual([]);
    expect(shown.message.buttons).toEqual([]);
    expect(shown.message.text.startsWith("Denied\n\n")).toBe(true);
  });

  it("stores no reference a button could be rebuilt from", async () => {
    const { shown, run } = await waiting("Hashed lead");
    for (const data of [shown.allow, shown.deny]) {
      expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
      expect(data).not.toContain(run.id);
    }
    const offers = JSON.stringify(
      await j.db.chatApprovalOffer.findMany({ where: { runId: run.id } }),
    );
    expect(offers).not.toContain(shown.allow);
    expect(offers).not.toContain(shown.deny);
  });

  it("refuses a webhook without the secret", async () => {
    const { run, shown } = await waiting("Forged lead");
    const forged = await j.webhook(
      {
        callback_query: {
          id: "forged",
          from: { id: shown.message.chatId, is_bot: false, first_name: "Ada" },
          chat_instance: "1",
          data: shown.allow,
          message: {
            message_id: shown.message.messageId,
            date: 1_700_000_000,
            chat: { id: shown.message.chatId, type: "private", first_name: "Ada" },
          },
        },
      },
      "another-secret",
    );
    expect(forged.status).toBe(401);
    await stillWaits(run.id);
    await expect(j.press(shown, shown.allow)).resolves.toBe("Allowed once");
  });

  /** Each press differs from the person's own in one thing: who pressed, or where. */
  const elsewhere: [string, (shown: Shown, stranger: Person) => Parameters<typeof j.press>[2]][] = [
    ["from another linked account", (_shown, { chatId }) => ({ from: chatId })],
    ["from an unknown account", ({ message }) => ({ from: message.chatId + 1 })],
    ["in a group", () => ({ chat: { id: -1_001_234_567, type: "supergroup", title: "Sales" } })],
    ["on another message", ({ message }) => ({ messageId: message.messageId + 1_000 })],
    [
      "on a copy forwarded to someone else",
      ({ message }, { chatId }) => ({
        from: chatId,
        chat: { id: chatId, type: "private", first_name: "Bob" },
        messageId: message.messageId + 1_000,
      }),
    ],
  ];
  it.each(elsewhere)("refuses a press %s", async (_where, change) => {
    const { run, shown } = await waiting("Forwarded lead");
    const stranger = await j.person();
    await expect(j.press(shown, shown.allow, change(shown, stranger))).resolves.toBe(IN_APP);
    await stillWaits(run.id);
    await expect(j.press(shown, shown.allow)).resolves.toBe("Allowed once");
  });

  it("refuses a reference it never gave out", async () => {
    const { run, shown } = await waiting("Guessed lead");
    await expect(j.press(shown, "made-up-reference")).resolves.toBe(IN_APP);
    await stillWaits(run.id);
  });

  it("never lets an old button answer the run's next request", async () => {
    const owner = await j.person();
    const run = await j.ask(owner, write("First lead"), write("Second lead"));
    const first = await j.shownApproval(owner.chatId, "First lead");
    await j.answerInApp(owner, run.id, "allow");
    const second = await j.shownApproval(owner.chatId, "Second lead");
    await stillWaits(run.id, ["First lead"]);

    for (const old of [first.allow, first.deny]) {
      await expect(j.press(first, old)).resolves.toBe("Already answered: Allowed once");
      await stillWaits(run.id, ["First lead"]);
    }
    // Nor under the newer message, where only its own buttons belong.
    await expect(j.press(second, first.allow)).resolves.toBe(IN_APP);
    await stillWaits(run.id, ["First lead"]);
    expect(second.message.buttons).toHaveLength(2);
    await expect(j.press(second, second.allow)).resolves.toBe("Allowed once");
    await vi.waitFor(() => expect(j.written()).toEqual(["First lead", "Second lead"]), 10_000);
  });

  it("counts one press, however often it arrives", async () => {
    const { run, shown } = await waiting("Repeated lead");
    const answers = await Promise.all([
      j.press(shown, shown.allow),
      j.press(shown, shown.deny),
      j.press(shown, shown.allow),
    ]);
    const [won] = answers.filter((answer) => answer === "Allowed once" || answer === "Denied");
    const lost = answers.filter((answer) => answer === `Already answered: ${won}`);
    expect([won, lost.length]).toEqual([won, 2]);
    await j.waitFor(run.id, "completed");
    expect(j.written()).toEqual(won === "Denied" ? [] : ["Repeated lead"]);
    await expect(j.press(shown, shown.allow)).resolves.toBe(`Already answered: ${won}`);
  });

  it("spends the reference, whatever becomes of the run", async () => {
    const { run, shown } = await waiting("Spent lead");
    await j.db.chatApprovalOffer.updateMany({
      where: { runId: run.id },
      data: { usedAt: new Date() },
    });
    await expect(j.press(shown, shown.allow)).resolves.toBe(IN_APP);
    await stillWaits(run.id);
  });

  it("gives a press and a tap in the app one answer between them", async () => {
    const { owner, run, shown } = await waiting("Raced lead");
    const [pressed, tapped] = await Promise.allSettled([
      j.press(shown, shown.allow),
      j.answerInApp(owner, run.id, "deny"),
    ]);
    await j.waitFor(run.id, "completed");
    const [card] = await j.cardsOf(run.id);
    const text = pressed.status === "fulfilled" ? pressed.value : undefined;
    if (tapped.status === "fulfilled") {
      expect([text, card!.answer, j.written()]).toEqual(["Already answered: Denied", "deny", []]);
      expect(card).not.toHaveProperty("answeredIn");
    } else {
      expect([text, card!.answer, j.written()]).toEqual(["Allowed once", "allow", ["Raced lead"]]);
    }
  });

  it("takes the buttons off after an answer in the app, and refuses a press if it cannot", async () => {
    const { owner, run, shown } = await waiting("Tapped lead");
    telegram.failEdits = true;
    await j.answerInApp(owner, run.id, "deny");
    await j.waitFor(run.id, "completed");
    await j.runSettleJob(run.id);
    await vi.waitFor(() => expect(telegram.calls("editMessageText").length).toBeGreaterThan(0));
    expect(shown.message.buttons).toHaveLength(2);
    await expect(j.press(shown, shown.allow)).resolves.toBe("Already answered: Denied");
    expect(j.written()).toEqual([]);

    telegram.failEdits = false;
    await j.runSettleJob(run.id);
    await vi.waitFor(() => expect(shown.message.buttons).toEqual([]));
    expect(shown.message.text.startsWith("Denied\n\n")).toBe(true);
  });

  it("sends an unattended run's approval, and refuses it once it expired", async () => {
    const owner = await j.person();
    const scheduled: BackgroundJob[] = [];
    const enqueueIn = running.handles.jobs.enqueueIn.bind(running.handles.jobs);
    vi.spyOn(running.handles.jobs, "enqueueIn").mockImplementation((tx, job) => {
      if (job.name === "approval.expire") scheduled.push(job);
      return enqueueIn(tx, job);
    });
    j.script(write("Night lead"));
    const { id: threadId } = await j.db.thread.findUniqueOrThrow({ where: { botId: owner.botId } });
    const { spaceId, botId, userId } = owner;
    const work = { spaceId, botId, threadId, userId };
    const task = await j.db.task.create({ data: { ...work, prompt: "go", status: "queued" } });
    const run = await j.db.run.create({
      data: { ...work, taskId: task.id, status: "queued", trigger: "routine" },
    });
    await running.handles.jobs.enqueue({ name: "run.continue", payload: { runId: run.id } });
    await j.waitFor(run.id, "waiting_input");
    const shown = await j.shownApproval(owner.chatId, "Night lead");

    await running.handles.jobs.enqueue({ ...scheduled.at(-1)!, availableAt: undefined });
    await j.waitFor(run.id, "completed");
    await expect(j.press(shown, shown.allow)).resolves.toBe("Expired");
    expect(j.written()).toEqual([]);
    expect(shown.message.buttons).toEqual([]);
    expect(shown.message.text.startsWith("Expired\n\n")).toBe(true);
  });

  /** Each takes one thing away from the person, and gives it back. */
  const lost: [string, (owner: Person) => Promise<() => Promise<unknown>>][] = [
    [
      "turned it off",
      async ({ cookie, identityId }) => {
        const set = (enabled: boolean) =>
          j.rpc(cookie, "messaging/identities/setApprovals", { identityId, enabled });
        await set(false);
        return () => set(true);
      },
    ],
    [
      "is signed out everywhere",
      async ({ userId }) => {
        const sessions = await j.db.session.findMany({ where: { userId } });
        await j.db.session.deleteMany({ where: { userId } });
        return () => j.db.session.createMany({ data: sessions });
      },
    ],
    [
      "only has sessions that ended",
      async ({ userId }) => {
        const until = (expiresAt: Date) =>
          j.db.session.updateMany({ where: { userId }, data: { expiresAt } });
        await until(new Date(Date.now() - 1_000));
        return () => until(new Date(Date.now() + 3_600_000));
      },
    ],
    [
      "was removed from the Space",
      async ({ userId, spaceId }) => {
        const where = { spaceId_userId: { spaceId, userId } };
        const data = await j.db.spaceMember.delete({ where });
        return () => j.db.spaceMember.create({ data });
      },
    ],
    [
      "was deactivated",
      async ({ userId: id }) => {
        const set = (deactivatedAt: Date | null) =>
          j.db.user.update({ where: { id }, data: { deactivatedAt } });
        await set(new Date());
        return () => set(null);
      },
    ],
    [
      "has their Space paused",
      async ({ spaceId: id }) => {
        const set = (pausedAt: Date | null) =>
          j.db.space.update({ where: { id }, data: { pausedAt } });
        await set(new Date());
        return () => set(null);
      },
    ],
    ...(["allowNeverAsk", "allowPermanentApprovals"] as const).map((key): (typeof lost)[number] => [
      `is in an organization with ${key} off`,
      async ({ spaceId }) => {
        const set = (allowed: boolean) =>
          j.db.organization.updateMany({
            where: { spaces: { some: { id: spaceId } } },
            data: { [key]: allowed },
          });
        await set(false);
        return () => set(true);
      },
    ]),
    [
      "linked another bot",
      async ({ identityId: id, botId, cookie }) => {
        const other = await j.rpc<{ id: string }>(cookie, "bots/create", {
          name: "Other",
          title: "",
          description: "",
          instructions: "",
          notifyOnFinish: false,
        });
        const set = (to: string) =>
          j.db.messagingIdentity.update({ where: { id }, data: { botId: to } });
        await set(other.id);
        return () => set(botId);
      },
    ],
  ];
  it.each(lost)("refuses a person who %s", async (_who, take) => {
    const { owner, run, shown } = await waiting("Lost lead");
    const giveBack = await take(owner);
    await expect(j.press(shown, shown.allow)).resolves.toBe(IN_APP);
    await stillWaits(run.id);
    await giveBack();
    await expect(j.press(shown, shown.allow)).resolves.toBe("Allowed once");
  });

  it("refuses a person who unlinked the account, also after linking it again", async () => {
    const { owner, run, shown } = await waiting("Unlinked lead");
    const { cookie, identityId, chatId, botId } = owner;
    await j.rpc(cookie, "messaging/identities/unlink", { identityId });
    await expect(j.press(shown, shown.allow)).resolves.toBe(IN_APP);
    const { code } = await j.rpc<{ code: string }>(cookie, "messaging/link/start", { botId });
    await j.say(chatId, code);
    await expect(j.press(shown, shown.allow)).resolves.toBe(IN_APP);
    await stillWaits(run.id);
  });

  it("leaves a change to a bot's instructions in the app", async () => {
    const owner = await j.person();
    const args = { bot_id: owner.botId, instructions: "Always answer in French." };
    const run = await j.ask(owner, { name: "update_bot", args });
    const [card] = await j.cardsOf(run.id);
    expect(card).not.toHaveProperty("chatAppMayAnswer");
    await vi.waitFor(() =>
      expect(telegram.textsTo(owner.chatId)[1]).toContain("Answer in the app: "),
    );
    expect(telegram.messages.flatMap(({ buttons }) => buttons)).toEqual([]);
  });

  it("reads nothing into typed words", async () => {
    const { owner, run } = await waiting("Typed lead");
    for (const words of ["yes", "Allow once"]) await j.say(owner.chatId, words);
    await stillWaits(run.id);
  });

  it("sends a request too long to show as before, with no buttons", async () => {
    const owner = await j.person();
    const long = "x".repeat(5_000);
    const run = await j.ask(owner, {
      name: WRITE,
      args: { ...write("Long lead").args, body: long },
    });
    await vi.waitFor(() =>
      expect(telegram.textsTo(owner.chatId)[1]).toBe(plainAsk("Long lead", owner.botId)),
    );
    expect(telegram.messages.flatMap(({ buttons }) => buttons)).toEqual([]);
    expect(await j.db.chatApprovalOffer.count({ where: { runId: run.id } })).toBe(0);
  });

  it("changes nothing for a person who did not turn it on", async () => {
    const owner = await j.person({ approvals: false });
    const run = await j.ask(owner, write("Quiet lead"));
    await vi.waitFor(() =>
      expect(telegram.textsTo(owner.chatId)[1]).toBe(plainAsk("Quiet lead", owner.botId)),
    );
    expect(telegram.messages.flatMap(({ buttons }) => buttons)).toEqual([]);
    expect(await j.db.chatApprovalOffer.count({ where: { runId: run.id } })).toBe(0);
  });
});

describeIntegration("a deployment that keeps approvals in the app (PostgreSQL)", () => {
  it("sends no buttons, offers no switch, and refuses buttons sent before", async () => {
    const uninstall = telegram.install();
    const on = await startApp();
    const before = journeys(on);
    const [owner, willing] = [await before.person(), await before.person()];
    const run = await before.ask(owner, write("Kept lead"));
    const shown = await before.shownApproval(owner.chatId, "Kept lead");
    const off = await startApp({ approvalButtons: false });
    try {
      const after = journeys(off);
      await expect(after.press(shown, shown.allow)).resolves.toBe(IN_APP);
      await expect(
        after.db.run.findUniqueOrThrow({ where: { id: run.id } }),
      ).resolves.toMatchObject({ status: "waiting_input" });

      const { identityId } = owner;
      const status = await after.rpc<{ identities: object[] }>(owner.cookie, "messaging/status");
      expect(status.identities).toEqual([expect.not.objectContaining({ approvals: true })]);
      await expect(
        after.rpc(owner.cookie, "messaging/identities/setApprovals", { identityId, enabled: true }),
      ).rejects.toThrow("This chat app cannot answer approvals.");
      await expect(before.press(shown, shown.allow)).resolves.toBe("Allowed once");

      // Someone who turned it on while they could is asked as if they never had.
      await after.ask(willing, write("Off lead"));
      await vi.waitFor(() =>
        expect(telegram.textsTo(willing.chatId)[1]).toBe(plainAsk("Off lead", willing.botId)),
      );
      expect(telegram.calls("sendMessage").at(-1)!.payload).not.toHaveProperty("reply_markup");
    } finally {
      await off.stop();
      await on.stop();
      telegram.reset();
      uninstall();
    }
  });
});
