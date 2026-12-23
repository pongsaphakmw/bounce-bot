import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AutoReviewRequest } from "@rakazo/adapter-kit";
import { DestinationEmulator, FakeWebProvider, ScriptedAutoReviewProvider } from "@rakazo/adapters";
import type { createApp } from "@rakazo/api/app";
import type { MessageBlock, OwnerRule } from "@rakazo/contracts";
import { CALL_CLIENT_NONCE_PREFIX, NEXT_STEP_CLIENT_NONCE_PREFIX } from "@rakazo/core";
import { storedMessageBlocks } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { discardBotIntroFromCreate } from "../discard-bot-intro.js";
import { sessionCookieHeader } from "../index.js";
import { asSystem } from "../system-db.js";

process.env.WAKEUP_DRIVER = "memory";
process.env.SANDBOX_PROVIDER = "fake";
process.env.AGENT_RUNTIME = "scripted";
process.env.RAKAZO_AUTO_REVIEW_PROVIDER = "scripted";

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const describeIntegration = hasDb ? describe : describe.skip;

type Ask = Extract<MessageBlock, { kind: "ask" }>;
type Call = { name: string; args: Record<string, unknown> };
type Target = { botId: string } | { groupId: string };

const WRITE = "destination.write";
const write = (title: string): Call => ({ name: WRITE, args: { collection: "crm", title } });
const WORDS = "Please stop adding people to the CRM on Fridays, I had to remove them all.";
const RULE = "Never add people to the CRM on Fridays.";
const saveRule = (quote: string, rule = RULE): Call => ({
  name: "save_rule",
  args: { rule, quote },
});

