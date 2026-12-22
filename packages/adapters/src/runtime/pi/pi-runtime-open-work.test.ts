import type { AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AgentRunRequest, AgentRuntimeEvent, RunSpendLimit } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOMATED_MESSAGE_LABEL } from "../../messaging/automated-messages.prompt.js";
import { saveWorkPlan, WORK_PLAN_TOOL } from "../../tasks/work-plan.js";
import { workTools } from "../../tools/builtin-work.tool-definition.js";

const providerState = vi.hoisted(() => ({
  models: new Map<string, Record<string, unknown>>(),
  stream: vi.fn(),
}));

vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  builtinModels: () => ({
    getModel: (provider: string, id: string) => providerState.models.get(`${provider}/${id}`),
    streamSimple: (...args: unknown[]) => providerState.stream(...args),
  }),
}));
vi.mock("./models/pi-local-provider.js", () => ({
  registerLocalProvider: (models: unknown) => models,
}));
vi.mock("./models/pi-openai-compatible-provider.js", () => ({
  OPENAI_COMPATIBLE_PROVIDER_ID: "openai-compatible",
  registerOpenAiCompatibleCatalog: (models: unknown) => models,
  registerOpenAiCompatibleRuntime: (models: unknown) => models,
}));

import { PiAgentRuntime } from "./pi-runtime.js";

const model: Model<"anthropic-messages"> = {
  provider: "anthropic",
  id: "plan-model",
  name: "plan-model",
  api: "anthropic-messages",
  baseUrl: "https://models.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8192,
};

function reply(content: AssistantMessage["content"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
    timestamp: Date.now(),
  };
}

function stream(message: AssistantMessage) {
  const result = new AssistantMessageEventStream();
  result.push({ type: "start", partial: { ...message, content: [] } });
  for (const [contentIndex, part] of message.content.entries()) {
    if (part.type !== "toolCall") continue;
    result.push({ type: "toolcall_start", contentIndex, partial: message });
    result.push({ type: "toolcall_end", contentIndex, toolCall: part, partial: message });
  }
  result.push({
    type: "done",
    reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
    message,
  });
  result.end(message);
  return result;
}

const plan = (
  id: string,
  done: readonly [boolean, boolean],
): AssistantMessage["content"][number] => ({
  type: "toolCall",
  id,
  name: "work_plan",
  arguments: {
    steps: [
      { text: "Check the home page", done: done[0] },
      { text: "Check the pricing page", done: done[1] },
    ],
  },
});

/** Answers each model call with the next scripted reply and keeps what it was sent. */
function scripted(replies: AssistantMessage["content"][]) {
  const contexts: Context[] = [];
  providerState.stream.mockImplementation((_model: unknown, context: Context) => {
    contexts.push(structuredClone(context));
    return stream(reply(replies[contexts.length - 1] ?? [{ type: "text", text: "Extra." }]));
  });
  return contexts;
}

const lastUserText = (context: Context) => {
  const message = context.messages.findLast((item) => item.role === "user");
  return typeof message?.content === "string" ? message.content : JSON.stringify(message?.content);
};

type Ending = Extract<AgentRuntimeEvent, { type: "ending" }>;

/** `onEnding` makes the run one whose consumer is asked before it ends. */
async function run(
  onEnding?: (event: Ending) => void,
  controller = new AbortController(),
  spendLimit?: RunSpendLimit,
) {
  const events: AgentRuntimeEvent[] = [];
  const onWorkPlanReminder = vi.fn();
  const input = {
    botId: "bot",
    threadId: "thread",
    runId: "run",
    prompt: "Check that the site works",
    instructions: "Use tools when useful.",
    history: [],
    tools: workTools.filter((tool) => tool.name === WORK_PLAN_TOOL),
    model: { provider: model.provider, id: model.id, apiKey: "fake-key" },
    executeTool: vi.fn(async (_name: string, args: Record<string, unknown>) => saveWorkPlan(args)),
    onWorkPlanReminder,
    confirmsEnding: Boolean(onEnding),
    spendLimit,
  } as unknown as AgentRunRequest;
  for await (const event of new PiAgentRuntime().run(input, {
    operationId: "operation",
    traceId: "trace",
    spaceId: "space",
    userId: "user",
    signal: controller.signal,
  })) {
    events.push(event);
    if (event.type === "ending") onEnding?.(event);
  }
  return Object.assign(events, { planReminders: onWorkPlanReminder.mock.calls.length });
}

beforeEach(() => {
  providerState.models.clear();
  providerState.models.set(
    `${model.provider}/${model.id}`,
    model as unknown as Record<string, unknown>,
  );
  providerState.stream.mockReset();
});

