import type { ConnectorTool } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { serializeToolResult } from "../../../runtime/pi/tools/pi-runtime-tool-result.js";
import type { RunContext } from "../../assembly/run-context.js";
import type { ToolCall } from "../run-tool-gate.js";
import { finishConnectorWrite } from "./write-check.js";

/** What the model reads after a call that may have changed something in an app. */
async function read(answer: unknown, connectorWrite: ToolCall["connectorWrite"]) {
  const call = { connectorWrite, args: {}, finish: async (result: unknown) => result };
  const result = await finishConnectorWrite({} as RunContext, call as unknown as ToolCall, answer);
  return serializeToolResult(result, undefined, "crm_add_note", {});
}
const WRITE = { tool: undefined };
const NOTE = '"check":"Not checked at the destination."';

describe("the end of an app write's result", () => {
  it.each([
    ["an object", { check: "theirs", ok: true }],
    ["plain text", "done"],
  ])("says it was not checked after %s", async (_case, answer) => {
    const text = await read(answer, WRITE);

    expect(text.endsWith(`${NOTE}}`)).toBe(true);
    expect(text.split('"check"')).toHaveLength(2);
  });

  it("stays when a long answer is shortened", async () => {
    expect(await read({ text: "row ".repeat(40_000) }, WRITE)).toContain(NOTE);
  });

  it("is left alone after a read and a call the app refused", async () => {
    expect(await read({ ok: true }, undefined)).toBe('{"ok":true}');
    expect(await read({ error: "refused" }, WRITE)).toBe('{"error":"refused"}');
    expect(await read({ content: [], isError: true }, WRITE)).toBe('{"content":[],"isError":true}');
  });
});

describe("a read through a batch tool", () => {
  const read = async (item: Record<string, unknown>) => {
    const tool: ConnectorTool = {
      name: "notes_batch",
      description: "",
      inputSchema: {},
      route: { connectorId: "notes", toolName: "notes_batch" },
      batch: {
        items: "calls",
        action: "action",
        arguments: "input",
        readBack: () => ({
          tool: "notes_batch",
          args: () => ({ calls: [item] }),
          there: () => undefined,
        }),
      },
    };
    const execute = vi.fn(async function* () {});
    const ctx = {
      deps: { connector: { execute }, prisma: { spacePolicy: { findUnique: async () => null } } },
      context: { signal: new AbortController().signal },
      tools: {
        connector: new Map([[tool.name, tool]]),
        disabled: new Set(),
        connectedPlugins: [],
      },
      trust: {
        loadApprovalRules: async () => [],
        loadAutoReviewPreference: async () => ({ enabled: false, skipApprovals: false }),
      },
    };
    const call = {
      connectorWrite: { tool },
      applied: { effect: { id: "effect" } },
      args: {},
      finish: async (result: unknown) => result,
    };
    await finishConnectorWrite(ctx as unknown as RunContext, call as unknown as ToolCall, {});
    return execute.mock.calls.length;
  };

  it("runs only when its action is named and is a read", async () => {
    expect(await read({ action: "notes_list" })).toBe(1);
    expect(await read({ action: "notes_delete" })).toBe(0);
    expect(await read({ input: {} })).toBe(0);
  });
});
