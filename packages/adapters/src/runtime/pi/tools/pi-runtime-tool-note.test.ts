import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { toAgentTools } from "./pi-runtime-tools.js";
import { hostFor } from "./tool-host.fixture.js";

/** Speaks the Code Mode runner's line protocol without its sandbox. */
const STAND_IN = `#!${process.execPath}
const lines = require("node:readline").createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const receive = async () => JSON.parse((await lines.next()).value);
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
(async () => {
  const { code } = await receive();
  const run = Object.getPrototypeOf(async () => {}).constructor("tools", code);
  const value = await run({ call: async (call) => (send({ call }), receive()) });
  send({ value: value ?? null, quiet: false });
})();
`;

let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "tool-note-stand-in-"));
  await writeFile(join(directory, "deno.cjs"), STAND_IN, { mode: 0o755 });
});
afterAll(() => rm(directory, { recursive: true, force: true }));

function toolsFor(executeTool: NonNullable<AgentRunRequest["executeTool"]>) {
  const host = hostFor(executeTool);
  host.request.tools = [
    { name: "probe", description: "probe", inputSchema: { type: "object", properties: {} } },
  ];
  host.request.toolResultNote = vi.fn(() => "NOTE");
  const tools = toAgentTools(host.request.tools, host);
  return { host, tool: (name: string) => tools.find((item) => item.name === name)! };
}

const texts = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((part) => part.text ?? "");

it("adds the note after a long result is shortened", async () => {
  const { tool } = toolsFor(async () => ({ error: "x".repeat(40_000) }));
  const result = await tool("probe").execute("call", {});

  expect(texts(result).join("").length).toBeLessThan(20_000);
  expect(texts(result).at(-1)).toBe("NOTE");
});

it("gives a script its answer untouched and the model the note on the script's result", async () => {
  vi.stubEnv("CODE_MODE_DENO", join(directory, "deno.cjs"));
  const { tool } = toolsFor(async () => ({ ok: true }));
  const result = await tool("code_mode").execute("script", {
    code: 'return await tools.call({name:"probe"})',
  });

  expect(texts(result)).toEqual(['{"ok":true}', "NOTE"]);
});

it("keeps the note when a script fails on the call", async () => {
  vi.stubEnv("CODE_MODE_DENO", join(directory, "deno.cjs"));
  const { tool } = toolsFor(async () => {
    throw new Error("permission denied");
  });

  await expect(
    tool("code_mode").execute("script", { code: 'return await tools.call({name:"probe"})' }),
  ).rejects.toThrow("permission denied\nNOTE");
});
