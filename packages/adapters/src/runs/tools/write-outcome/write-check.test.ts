import { describe, expect, it } from "vitest";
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
