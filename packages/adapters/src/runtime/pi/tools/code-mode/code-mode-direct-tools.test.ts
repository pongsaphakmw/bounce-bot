import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { approvalPausedToolResult } from "../../../../approvals/approval-effect.js";
import { REVIEW_REFUSED, refusal } from "../../../../runs/turn/tool-refusal.js";
import { toAgentTools } from "../pi-runtime-tools.js";
import { hostFor } from "../tool-host.fixture.js";

/** Speaks the runner's line protocol without its sandbox, so these rules are checked without Deno. */
const STAND_IN = `#!${process.execPath}
const lines = require("node:readline").createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const receive = async () => JSON.parse((await lines.next()).value);
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
(async () => {
  const { code } = await receive();
  const run = Object.getPrototypeOf(async () => {}).constructor("tools", code);
  try {
    const value = await run({ call: async (call) => (send({ call }), receive()) });
    send({ value: value ?? null, quiet: value == null });
  } catch (error) {
    send({ error: String(error.message) });
  }
})();
`;

let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "code-mode-stand-in-"));
  await writeFile(join(directory, "deno.cjs"), STAND_IN, { mode: 0o755 });
});
beforeEach(() => {
  vi.stubEnv("CODE_MODE_DENO", join(directory, "deno.cjs"));
});
afterAll(() => rm(directory, { recursive: true, force: true }));

function scriptFor(names: string[], executeTool: NonNullable<AgentRunRequest["executeTool"]>) {
  const host = hostFor(executeTool);
  host.request.tools = names.map((name) => ({
    name,
    description: name,
    inputSchema: { type: "object", properties: {} },
  }));
  const tool = toAgentTools(host.request.tools, host).find((item) => item.name === "code_mode")!;
  return { host, run: (code: string) => tool.execute("script", { code, save: true }) };
}

it.each(["goal_set", "goal_clear", "work_plan"])("never runs %s from a script", async (name) => {
  const execute = vi.fn(async () => ({ set: true }));
  const { run } = scriptFor([name, "read_file"], execute);
  await expect(run(`return await tools.call({name:"${name}",arguments:{}})`)).rejects.toThrow(
    "Call goal and plan tools directly.",
  );
  expect(execute).not.toHaveBeenCalled();
});

it("does not reach a goal tool the run was not offered", async () => {
  const execute = vi.fn(async () => ({}));
  const { run } = scriptFor(["read_file"], execute);
  await expect(run('return await tools.call({name:"goal_set",arguments:{}})')).rejects.toThrow();
  expect(execute).not.toHaveBeenCalled();
});

it("stops at a call the approval check refused, so the bot reads why before it tries again", async () => {
  const execute = vi.fn(async (name: string) =>
    name === "read_file"
      ? { text: "notes" }
      : refusal(REVIEW_REFUSED, "The approval check did not allow this action. Reason: Risky."),
  );
  const { host, run } = scriptFor(["read_file", "shell"], execute);
  const save = vi.fn();
  // A timer's script, which could otherwise be kept for the next run or end this one quietly.
  host.request.routineScript = { save };
  host.toolCallBudget.count = 1;
  const response = await run(`
    await tools.call({name:"read_file"});
    for (let i = 0; i < 3; i += 1) {
      const answer = await tools.call({name:"shell",arguments:{command:"variant " + i}});
      if (!answer.error) return answer;
    }
  `);
  expect(execute.mock.calls.map(([name]) => name)).toEqual(["read_file", "shell"]);
  expect(response.content).toEqual([
    {
      type: "text",
      text: expect.stringMatching(
        /^Script stopped .*\[\{"name":"read_file","failed":false\},\{"name":"shell","failed":true\}\].*Reason: Risky\./,
      ),
    },
  ]);
  expect(response).toMatchObject({ isError: true });
  expect(response.terminate).toBeUndefined();
  expect(save).not.toHaveBeenCalled();
  expect(host.pausePending).toBe(false);
});

it("lets a script handle any other refusal and stops it when the owner is asked", async () => {
  const execute = vi.fn(async (name: string, _args: Record<string, unknown>) =>
    name === "read_file" ? refusal("tool_disabled", "Off.") : approvalPausedToolResult(),
  );
  const { host, run } = scriptFor(["read_file", "shell"], execute);
  await run(`
    const read = await tools.call({name:"read_file"});
    await tools.call({name:"shell",arguments:{command:read.error}});
    await tools.call({name:"read_file"});
  `);
  expect(execute.mock.calls.map(([name]) => name)).toEqual(["read_file", "shell"]);
  expect(execute.mock.calls[1]?.[1]).toEqual({ command: "Off." });
  expect(host.pausePending).toBe(true);
});