describe("Pi runtime with a work plan the model leaves unfinished", () => {
  it("sends the open steps back and lets the turn go on to finish them", async () => {
    const contexts = scripted([
      [plan("plan-1", [false, false])],
      [{ type: "text", text: "The home page works." }],
      [plan("plan-2", [true, true])],
      [{ type: "text", text: "Both pages work." }],
    ]);

    const events = await run();

    expect(contexts).toHaveLength(4);
    const nudge = lastUserText(contexts[2]!);
    expect(nudge.startsWith(AUTOMATED_MESSAGE_LABEL)).toBe(true);
    expect(nudge).toContain('"Check the home page", "Check the pricing page"');
    // The early answer is kept, and a turn break keeps it apart from the finished one.
    const written = events
      .map((event) => (event.type === "text" ? event.text : event.type === "turn" ? "|" : ""))
      .join("");
    expect(written).toMatch(/^The home page works\.\|+Both pages work\.$/);
    // The working line says how far the plan is, not just that a tool ran.
    expect(events).toContainEqual({ type: "progress", text: "Plan: 2 of 2 done", activity: true });
  });

  it("does not repeat a reminder the model answered without doing more work", async () => {
    const contexts = scripted([
      [plan("plan-1", [true, false])],
      [{ type: "text", text: "The pricing page needs a login." }],
      [{ type: "text", text: "I cannot check it without one." }],
    ]);

    await run();

    expect(contexts).toHaveLength(3);
    expect(lastUserText(contexts[2]!)).toContain('"Check the pricing page"');
  });

  it("reminds at most twice in one run", async () => {
    const contexts = scripted([
      [plan("plan-1", [false, false])],
      [{ type: "text", text: "First answer." }],
      [plan("plan-2", [true, false])],
      [{ type: "text", text: "Second answer." }],
      [plan("plan-3", [true, false])],
      [{ type: "text", text: "Third answer." }],
    ]);

    await run();

    expect(contexts).toHaveLength(6);
  });

  it("leaves a finished plan alone", async () => {
    const contexts = scripted([
      [plan("plan-1", [true, true])],
      [{ type: "text", text: "Both pages work." }],
    ]);

    await run();

    expect(contexts).toHaveLength(2);
  });
});

describe("Pi runtime asking before the turn ends", () => {
  const missing = (...parts: string[]) => vi.fn((event: Ending) => event.answer(parts));
  afterEach(() => vi.unstubAllEnvs());

  it("goes on with what the reply passed over, by one message at the end", async () => {
    const contexts = scripted([
      [{ type: "text", text: "The home page works." }],
      [{ type: "text", text: "Prices are up to date." }],
    ]);
    const asked = missing('check the "prices"');

    const events = await run(asked);

    expect(contexts).toHaveLength(2);
    // Appended: everything the first request held is in the second as it was.
    const { messages, ...rest } = contexts[0]!;
    expect(contexts[1]).toMatchObject(rest);
    expect(contexts[1]!.messages.slice(0, messages.length)).toEqual(messages);
    expect(contexts[1]!.messages).toHaveLength(messages.length + 2);
    const nudge = lastUserText(contexts[1]!);
    expect(nudge.startsWith(AUTOMATED_MESSAGE_LABEL)).toBe(true);
    expect(nudge).toContain('"check the \\"prices\\""');
    // Answered with text alone, it is not asked again.
    expect(asked).toHaveBeenCalledOnce();
    expect(events.planReminders).toBe(0);
  });

  it("sends one message for open steps and missed parts, and at most two in all", async () => {
    const contexts = scripted([
      [plan("plan-1", [true, false])],
      [{ type: "text", text: "First answer." }],
      [plan("plan-2", [true, false])],
      [{ type: "text", text: "Second answer." }],
      [plan("plan-3", [true, false])],
      [{ type: "text", text: "Third answer." }],
    ]);
    const asked = missing("email Sam");

    const events = await run(asked);

    expect(contexts).toHaveLength(6);
    const nudge = lastUserText(contexts[2]!);
    expect(nudge).toContain('"Check the pricing page"');
    expect(nudge).toContain('"email Sam"');
    expect(asked).toHaveBeenCalledTimes(2);
    expect(events.planReminders).toBe(2);
  });

  it("ends when nothing was missed, and never asks a consumer that does not answer", async () => {
    for (const onEnding of [missing(), undefined]) {
      const contexts = scripted([[{ type: "text", text: "All done." }]]);
      const events = await run(onEnding);
      expect(contexts).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ type: "done", text: "All done." });
      expect(events.some((event) => event.type === "ending")).toBe(Boolean(onEnding));
    }
  });

  it("does not ask once a tool call was refused at the limit", async () => {
    vi.stubEnv("MAX_TOOL_CALLS_PER_TURN", "1");
    const contexts = scripted([
      [plan("plan-1", [true, false])],
      [plan("plan-2", [true, true])],
      [{ type: "text", text: "This is as far as I got." }],
    ]);
    const asked = missing("email Sam");

    const events = await run(asked);

    expect(asked).not.toHaveBeenCalled();
    expect(contexts).toHaveLength(3);
    expect(events.at(-1)).toMatchObject({ type: "done", endReason: "tool_cap" });
  });

  it("neither asks nor reminds once the spending limit is reached", async () => {
    let reached: RunSpendLimit["reached"];
    let closing = false;
    const limit = {
      observer: (inner: unknown) => inner,
      get reached() {
        return reached;
      },
      get closing() {
        return closing;
      },
      close: () => {
        closing = true;
      },
      unpriced: false,
      check: async () => Boolean(reached),
    } as unknown as RunSpendLimit;
    const contexts = scripted([
      [plan("plan-1", [true, false])],
      [{ type: "text", text: "This is as far as I got." }],
    ]);
    // Another call of the run, such as a helper's, reaches it while the reply is written.
    const answer = providerState.stream.getMockImplementation()!;
    providerState.stream.mockImplementation((...args: unknown[]) => {
      if (contexts.length === 1) reached = "spend_limit";
      return answer(...args);
    });
    const asked = missing("email Sam");

    const events = await run(asked, undefined, limit);

    expect(asked).not.toHaveBeenCalled();
    expect(events.planReminders).toBe(0);
  });

  it("stops while it waits for the answer", async () => {
    const contexts = scripted([[{ type: "text", text: "All done." }]]);
    const controller = new AbortController();
    await run(() => controller.abort(), controller).catch(() => undefined);
    expect(contexts).toHaveLength(1);
  });
});