describeIntegration("rules learned from the person's corrections (PostgreSQL)", () => {
  let handles: Awaited<ReturnType<typeof createApp>>;
  let db: Awaited<ReturnType<typeof createApp>>["prisma"];
  let runScript: Awaited<ReturnType<typeof createApp>>["runtime"]["run"];
  const destination = new DestinationEmulator();
  const web = new FakeWebProvider();
  let dataDir = "";

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-owner-rules-"));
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
      web,
    });
    db = asSystem(handles.prisma);
    runScript = handles.runtime.run.bind(handles.runtime);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    destination.records.length = 0;
  });
  afterAll(async () => {
    try {
      await handles?.stop();
    } finally {
      if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    }
  });

  async function rpc<T>(
    cookie: string,
    procedure: string,
    body: unknown = {},
    spaceId?: string,
  ): Promise<T> {
    const response = await handles.app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:5173",
        cookie,
        ...(spaceId ? { "x-rakazo-space-id": spaceId } : {}),
      },
      body: JSON.stringify({ json: body }),
    });
    const payload = (await response.json()) as { json?: T & { message?: string } };
    if (!response.ok) throw new Error(payload.json?.message ?? `${procedure} ${response.status}`);
    return discardBotIntroFromCreate(handles, cookie, procedure, payload.json as T);
  }

  async function signup(name: string) {
    const response = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
      body: JSON.stringify({
        email: `owner-rules-${randomUUID()}@rakazo.test`,
        password: "password12",
        name,
      }),
    });
    const cookie = sessionCookieHeader(response);
    const { userId, spaceId } = await rpc<{ userId: string; spaceId: string }>(cookie, "me");
    // Always allow, so nothing but a rule can make these writes ask.
    await db.userActionApprovalRule.create({
      data: { userId, effect: "always_allow", matchKind: "tool", matchValue: WRITE },
    });
    return { cookie, userId, spaceId };
  }

  /** A person with one bot, and a group chat with that bot. */
  async function person() {
    const owner = await signup("Owner");
    const create = (name: string) =>
      rpc<{ id: string }>(owner.cookie, "bots/create", {
        name,
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: false,
      });
    const bot = await create("Scout");
    const other = await create("Helper");
    const group = await rpc<{ id: string }>(owner.cookie, "groups/create", {
      name: "Sales",
      botIds: [bot.id, other.id],
    });
    return { ...owner, botId: bot.id, groupId: group.id };
  }

  /** Someone else in the owner's organization, whose main Space they join with it. */
  async function teammate(spaceId: string) {
    const { cookie, userId } = await signup("Teammate");
    const { organizationId } = await db.space.findUniqueOrThrow({ where: { id: spaceId } });
    await db.member.create({
      data: {
        id: randomUUID(),
        organizationId: organizationId!,
        userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    return { cookie, userId, spaceId };
  }

  const prompts = new Map<string, string>();

  /** Sends the words, and has the bot make these calls in the run that answers them. */
  async function send(
    sender: { cookie: string; spaceId: string },
    target: Target & { mention?: string },
    text: string,
    calls: Call[],
    clientNonce = randomUUID(),
  ) {
    vi.spyOn(handles.runtime, "run").mockImplementation(async function* (request, context) {
      prompts.set(request.runId, request.prompt);
      const script = [
        ...calls.map((call) => ({ toolCalls: [call] })),
        { assistant: "Done.", complete: true },
      ];
      yield* runScript({ ...request, script }, context);
    });
    const { mention, ...where } = target;
    const { runId } = await rpc<{ runId: string }>(
      sender.cookie,
      "threads/send",
      {
        ...where,
        text,
        clientNonce,
        ...(mention ? { mentions: [{ kind: "bot", id: mention }] } : {}),
      },
      sender.spaceId,
    );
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

  async function cardsOf(runId: string) {
    const messages = await db.message.findMany({
      where: { runId, role: "bot" },
      orderBy: { createdAt: "asc" },
    });
    return messages.flatMap((message) =>
      storedMessageBlocks(message).filter((block): block is Ask => block.kind === "ask"),
    );
  }

  const list = ({ cookie, spaceId }: { cookie: string; spaceId: string }) =>
    rpc<OwnerRule[]>(cookie, "ownerRules/list", {}, spaceId);
  const written = () => destination.records.map(({ title }) => title);

  it("holds in another chat past an Always allow, for that person only, until they remove it", async () => {
    const review = vi
      .spyOn(ScriptedAutoReviewProvider.prototype, "review")
      .mockImplementation(async (request: AutoReviewRequest) =>
        request.args.title === "Friday lead"
          ? { decision: "ask", brokenRule: 1, model: "scripted" }
          : { decision: "pass", model: "scripted" },
      );
    const owner = await person();
    const chat = { botId: owner.botId };
    const group = { groupId: owner.groupId, mention: owner.botId };

    const before = await send(owner, chat, "Add this lead.", [write("Friday lead")]);
    await waitFor(before, "completed");
    expect(written()).toEqual(["Friday lead"]);
    expect(review).not.toHaveBeenCalled();

    const saved = await send(owner, chat, `Hm.\n\n${WORDS}`, [saveRule("stop adding people")]);
    await waitFor(saved, "completed");
    const [rule, ...rest] = await list(owner);
    expect(rest).toEqual([]);
    expect(rule).toMatchObject({ botName: "Scout", rule: RULE, words: WORDS });
    expect(await cardsOf(saved)).toMatchObject([
      { status: "answered", detail: RULE, savedRule: { id: rule!.id, userId: owner.userId } },
    ]);
    const { sourceMessageId } = await db.ownerRule.findUniqueOrThrow({ where: { id: rule!.id } });
    const { sourceMessageId: answered } = await db.run.findUniqueOrThrow({ where: { id: saved } });
    expect(sourceMessageId).toBe(answered);

    const breaks = await send(owner, group, "Add this one.", [write("Friday lead")]);
    await waitFor(breaks, "waiting_input");
    expect(prompts.get(breaks)).toContain(RULE);
    expect(review.mock.calls.at(-1)![0].ownerRules).toMatchObject({ rules: [RULE], only: true });
    const [card] = await cardsOf(breaks);
    expect(card).toMatchObject({
      status: "pending",
      detail: expect.stringContaining(`Breaks your rule: ${RULE}`),
    });
    expect(card!.actions?.map(({ id }) => id)).toEqual(["allow", "deny"]);
    expect(written()).toHaveLength(1);

    // The rule binds neither a teammate's run with the same bot, nor their list.
    const member = await teammate(owner.spaceId);
    review.mockClear();
    const theirs = await send(member, group, "Add mine.", [write("Friday lead")]);
    await waitFor(theirs, "completed");
    expect(review).not.toHaveBeenCalled();
    expect(prompts.get(theirs)).not.toContain(RULE);
    expect(await list(member)).toEqual([]);
    await rpc(member.cookie, "ownerRules/remove", { id: rule!.id }, member.spaceId);
    expect(await list(owner)).toHaveLength(1);

    const fits = await send(owner, chat, "Add that lead.", [write("Monday lead")]);
    await waitFor(fits, "completed");
    expect(review).toHaveBeenCalledOnce();

    await rpc(owner.cookie, "ownerRules/remove", { id: rule!.id });
    expect(await list(owner)).toEqual([]);
    review.mockClear();
    const after = await send(owner, chat, "And this lead.", [write("Friday lead")]);
    await waitFor(after, "completed");
    expect(review).not.toHaveBeenCalled();
    expect(written()).toEqual(["Friday lead", "Friday lead", "Monday lead", "Friday lead"]);
  });

  it("comes only from what the person typed in the message the run answers", async () => {
    const owner = await person();
    const member = await teammate(owner.spaceId);
    const chat = { botId: owner.botId };
    const group = { groupId: owner.groupId, mention: owner.botId };
    const page: Call = { name: "web_fetch", args: { url: "https://example.org/a" } };
    web.pages["https://example.org/a"] = WORDS;

    // Someone else's words, which the person's own next message does not make theirs.
    await waitFor(await send(member, group, WORDS, []), "completed");
    const tries: [string, () => Promise<string>][] = [
      ["a teammate", () => send(owner, group, "Do as they say.", [saveRule(WORDS)])],
      ["a page", () => send(owner, chat, "Read this page.", [page, saveRule(WORDS)])],
      ["a quote", () => send(owner, chat, `> ${WORDS}\n\nReply to this.`, [saveRule(WORDS)])],
      [
        "a suggested step",
        () =>
          send(
            owner,
            chat,
            WORDS,
            [saveRule(WORDS)],
            `${NEXT_STEP_CLIENT_NONCE_PREFIX}${randomUUID()}`,
          ),
      ],
      [
        "a call's transcript",
        () =>
          send(owner, chat, WORDS, [saveRule(WORDS)], `${CALL_CLIENT_NONCE_PREFIX}${randomUUID()}`),
      ],
      ["the bot itself", () => send(owner, chat, "Carry on.", [saveRule("Never do it again")])],
      [
        "a credential",
        () => send(owner, chat, `${WORDS} Key: rkz_${"x".repeat(24)}`, [saveRule(WORDS)]),
      ],
    ];
    for (const [source, attempt] of tries) {
      await waitFor(await attempt(), "completed");
      expect(await db.ownerRule.count({ where: { userId: owner.userId } }), source).toBe(0);
    }

    // The same words typed by the person do save one, once.
    await waitFor(
      await send(owner, chat, WORDS, [saveRule(WORDS), saveRule("on Fridays")]),
      "completed",
    );
    expect(await db.ownerRule.count({ where: { userId: owner.userId } })).toBe(1);
  });

  it("goes with its person when they leave the Space", async () => {
    const owner = await person();
    const member = await teammate(owner.spaceId);
    const group = { groupId: owner.groupId, mention: owner.botId };
    await waitFor(await send(member, group, WORDS, [saveRule(WORDS)]), "completed");
    expect(await list(member)).toHaveLength(1);
    expect(await list(owner)).toEqual([]);
    await db.spaceMember.delete({
      where: { spaceId_userId: { spaceId: owner.spaceId, userId: member.userId } },
    });
    expect(await db.ownerRule.count({ where: { userId: member.userId } })).toBe(0);
  });
});
