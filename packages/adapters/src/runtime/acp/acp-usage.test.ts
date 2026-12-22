import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentRuntime, AgentRuntimeEvent, RunSpendLimit } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SPEND_LIMIT_SKIPPED_TOOL_RESULT } from "../../runs/assembly/continuation.prompt.js";
import { acpAgentRuntime } from "./acp-runtime.js";

const FAKE_AGENT = fileURLToPath(new URL("./fake-acp-agent.test-support.mjs", import.meta.url));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rakazo-acp-usage-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const recorded = () => {
  const file = join(dir, "record.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
};

/** A limit with room for a prompt or none, reached after `tools` tool calls. */
function limitOf(options: { room: boolean; tools: number }) {
  let checks = 0;
  let reached: RunSpendLimit["reached"];
  const observer = {
    beforeCall: vi.fn((call: { callId?: string }) => {
      if (!options.room) {
        reached = "spend_limit";
        throw new Error("Not run: this run reached its spending limit.");
      }
      return call.callId!;
    }),
    afterCall: vi.fn(() => undefined),
  };
  const limit: RunSpendLimit = {
    observer: () => observer,
    get reached() {
      return reached;
    },
    closing: false,
    close: () => undefined,
    unpriced: true,
    check: async () => {
      if (++checks > options.tools) reached = "spend_limit";
      return Boolean(reached);
    },
  };
  return { limit, observer };
}

async function run(prompt: string, spendLimit: RunSpendLimit) {
  const runtime = acpAgentRuntime(
    {} as AgentRuntime,
    {
      id: "fake-agent",
      label: "Fake agent",
      command: process.execPath,
      notInstalled: "Fake agent is not installed.",
      launch: async ({ files, instructions, toolServer, env }) => ({
        args: [FAKE_AGENT, join(dir, "record.jsonl"), files, instructions, toolServer],
        env,
      }),
      toolCallName: (server, tool) => `${server}_${tool}`,
    },
    { accessCheck: async () => undefined },
  );
  const executeTool = vi.fn(async () => ({ forecast: "sunny" }));
  const events: AgentRuntimeEvent[] = [];
  for await (const event of runtime.run(
    {
      botId: "bot-1",
      threadId: `thread-${randomUUID()}`,
      runId: randomUUID(),
      prompt,
      instructions: "You are Pip.",
      history: [],
      usageOperationKind: "answer",
      model: { provider: "fake-agent", id: "fake/large", billing: "subscription" },
      spendLimit,
      tools: [
        {
          name: "get_weather",
          description: "Get the weather for a city.",
          inputSchema: {
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
          },
        },
      ],
      executeTool,
    },
    {},
  ))
    events.push(event);
  return { events, executeTool, done: events.at(-1) };
}

it("refuses a CLI's next tool call once the limit is reached, and closes the turn", async () => {
  const { limit } = limitOf({ room: true, tools: 1 });
  const { executeTool, done } = await run("weather twice", limit);

  expect(executeTool).toHaveBeenCalledTimes(1);
  expect(recorded()).toContain(SPEND_LIMIT_SKIPPED_TOOL_RESULT);
  expect(done).toEqual({
    type: "done",
    text: "I stopped here because this run reached its spending limit. The model has no price per call, so the limit counted its tokens and the real cost is not known.",
    endReason: "spend_limit",
  });
});

it("counts what a CLI reports against the amount held for the prompt", async () => {
  const { limit, observer } = limitOf({ room: true, tools: 5 });
  const { events, done } = await run("weather", limit);

  const usage = events.find((event) => event.type === "usage");
  expect(usage).toMatchObject({ callId: expect.any(String), totalTokens: 128 });
  expect(observer.beforeCall).toHaveBeenCalledTimes(1);
  expect(observer.afterCall).toHaveBeenCalledExactlyOnceWith(
    usage?.type === "usage" && usage.callId,
    expect.objectContaining({ totalTokens: 128, costUsd: null }),
  );
  expect(done).not.toHaveProperty("endReason");
});

it("sends a CLI nothing when the limit leaves no room for a prompt", async () => {
  const { done } = await run("weather", limitOf({ room: false, tools: 0 }).limit);

  expect(recorded()).not.toContain('"session/prompt"');
  expect(done).toMatchObject({
    text: expect.stringContaining("I stopped here because this run reached its spending limit."),
    endReason: "spend_limit",
  });
});
