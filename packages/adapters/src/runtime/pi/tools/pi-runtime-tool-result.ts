import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { DEFAULT_CONTEXT_STRATEGY } from "@rakazo/adapter-kit";
import { isVerbatimMcpResult } from "../../../mcp/verbatim-mcp-result.js";
import { shortenToolResultText } from "../../context/context-selection.js";
import { VERBATIM_TOOL_RESULTS } from "../../context/replayed-tool-results.js";
import {
  clipToolResultContent,
  clipToolResultText,
  TOOL_RESULT_TEXT_LIMIT,
} from "../pi-runtime-limits.js";
import type { ToolHost } from "./pi-runtime-tools.js";

type ResultHandling = "script" | ((text: string, shortening: boolean) => string | undefined);

export function serializeToolResult(
  result: unknown,
  strategy: AgentRunRequest["contextStrategy"],
  name: string,
  args: Record<string, unknown>,
  verbatimMcpServers?: AgentRunRequest["verbatimMcpServers"],
  handling?: ResultHandling,
) {
  try {
    const text = JSON.stringify(result);
    if (!text) return "ok";
    // Code Mode enforces its own hard limit before forwarding a complete page to the sandbox.
    if (handling === "script") return text;
    // skill-tools.ts already bounds skill content; the context budget selector may still shorten it.
    if (VERBATIM_TOOL_RESULTS.has(name) || isVerbatimMcpResult(name, args, verbatimMcpServers))
      return text;
    const shortening = text.length > TOOL_RESULT_TEXT_LIMIT;
    const recoveryNotice = handling?.(text, shortening);
    if (!shortening) return text;
    return (strategy ?? DEFAULT_CONTEXT_STRATEGY) === "current" && !recoveryNotice
      ? clipToolResultText(text)
      : shortenToolResultText(
          text,
          TOOL_RESULT_TEXT_LIMIT,
          { name, arguments: args },
          { recoveryNotice },
        );
  } catch (error) {
    if (handling === "script") throw error;
    return "ok";
  }
}

export function boundAgentToolResult<T>(
  result: AgentToolResult<T>,
  handling?: ResultHandling,
): AgentToolResult<T> {
  if (handling === "script" || !result || !Array.isArray(result.content)) return result;
  let notice: string | undefined;
  if (handling) {
    const original = result.content
      .filter((part) => part.type === "text")
      .map((part) => String(part.text));
    const shortening =
      original.reduce((length, part) => length + part.length, 0) > TOOL_RESULT_TEXT_LIMIT;
    notice = handling(original.join("\n"), shortening);
  }
  const content = clipToolResultContent(
    result.content,
    notice ? TOOL_RESULT_TEXT_LIMIT - notice.length - 1 : undefined,
  );
  return { ...result, content: notice ? [{ type: "text", text: notice }, ...content] : content };
}

type NotedCall = Parameters<NonNullable<AgentRunRequest["toolResultNote"]>>[0];

/**
 * The note for a finished call's result. A script reads its calls' answers as data and the model
 * only reads what the script returns, so there the note waits for the script's own result.
 */
export function toolResultNote(host: ToolHost, call: NotedCall): string | undefined {
  const note = host.pausePending ? undefined : host.request.toolResultNote?.(call);
  if (!note || !host.scriptExecution) return note;
  host.scriptNotes = [...(host.scriptNotes ?? []), note];
  return undefined;
}

/** Added after any shortening, so a long result never loses its notes. */
export function withToolResultNotes<T>(
  result: AgentToolResult<T>,
  ...notes: (string | undefined)[]
): AgentToolResult<T> {
  const added = notes.flatMap((text) => (text ? [{ type: "text" as const, text }] : []));
  return added.length ? { ...result, content: [...result.content, ...added] } : result;
}

export function toolErrorWithNote(error: unknown, note: string | undefined): unknown {
  if (!note) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`${message}\n${note}`, { cause: error });
}

/** Puts the notes a script's calls earned on the result the model reads. */
export function withScriptNotes(tool: AgentTool, host: ToolHost): AgentTool {
  const take = () => host.scriptNotes?.splice(0) ?? [];
  return {
    ...tool,
    async execute(...args) {
      try {
        const result = await tool.execute(...args);
        const notes = take();
        return result.terminate || host.pausePending
          ? result
          : withToolResultNotes(result, ...notes);
      } catch (error) {
        throw toolErrorWithNote(error, take().join("\n") || undefined);
      }
    },
  };
}
