import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  OAuthError,
  ServerError,
  TemporarilyUnavailableError,
  TooManyRequestsError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { McpOwnerCallOutcome } from "@rakazo/adapter-kit";
import { sanitizeConnectorError } from "../integrations/connector-safety.js";
import { needsMcpOAuthClient } from "./mcp-server-health.js";
import { McpReauthorizationRequiredError } from "./oauth/mcp-oauth-errors.js";
import { RemoteRequestSentError } from "./remote-mcp.js";

/** The owner must sign in again; `httpStatus` is set when the server answered with one. */
export type McpSignIn = { httpStatus?: 401 | 403 };

type McpOwnerCallFailure = Exclude<McpOwnerCallOutcome, { status: "ok" | "missing" }>;

const MAX_CAUSE_DEPTH = 5;

function causesOf(error: Error): unknown[] {
  return error instanceof AggregateError ? error.errors : [error.cause];
}

/**
 * Whether a failure means the server turned the owner's grant away. Read from the original
 * error: a connect failure is redacted into a message, which loses the class and status, so
 * `connectSession` records this verdict on it.
 */
export function signInRequired(error: unknown, depth = 0): McpSignIn | undefined {
  if (depth > MAX_CAUSE_DEPTH || !(error instanceof Error)) return undefined;
  if (error instanceof McpReauthorizationRequiredError || error instanceof UnauthorizedError)
    return { httpStatus: 401 };
  if (error instanceof StreamableHTTPError || error instanceof SseError) {
    if (error.code === 401 || error.code === 403) return { httpStatus: error.code };
  }
  // The authorization server refused our client or grant. Its own outages are not a sign-in.
  if (
    (error instanceof OAuthError &&
      !(
        error instanceof ServerError ||
        error instanceof TemporarilyUnavailableError ||
        error instanceof TooManyRequestsError
      )) ||
    needsMcpOAuthClient(error)
  )
    return {};
  for (const cause of causesOf(error)) {
    const found = signInRequired(cause, depth + 1);
    if (found) return found;
  }
  return undefined;
}

/**
 * Whether a call already sent was cut off without an answer, so it may have run: the
 * connection dropped or the request timed out after it left, or the server's gateway failed
 * after taking it. A JSON-RPC error the server sent back is an answer and is not this.
 */
export function outcomeUnknown(error: unknown, depth = 0): boolean {
  if (depth > MAX_CAUSE_DEPTH || !(error instanceof Error)) return false;
  if (error instanceof RemoteRequestSentError) return true;
  if (error instanceof McpError)
    return error.code === ErrorCode.ConnectionClosed || error.code === ErrorCode.RequestTimeout;
  if (
    (error instanceof StreamableHTTPError || error instanceof SseError) &&
    error.code !== undefined &&
    (error.code === 408 || error.code >= 500)
  )
    return true;
  return causesOf(error).some((cause) => outcomeUnknown(cause, depth + 1));
}

/** What the connector knows about a call that did not return a result. */
type McpOwnerCallEnd = {
  /** The tool call was handed to the server; before that nothing could have run. */
  sent: boolean;
  /** The caller's own signal ended it. */
  cancelled: boolean;
  /** The call's deadline ended it. */
  timedOut: boolean;
  signIn: McpSignIn | undefined;
  /** The connector's own verdict on whether the server is down or needs reconnecting. */
  expected: "reconnect" | "unreachable" | undefined;
  secrets: string[];
};

/** How a call that threw ended, in the order a person acts on it: sign in, wait, check, or give up. */
export function ownerCallFailure(error: unknown, end: McpOwnerCallEnd): McpOwnerCallFailure {
  if (end.cancelled)
    return { status: end.sent ? "uncertain" : "failed", message: "The request was cancelled." };
  if (end.timedOut)
    return {
      status: end.sent ? "uncertain" : "unreachable",
      message: "The server did not answer in time.",
    };
  const message = sanitizeConnectorError(error, end.secrets);
  if (end.signIn)
    return {
      status: "needs_sign_in",
      ...(end.signIn.httpStatus ? { httpStatus: end.signIn.httpStatus } : {}),
      message,
    };
  if (end.sent && outcomeUnknown(error)) return { status: "uncertain", message };
  return { status: end.expected === "unreachable" ? "unreachable" : "failed", message };
}
