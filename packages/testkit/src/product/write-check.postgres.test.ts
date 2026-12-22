import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ComposioConnector, DestinationEmulator, FakeComposioClient } from "@rakazo/adapters";
import type { createApp } from "@rakazo/api/app";
import type { MessageBlock } from "@rakazo/contracts";
import { outgoingDraftAnswer } from "@rakazo/contracts";
import { runAsSystem, storedMessageBlocks } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppTool } from "../apps/app-emulator.js";
import { AppEmulator } from "../apps/app-emulator.js";
import type { HostedApp } from "../apps/mcp-host.js";
import { hostOverMcp } from "../apps/mcp-host.js";
import { discardBotIntroFromCreate } from "../discard-bot-intro.js";
import { sessionCookieHeader } from "../index.js";
import { asSystem } from "../system-db.js";

process.env.WAKEUP_DRIVER = "memory";
process.env.SANDBOX_PROVIDER = "fake";
process.env.AGENT_RUNTIME = "scripted";

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const describeIntegration = hasDb ? describe : describe.skip;

const SEND = "GMAIL_SEND_EMAIL";
const READ = "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID";
const SEARCH = "GMAIL_FETCH_EMAILS";
const LABELS = "GMAIL_LIST_LABELS";
const BATCH = "COMPOSIO_MULTI_EXECUTE_TOOL";
const PUBLIC_ADDRESS = [{ address: "93.184.216.34", family: 4 as const }];
const NOT_CHECKED = "Not checked at the destination.";
const THERE = expect.stringMatching(/^Checked at the destination: it is there/);
const NOT_THERE = expect.stringMatching(/^Checked at the destination: it is not there/);
const LOST_BUT_THERE = expect.stringMatching(/^The answer was lost, but .*it is there/);
const UNCERTAIN = { status: "uncertain", result: { uncertain: true } };

const EMAIL = { recipient_email: "ana@example.test", subject: "Friday", body: "Private words" };
const EVENT = {
  summary: "Design review",
  startTime: "2026-12-04T14:00:00",
  endTime: "2026-12-04T15:00:00",
  timeZone: "Asia/Bangkok",
};

/** The service's own error form, which the profile reads. */
const NO_SUCH_EVENT = { code: 404, status: "NOT_FOUND", message: "Not Found" };

type Ask = Extract<MessageBlock, { kind: "ask" }>;
type Call = { name: string; args: Record<string, unknown> };

const batch = (...actions: Array<[tool: string, args: Record<string, unknown>]>): Call => ({
  name: BATCH,
  args: { tools: actions.map(([tool_slug, args]) => ({ tool_slug, arguments: args })) },
});

type AppAnswer = ReturnType<AppEmulator["call"]>;

/** The calendar server's own tool list, over events kept here. */
class CalendarService extends AppEmulator {
  readonly kind = "team-calendar";
  readonly displayName = "Team calendar";
  readonly events: Array<Record<string, unknown>> = [];
  keepsNothing = false;

