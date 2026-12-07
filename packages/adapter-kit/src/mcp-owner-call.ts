/**
 * What an MCP tool answered. The tool's own failure is `isError`, not a failed call. Shaped like
 * the MCP SDK's call result, which adapter-kit does not depend on.
 */
export interface McpToolResult {
  content: Array<{ type: string } & Record<string, unknown>>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/**
 * How a tool call made for a server's owner, with no bot involved, ended.
 *
 * - `missing`: the owner has no enabled server with that id in this Space.
 * - `needs_sign_in`: the server refused the owner's grant; `httpStatus` is set when it said so.
 * - `unreachable`: the server could not be reached, or it answered with an outage or a limit.
 * - `uncertain`: the request went out and no answer came, so a write may have happened.
 * - `failed`: the server answered with an error, or the call could not be made.
 */
export type McpOwnerCallOutcome =
  | { status: "ok"; result: McpToolResult }
  | { status: "missing" }
  | { status: "needs_sign_in"; httpStatus?: 401 | 403; message: string }
  | { status: "unreachable" | "uncertain" | "failed"; message: string };
