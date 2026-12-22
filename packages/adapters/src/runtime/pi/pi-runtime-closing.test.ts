import { once } from "node:events";
import { createServer } from "node:http";
import type { AgentRunRequest, AgentRuntimeEvent, RunSpendLimit } from "@rakazo/adapter-kit";
import { afterEach, expect, it, vi } from "vitest";
import {
  SPEND_LIMIT_CLOSING_PROMPT,
  SPEND_LIMIT_SKIPPED_TOOL_RESULT,
} from "../../runs/assembly/continuation.prompt.js";
import { PiAgentRuntime } from "./pi-runtime.js";
import { CLOSING_REPLY_MAX_TOKENS } from "./usage/pi-usage.js";

type Body = {
  messages: { role: string; content: unknown }[];
  tools: unknown[];
  max_tokens?: number;
  max_completion_tokens?: number;
};

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  }
});

/** A model that reads pages, two a step, until it is asked to close the turn. */
async function pagingModel(closing: "reply" | "tools") {
  const bodies: Body[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") {
      request.resume();
      response.writeHead(404).end();
      return;
    }
    let raw = "";
    for await (const part of request) raw += String(part);
    const body = JSON.parse(raw) as Body;
    const step = bodies.push(body);
    const asked = JSON.stringify(body.messages.at(-1)).includes("spending limit is reached");
    const delta =
      asked && closing === "reply"
        ? { role: "assistant", content: "Read two pages; the rest are left." }
        : {
            role: "assistant",
            tool_calls: [0, 1].map((index) => ({
              index,
              id: `call-${step}-${index}`,
              type: "function",
              function: { name: "read_page", arguments: JSON.stringify({ page: index }) },
            })),
          };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({
        id: "fixture",
        choices: [
          { index: 0, delta, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" },
        ],
      })}\n\ndata: [DONE]\n\n`,
    );
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture endpoint unavailable");
  return { bodies, baseUrl: `http://127.0.0.1:${address.port}/v1` };
}

/** Lets `calls` model calls through, and then the closing reply if it fits. */
function limitAfter(calls: number, options: { closingFits?: boolean; unpriced?: boolean } = {}) {
  let left = calls;
  let reached: RunSpendLimit["reached"];
  let closing = false;
  const limit = {
    observer: () => ({
      beforeCall(call: { maxOutputTokens: number | null }) {
        const fits = closing ? (options.closingFits ?? true) : !reached && left-- > 0;
        if (!fits) {
          reached = "spend_limit";
          throw new Error("Not run: this run reached its spending limit.");
        }
        return String(call.maxOutputTokens);
      },
      afterCall: () => undefined,
    }),
    get reached() {
      return reached;
    },
    get closing() {
      return closing;
    },
    close: () => {
      closing = true;
    },
    unpriced: options.unpriced ?? false,
    check: async () => Boolean(reached),
    reach: () => {
      reached = "spend_limit";
    },
  };
  return limit satisfies RunSpendLimit;
}

async function run(
  baseUrl: string,
  spendLimit: RunSpendLimit,
  onTool: () => void = () => undefined,
) {
  const executeTool = vi.fn(async () => {
    onTool();
    return { text: "A page." };
  });
  const request: AgentRunRequest = {
    botId: "fixture-bot",
    threadId: "fixture-thread",
    runId: `fixture-run-${crypto.randomUUID()}`,
    prompt: "Read the report.",
    instructions: "Use tools when useful.",
    history: [],
    spendLimit,
    tools: [
      {
        name: "read_page",
        description: "Read one page of the report.",
        inputSchema: {
          type: "object",
          properties: { page: { type: "number" } },
          required: ["page"],
        },
      },
    ],
    executeTool,
    model: {
      provider: "openai-compatible",
      id: "fixture",
      baseUrl,
      allowPrivateEndpoint: true,
      contextWindow: 1_000_000,
    },
  };
  const events: AgentRuntimeEvent[] = [];
  for await (const event of new PiAgentRuntime().run(request, {
    signal: AbortSignal.timeout(30_000),
  }))
    events.push(event);
  return { executeTool, done: events.at(-1) };
}

it("closes a turn at its limit with one short reply after everything already sent", async () => {
  const model = await pagingModel("reply");
  const { executeTool, done } = await run(model.baseUrl, limitAfter(1));

  expect(executeTool).toHaveBeenCalledTimes(2);
  expect(model.bodies).toHaveLength(2);
  const [first, closing] = model.bodies as [Body, Body];
  expect(closing.messages.slice(0, first.messages.length)).toEqual(first.messages);
  expect(closing.tools).toEqual(first.tools);
  expect(JSON.stringify(closing.messages.at(-1))).toContain(
    JSON.stringify(SPEND_LIMIT_CLOSING_PROMPT).slice(1, -1),
  );
  expect(closing.max_completion_tokens ?? closing.max_tokens).toBe(CLOSING_REPLY_MAX_TOKENS);
  expect(done).toEqual({
    type: "done",
    text: "Read two pages; the rest are left.",
    endReason: "spend_limit",
  });
});

it("runs no tool the closing reply asks for, and does not ask again", async () => {
  const model = await pagingModel("tools");
  const { executeTool, done } = await run(model.baseUrl, limitAfter(1));

  expect(executeTool).toHaveBeenCalledTimes(2);
  expect(model.bodies).toHaveLength(2);
  expect(done).toMatchObject({
    text: "I stopped here because this run reached its spending limit.",
    endReason: "spend_limit",
  });
});

it("ends with its own line when even the closing reply does not fit", async () => {
  const model = await pagingModel("reply");
  const { done } = await run(model.baseUrl, limitAfter(1, { closingFits: false }));

  expect(model.bodies).toHaveLength(1);
  expect(done).toMatchObject({
    text: "I stopped here because this run reached its spending limit.",
    endReason: "spend_limit",
  });
});

it("says that the cost is not known when tokens were counted instead", async () => {
  const model = await pagingModel("reply");
  const { done } = await run(model.baseUrl, limitAfter(1, { unpriced: true }));

  expect(done).toMatchObject({
    text: expect.stringMatching(/^Read two pages.*\n\n.*the real cost is not known\.$/s),
  });
});

it("runs no more tools once an approval check found the limit reached", async () => {
  const model = await pagingModel("reply");
  const limit = limitAfter(5);
  const { executeTool, done } = await run(model.baseUrl, limit, limit.reach);

  expect(executeTool).toHaveBeenCalledTimes(1);
  expect(model.bodies).toHaveLength(2);
  expect(JSON.stringify(model.bodies[1])).toContain(SPEND_LIMIT_SKIPPED_TOOL_RESULT);
  expect(done).toMatchObject({ endReason: "spend_limit" });
});