  tools(): AppTool[] {
    const list = JSON.parse(
      readFileSync(
        new URL(
          "../../../adapters/src/providers/calendar/google-calendar/fixtures/tools-list.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as AppTool[];
    return list.map((tool) => ({
      ...tool,
      description: tool.name,
      readOnly: /^(get|list)_/.test(tool.name),
    }));
  }

  override call(name: string, args: Record<string, unknown> = {}): AppAnswer {
    this.calls.push({ seq: this.calls.length + 1, tool: name, args, write: false, error: null });
    if (name === "list_events")
      return { ok: true, data: { timeZone: "Asia/Bangkok", events: this.events } };
    if (name === "get_event") {
      const event = this.events.find(({ id }) => id === args.eventId);
      return event
        ? { ok: true, data: event }
        : ({ ok: false, error: NO_SUCH_EVENT } as unknown as AppAnswer);
    }
    const event = calendarEvent(args, `evt-${this.calls.length}`);
    if (!this.keepsNothing) this.events.push(event);
    return { ok: true, data: event };
  }
}

const calendarEvent = (args: Record<string, unknown>, id: string) => ({
  id,
  summary: args.summary,
  status: "confirmed",
  start: { dateTime: `${args.startTime}+07:00`, timeZone: args.timeZone },
  end: { dateTime: `${args.endTime}+07:00`, timeZone: args.timeZone },
});

describeIntegration("checking an app write at its destination (PostgreSQL)", () => {
  let handles: Awaited<ReturnType<typeof createApp>>;
  let db: Awaited<ReturnType<typeof createApp>>["prisma"];
  let runScript: Awaited<ReturnType<typeof createApp>>["runtime"]["run"];
  const mail = new FakeComposioClient();
  /** What each bot's model calls. */
  const calls = new Map<string, Call>();
  const destination = new DestinationEmulator();
  const hosts = new Map<string, HostedApp>();
  /** The calendar server does what this tool asks, then the connection drops before it answers. */
  let losesAnswerTo: string | undefined;
  let dataDir = "";

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-write-check-"));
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
      remoteConnectors: { fetch: reachCalendar, resolveHostname: async () => PUBLIC_ADDRESS },
      encryptionKey: "offline-write-check-encryption-key",
    });
    db = asSystem(handles.prisma);
    runScript = handles.runtime.run.bind(handles.runtime);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    losesAnswerTo = undefined;
    mail.faults.clear();
    mail.listsBatchTool = false;
    mail.executions.length = 0;
  });
  afterAll(async () => {
    try {
      await handles?.stop();
    } finally {
      await Promise.all([...hosts.values()].map((host) => host.close()));
      if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    }
  });

  const reachCalendar: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = init?.body ? await new Response(init.body).text() : undefined;
    const response = await fetch(hosts.get(url.hostname)!.endpoint, { ...init, body });
    if (losesAnswerTo && body?.includes(`"name":"${losesAnswerTo}"`))
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    return response;
  };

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

  async function member() {
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
      body: JSON.stringify({
        email: `write-check-${randomUUID()}@rakazo.test`,
        password: "password12",
        name: "Checker",
      }),
    });
    const cookie = sessionCookieHeader(signup);
    const { userId, spaceId } = await rpc<{ userId: string; spaceId: string }>(cookie, "me");
    return { cookie, me: { userId, spaceId } };
  }
  type Member = Awaited<ReturnType<typeof member>>;

  /** Someone with two mailboxes, so each account's tools are the bot's own to call. */
  async function mailMember(accounts = ["Work", "Personal"]) {
    const owner = await member();
    for (const name of accounts) {
      await db.connection.create({
        data: {
          ...owner.me,
          connectorId: "composio",
          provider: "GMAIL",
          displayName: name,
          status: "connected",
          providerRef: mail.connect(owner.me.userId, "GMAIL"),
        },
      });
    }
    return owner;
  }

  async function calendarMember(calendar: CalendarService) {
    const owner = await member();
    const host = await hostOverMcp(calendar, "calendar-token");
    const hostname = `${randomUUID()}.calendar.example.com`;
    hosts.set(hostname, host);
    await rpc(owner.cookie, "mcp/servers/create", {
      transport: "streamable_http",
      slug: calendar.kind,
      name: calendar.displayName,
      endpoint: `https://${hostname}/mcp`,
      secret: host.token,
    });
    return owner;
  }

  /** A run whose bot makes one call, named by the start of the tool's name. */
  async function start({ cookie, me }: Member, planned: Call) {
    const bot = await rpc<{ id: string }>(cookie, "bots/create", {
      name: "Checker",
      title: "",
      description: "",
      instructions: "",
      notifyOnFinish: false,
    });
    calls.set(bot.id, planned);
    vi.spyOn(handles.runtime, "run").mockImplementation((request, context) => {
      const call = calls.get(request.botId)!;
      const tool = request.tools.find(({ name }) => name.startsWith(call.name));
      if (!tool) throw new Error(`No ${call.name} in ${request.tools.map(({ name }) => name)}`);
      return runScript(
        {
          ...request,
          script: [{ toolCalls: [{ name: tool.name, args: call.args }] }, { assistant: "Done." }],
        },
        context,
      );
    });
    const { runId } = await rpc<{ runId: string }>(cookie, "threads/send", {
      botId: bot.id,
      text: "Please do it.",
    });
    return { cookie, me, bot, runId };
  }
  type Started = Awaited<ReturnType<typeof start>>;

  const waitFor = (runId: string, status: string) =>
    vi.waitFor(
      async () => {
        const run = await db.run.findUniqueOrThrow({ where: { id: runId } });
        expect(run.status, run.error ?? undefined).toBe(status);
      },
      { timeout: 20_000, interval: 50 },
    );

  async function cardOf(runId: string) {
    const messages = await db.message.findMany({ where: { runId, role: "bot" } });
    for (const message of messages) {
      const ask = storedMessageBlocks(message).find((block): block is Ask => block.kind === "ask");
      if (ask) return { id: message.id, ask };
    }
    throw new Error("No card");
  }

  async function approve({ cookie, bot, runId }: Started) {
    await waitFor(runId, "waiting_input");
    const { id, ask } = await cardOf(runId);
    await rpc(cookie, "threads/answer", {
      botId: bot.id,
      runId,
      messageId: id,
      answer: ask.outgoingDraft ? outgoingDraftAnswer(ask.outgoingDraft.values) : "allow",
    });
  }

  async function outcome({ runId }: Started) {
    await waitFor(runId, "completed");
    const effect = await db.externalEffect.findFirstOrThrow({ where: { runId } });
    return { effect, card: (await cardOf(runId)).ask };
  }

  /** The worker running this run is gone, and another takes the run over. */
  async function restart(runId: string) {
    await db.run.update({
      where: { id: runId },
      data: { leaseOwner: "dead-worker", leaseExpiresAt: new Date(Date.now() - 60_000) },
    });
    await runAsSystem("background job run.continue", () =>
      handles.executor.continueRun(runId, "next-worker"),
    );
  }

  /** The email as the mailbox holds it when the app answered nothing about it. */
  function keepEmail(userId: string, messageId: string) {
    const { messages } = mail.mailboxFor(userId)!;
    messages.push({
      ...messages[0]!,
      messageId,
      to: EMAIL.recipient_email,
      subject: EMAIL.subject,
      labelIds: ["SENT"],
      internalDate: String(Date.now()),
    });
  }

  async function write(owner: Member, call: Call) {
    const started = await start(owner, call);
    await approve(started);
    return { ...started, ...(await outcome(started)) };
  }

  const send = async () => write(await mailMember(), { name: SEND, args: EMAIL });
  const ran = (tool: string) => mail.executions.filter((entry) => entry.tool === tool);
  const sentTo = (userId: string) =>
    mail.mailboxFor(userId)!.messages.filter(({ subject }) => subject === EMAIL.subject);

  it("says an email that is there was checked, and keeps none of its content", async () => {
    const { effect, card, me, runId } = await send();

    expect(effect).toMatchObject({ status: "completed", result: { check: THERE } });
    expect(card).toMatchObject({ status: "answered", check: "found" });
    expect(ran(READ).map(({ args }) => args.message_id)).toEqual([sentTo(me.userId)[0]!.messageId]);
    expect(JSON.stringify(effect.result)).not.toContain(EMAIL.body);
    const audited = await db.auditEvent.findMany({ where: { runId } });
    expect(audited.map(({ targetId }) => targetId).join()).toContain(READ);
    expect(JSON.stringify(audited)).not.toContain(EMAIL.body);
  });

  it("says an email the app answered as sent is not there", async () => {
    mail.faults.set(SEND, "keep_nothing");
    const { effect, card } = await send();

    expect(effect).toMatchObject({ status: "completed", result: { check: NOT_THERE } });
    expect(card.check).toBe("not_found");
    expect(ran(SEND)).toHaveLength(1);
  });

  it("finds an email whose answer was lost and does not send it again", async () => {
    mail.faults.set(SEND, "lose_answer");
    const { effect, card, me } = await send();

    expect(effect).toMatchObject({ status: "completed", result: { check: LOST_BUT_THERE } });
    expect(card.check).toBe("found");
    expect(ran(SEND)).toHaveLength(1);
    expect(sentTo(me.userId)).toHaveLength(1);
  });

  it("leaves a lost answer uncertain when two emails match", async () => {
    mail.faults.set(SEND, "lose_answer");
    const owner = await mailMember();
    const started = await start(owner, { name: SEND, args: EMAIL });
    await waitFor(started.runId, "waiting_input");
    const [seeded] = mail.mailboxFor(owner.me.userId)!.messages;
    mail.mailboxFor(owner.me.userId)!.messages.push({
      ...seeded!,
      messageId: "sent-by-hand",
      to: EMAIL.recipient_email,
      subject: EMAIL.subject,
      labelIds: ["SENT"],
      internalDate: String(Date.now() + 60_000),
    });
    await approve(started);
    const { effect, card } = await outcome(started);

    expect(effect).toMatchObject(UNCERTAIN);
    expect(card.check).toBeUndefined();
    expect(ran(SEND)).toHaveLength(1);
  });

  it("leaves a lost answer uncertain when another call may have sent the match", async () => {
    mail.faults.set(SEND, "lose_answer");
    const owner = await mailMember();
    const started = await start(owner, { name: SEND, args: EMAIL });
    await waitFor(started.runId, "waiting_input");
    const waiting = await db.externalEffect.findFirstOrThrow({ where: { runId: started.runId } });
    await db.externalEffect.create({
      data: {
        spaceId: waiting.spaceId,
        runId: started.runId,
        kind: waiting.kind,
        idempotencyKey: randomUUID(),
        status: "completed",
        request: EMAIL,
        updatedAt: new Date(Date.now() + 60_000),
      },
    });
    await approve(started);
    await waitFor(started.runId, "completed");

    expect(await db.externalEffect.findUniqueOrThrow({ where: { id: waiting.id } })).toMatchObject(
      UNCERTAIN,
    );
    expect(ran(SEND)).toHaveLength(1);
  });

  it("does not check with a read that never answers", async () => {
    mail.faults.set(READ, "hang");
    const { effect, card } = await send();

    expect(effect).toMatchObject({ status: "completed", result: { check: NOT_CHECKED } });
    expect(card.check).toBeUndefined();
  });

  it.each(["deny", "require_approval"])(
    "does not check with a read under a %s rule, and does not ask",
    async (rule) => {
      const owner = await mailMember();
      await db.userActionApprovalRule.create({
        data: { userId: owner.me.userId, effect: rule, matchKind: "tool", matchValue: READ },
      });
      const { effect, card, runId } = await write(owner, { name: SEND, args: EMAIL });

      expect(effect).toMatchObject({ status: "completed", result: { check: NOT_CHECKED } });
      expect(card.check).toBeUndefined();
      expect(ran(READ)).toHaveLength(0);
      expect(await db.externalEffect.count({ where: { runId } })).toBe(1);
    },
  );

  it("keeps the answer and sends nothing again when the worker restarts before the check", async () => {
    mail.faults.set(READ, "hang");
    const started = await start(await mailMember(), { name: SEND, args: EMAIL });
    await approve(started);
    await vi.waitFor(() => expect(ran(READ)).toHaveLength(1), { timeout: 20_000 });
    await restart(started.runId);
    const { effect } = await outcome(started);

    expect(effect).toMatchObject({ status: "completed", result: { check: NOT_CHECKED } });
    expect(ran(SEND)).toHaveLength(1);
  });

  it("finds an email sent just before the worker died", async () => {
    mail.faults.set(SEND, "hang");
    const started = await start(await mailMember(), { name: SEND, args: EMAIL });
    await approve(started);
    await vi.waitFor(() => expect(ran(SEND)).toHaveLength(1), { timeout: 20_000 });
    keepEmail(started.me.userId, "sent-before-the-restart");
    await restart(started.runId);
    const { effect, card } = await outcome(started);

    expect(effect).toMatchObject({ status: "completed", result: { check: LOST_BUT_THERE } });
    expect(card.check).toBe("found");
    expect(ran(SEND)).toHaveLength(1);
  });

  describe("with one Gmail account, whose email goes through the batch tool", () => {
    const soloMember = () => {
      mail.listsBatchTool = true;
      return mailMember(["Personal"]);
    };
    const sendOne = batch([SEND, EMAIL]);
    const ranBatch = (...tools: string[]) =>
      ran(BATCH).filter(({ args }) => {
        const items = args.tools as Array<{ tool_slug: string }>;
        return items.map(({ tool_slug }) => tool_slug).join() === tools.join();
      });

    it("says the email is there, and keeps none of its content", async () => {
      const { effect, card, me } = await write(await soloMember(), sendOne);

      expect(effect).toMatchObject({
        kind: BATCH,
        status: "completed",
        result: { check: THERE },
      });
      expect(card).toMatchObject({ status: "answered", check: "found" });
      expect(ranBatch(READ)).toHaveLength(1);
      expect(ran(READ)[0]!.args.message_id).toBe(sentTo(me.userId)[0]!.messageId);
      expect(JSON.stringify(effect.result)).not.toContain(EMAIL.body);
    });

    it("says an email the app answered as sent is not there", async () => {
      mail.faults.set(SEND, "keep_nothing");
      const { effect, card } = await write(await soloMember(), sendOne);

      expect(effect).toMatchObject({ status: "completed", result: { check: NOT_THERE } });
      expect(card.check).toBe("not_found");
      expect(ran(SEND)).toHaveLength(1);
    });

    it("finds an email whose answer was lost and does not send it again", async () => {
      mail.faults.set(SEND, "lose_answer");
      const { effect, card, me } = await write(await soloMember(), sendOne);

      expect(effect).toMatchObject({ status: "completed", result: { check: LOST_BUT_THERE } });
      expect(card.check).toBe("found");
      expect(ranBatch(SEARCH)).toHaveLength(1);
      expect(ran(SEND)).toHaveLength(1);
      expect(sentTo(me.userId)).toHaveLength(1);
    });

    /** One bot's send gets no answer, another bot makes its call, then the first run goes on. */
    async function sendAround(other: Call, listsBatchTool = true) {
      const owner = await soloMember();
      mail.faults.set(SEND, "hang");
      const started = await start(owner, sendOne);
      await approve(started);
      await vi.waitFor(() => expect(ran(SEND)).toHaveLength(1), { timeout: 20_000 });
      mail.faults.clear();
      mail.listsBatchTool = listsBatchTool;
      const between = await start(owner, other);
      return { started, between };
    }

    it.each([
      ["a direct call", { name: SEND, args: EMAIL }, false],
      ["a batch of its own", sendOne, true],
      ["a larger batch", batch([LABELS, {}], [SEND, EMAIL]), true],
    ])(
      "leaves a lost answer uncertain when %s sent the match",
      async (_case, other, listsBatchTool) => {
        const { started, between } = await sendAround(other, listsBatchTool);
        await approve(between);
        await outcome(between);
        mail.listsBatchTool = true;
        await restart(started.runId);
        const { effect, card, me } = { ...started, ...(await outcome(started)) };

        expect(sentTo(me.userId)).toHaveLength(1);
        expect(effect).toMatchObject(UNCERTAIN);
        expect(card.check).toBeUndefined();
      },
    );

    it("leaves a lost answer uncertain while an earlier send still runs", async () => {
      const owner = await soloMember();
      mail.faults.set(SEND, "hang");
      await approve(await start(owner, sendOne));
      await vi.waitFor(() => expect(ran(SEND)).toHaveLength(1), { timeout: 20_000 });
      mail.faults.set(SEND, "lose_answer");
      const { effect } = await write(owner, sendOne);

      expect(sentTo(owner.me.userId)).toHaveLength(1);
      expect(effect).toMatchObject(UNCERTAIN);
    });

    it("finds it when the call in between only read", async () => {
      const { started, between } = await sendAround(batch([LABELS, {}]));
      await waitFor(between.runId, "completed");
      keepEmail(started.me.userId, "sent-before-the-restart");
      await restart(started.runId);
      const { effect } = await outcome(started);

      expect(effect).toMatchObject({ status: "completed", result: { check: LOST_BUT_THERE } });
    });

    it("leaves it uncertain when the call in between named no action", async () => {
      const { started, between } = await sendAround(batch(["", {}]));
      await approve(between);
      await outcome(between);
      keepEmail(started.me.userId, "sent-before-the-restart");
      await restart(started.runId);

      expect((await outcome(started)).effect).toMatchObject(UNCERTAIN);
    });

    it.each([
      ["deny", READ],
      ["require_approval", READ],
      ["require_approval", BATCH],
    ])("does not check under a %s rule for %s, and does not ask", async (rule, matchValue) => {
      const owner = await soloMember();
      await db.userActionApprovalRule.create({
        data: { userId: owner.me.userId, effect: rule, matchKind: "tool", matchValue },
      });
      const { effect, card, runId } = await write(owner, sendOne);

      expect(effect).toMatchObject({ status: "completed", result: { check: NOT_CHECKED } });
      expect(card.check).toBeUndefined();
      expect(ran(READ)).toHaveLength(0);
      expect(await db.externalEffect.count({ where: { runId } })).toBe(1);
    });

    it.each(["deny", "require_approval"])(
      "leaves a lost answer uncertain under a %s rule for the search",
      async (rule) => {
        mail.faults.set(SEND, "lose_answer");
        const owner = await soloMember();
        await db.userActionApprovalRule.create({
          data: { userId: owner.me.userId, effect: rule, matchKind: "tool", matchValue: SEARCH },
        });
        const { effect } = await write(owner, sendOne);

        expect(effect).toMatchObject(UNCERTAIN);
        expect(ran(SEARCH)).toHaveLength(0);
        expect(ran(SEND)).toHaveLength(1);
      },
    );

    it("does not check a batch of two sends", async () => {
      const { effect, card } = await write(
        await soloMember(),
        batch([SEND, EMAIL], [SEND, { ...EMAIL, subject: "Saturday" }]),
      );

      expect(effect).toMatchObject({ status: "completed", result: { check: NOT_CHECKED } });
      expect(card.check).toBeUndefined();
      expect(ran(SEND)).toHaveLength(2);
      expect(ran(READ)).toHaveLength(0);
    });
  });

  it("says nothing on a read", async () => {
    const started = await start(await mailMember(), { name: SEARCH, args: { max_results: 1 } });
    await waitFor(started.runId, "completed");
    const effect = await db.externalEffect.findFirstOrThrow({ where: { runId: started.runId } });

    expect(effect.result).not.toHaveProperty("check");
  });

  it("only says so for an app that cannot be read back", async () => {
    const written = destination.records.length;
    const { effect, card } = await write(await member(), {
      name: "destination.write",
      args: { collection: "notes", title: "Note", body: "Kept" },
    });

    expect(destination.records).toHaveLength(written + 1);
    expect(effect).toMatchObject({ status: "completed", result: { check: NOT_CHECKED } });
    expect(card.check).toBeUndefined();
  });

  describe("a calendar event", () => {
    const CREATE = "mcp__team-calendar__create_event";
    const create = async (calendar: CalendarService) =>
      write(await calendarMember(calendar), { name: CREATE, args: EVENT });
    const made = (calendar: CalendarService) =>
      calendar.calls.filter(({ tool }) => tool === "create_event");

    it("is there, or is not", async () => {
      const calendar = new CalendarService({ now: new Date() });
      const kept = await create(calendar);
      expect(kept.effect).toMatchObject({ status: "completed", result: { check: THERE } });
      expect(kept.card.check).toBe("found");

      calendar.keepsNothing = true;
      const dropped = await create(calendar);
      expect(dropped.effect).toMatchObject({ status: "completed", result: { check: NOT_THERE } });
      expect(dropped.card.check).toBe("not_found");
      expect(made(calendar)).toHaveLength(2);
    });

    it("is found by title and start when the answer was lost, unless two match", async () => {
      const calendar = new CalendarService({ now: new Date() });
      losesAnswerTo = "create_event";
      const once = await create(calendar);
      expect(once.effect).toMatchObject({ status: "completed", result: { check: LOST_BUT_THERE } });

      // The same event again, so the calendar now holds two.
      const twice = await create(calendar);
      expect(twice.effect).toMatchObject(UNCERTAIN);
      expect(twice.card.check).toBeUndefined();
      expect(made(calendar)).toHaveLength(2);
    });
  });
});
