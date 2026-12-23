import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message, ToolCall } from "@earendil-works/pi-ai";
import type { AgentRunModel } from "@rakazo/adapter-kit";
import { containsSecret, redactSecrets } from "@rakazo/core";
import { redactConnectorPayload } from "../../integrations/connector-safety.js";
import { TRANSCRIPT_RESULT_OMITTED } from "../../meetings/meeting-chat.prompt.js";
import { READ_MEETING_TRANSCRIPT } from "../../meetings/meeting-chat.tool-definition.js";
import type { KeptToolResult, ToolResultPage } from "../../runtime/context/tool-result-recovery.js";
import {
  findToolResultPage,
  rebuildToolResultPage,
} from "../../runtime/context/tool-result-recovery.js";
import {
  expireToolResultNotice,
  TOOL_RESULT_UNAVAILABLE,
} from "../../runtime/context/tool-result-recovery.prompt.js";
import { READ_TOOL_RESULT } from "../../runtime/context/tool-result-recovery.tool-definition.js";
import { withoutThinkingFrom } from "../../runtime/thinking-signatures.js";
import { isAnsweredOnResumeCall } from "./answered-on-resume.js";

export interface TurnModelSelection {
  provider: string;
  id: string;
  connectionId?: string;
  fixedPersonalConnection?: true;
  auth: "oauth" | "api-key";
  thinkingLevel?: AgentRunModel["thinkingLevel"];
}

export interface ComputerModeCheckpoint {
  version: 1;
  mode: "main" | "computer";
  main: TurnModelSelection;
  computer: TurnModelSelection;
}

const replyMetadata = new Set([
  "version",
  "keptResultChars",
  "progressBudgetStart",
  "steeringResets",
  "lastSteeringResetAt",
  "turnStartedAtMs",
  "count",
  "durationMs",
  "succeeded",
  "failed",
  "stopped",
]);

/** Internal, versioned transcript; never a client event payload. */
export interface TurnCheckpoint {
  version: 1;
  /** Credential-free role state; absent on legacy checkpoints. */
  computerMode?: ComputerModeCheckpoint;
  /** Active backup account for a turn saved outside computer mode. */
  backupModel?: TurnModelSelection;
  provider: string;
  model: string;
  systemPrompt: string;
  pendingToolCallId: string;
  messages: Message[];
  historyMessageIds?: string[];
  /** The source first, then only messages represented by this turn, excluding prior history. */
  turnMessageIds?: string[];
  /** Connector tool IDs shown by find_tool and the connector that owns each one. */
  foundConnectorTools?: [id: string, connectorId: string][];
  /**
   * Full text of the results shortened for the model, so a resumed attempt can still read them.
   * It is part of the checkpoint: encrypted, read and deleted with it.
   */
  toolResults?: KeptToolResult[];
  /** The instructions the saved system prompt was built from; own writes resume guarding on it. */
  ownInstructionsBaseline?: string;
  /** Executor-assigned occurrences include canonical arguments and the paused call. */
  effectOccurrences?: Array<{ executionId: string; fingerprint: string; occurrence: number }>;
  /** Tool calls the turn made before it was saved; the resumed turn counts on from here. */
  toolCallCount?: number;
  /** The reply so far, saved only when the turn was handed back between steps. */
  reply?: unknown;
  pendingWorkspaceSave?: string;
  quotaContinuation?: { text: string };
  routineItemsEnabled?: true;
  routineItemNotes?: unknown;
  /** Only explicit sequential checkpoints guarantee an unstarted tail. */
  executionMode?: "parallel" | "sequential";
}

export function serializeTurnCheckpoint(
  checkpoint: TurnCheckpoint,
  coordinates?: string[],
): string {
  const kept = keptResultIds(checkpoint);
  // Redaction would rewrite these kept results, so their pages could not be rebuilt as sent.
  const redacted = new Set(
    coordinates?.length
      ? checkpoint.toolResults
          ?.filter((result) => containsSecret(result.text, coordinates))
          .map((result) => result.id)
      : [],
  );
  const sanitized = checkpoint.messages.map((message) => {
    const { keptPage = sentPage(message, checkpoint.toolResults), ...saved } = savedMessage(
      message,
      kept,
    ) as SavedMessage;
    return keptPage && !redacted.has(keptPage.id) ? { ...saved, keptPage } : saved;
  });
  if (!coordinates?.length) return JSON.stringify({ ...checkpoint, messages: sanitized });

  // Redaction can change both a signed block and the conversation prefix it authenticates.
  const messages = withoutThinkingFrom(sanitized, 0);

  // A redacted argument is evidence of a past call, never input to execute on resume.
  for (const call of unresolvedTurnCheckpointCalls(messages)) {
    if (call.id === checkpoint.pendingToolCallId && isAnsweredOnResumeCall(call)) continue;
    if (!containsSecret(call.arguments, coordinates)) continue;
    messages.push({
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: [{ type: "text", text: TOOL_RESULT_UNAVAILABLE }],
      isError: true,
      timestamp: Date.now(),
    });
  }
  // Preserve the original instruction baseline, identifiers and counters for exact replay.
  return JSON.stringify({ ...checkpoint, messages }, (key, value) => {
    if (key === "reply" && value === checkpoint.reply && value && typeof value === "object") {
      // Step counts and timing are trusted replay metadata even when they equal a coordinate.
      return JSON.parse(
        JSON.stringify(value, (field, item) => {
          if (typeof item === "string") return redactSecrets(item, coordinates);
          if (typeof item === "number" && !replyMetadata.has(field))
            return redactConnectorPayload(item, coordinates);
          return item;
        }),
      );
    }
    if (key === "arguments" || key === "details" || key === "reply" || key === "routineItemNotes")
      return value === undefined ? value : redactConnectorPayload(value, coordinates);
    if (typeof value === "string" && (key === "text" || key === "thinking" || key === "content"))
      return redactSecrets(value, coordinates);
    return value;
  });
}

const keptResultIds = (checkpoint: TurnCheckpoint) =>
  new Set(checkpoint.toolResults?.map((result) => result.id));

/** A saved `read_tool_result` answer: the unavailable note, plus where its page can be found. */
type SavedMessage = Message & { keptPage?: ToolResultPage };

function sentPage(message: Message, results?: KeptToolResult[]): ToolResultPage | undefined {
  if (message.role !== "toolResult" || message.toolName !== READ_TOOL_RESULT) return;
  const [part, ...rest] = message.content;
  if (part?.type === "text" && !rest.length) return findToolResultPage(part.text, results);
}

function restoredMessage(
  { keptPage, ...message }: SavedMessage,
  results: KeptToolResult[] | undefined,
  kept: ReadonlySet<string>,
): Message {
  const text = keptPage && rebuildToolResultPage(keptPage, results);
  return text && message.role === "toolResult"
    ? { ...message, content: [{ type: "text", text }] }
    : savedMessage(message as Message, kept);
}

/** Keep the wire result paired with its call without saving the evidence the tool read. */
export function withoutSavedToolEvidence<T extends AgentMessage>(message: T): T {
  return savedMessage(message);
}

function savedMessage<T extends AgentMessage>(message: T, kept?: ReadonlySet<string>): T {
  if (message.role !== "toolResult") return message;
  const note =
    message.toolName === READ_MEETING_TRANSCRIPT
      ? TRANSCRIPT_RESULT_OMITTED
      : message.toolName === READ_TOOL_RESULT || message.toolName === "get_current_location"
        ? TOOL_RESULT_UNAVAILABLE
        : undefined;
  if (!note) {
    const content = message.content.map((part) => {
      if (part.type !== "text") return part;
      const text = expireToolResultNotice(part.text, kept);
      return text === part.text ? part : { ...part, text };
    });
    return content.some((part, index) => part !== message.content[index])
      ? { ...message, content }
      : message;
  }
  return {
    ...message,
    content: [{ type: "text", text: note }],
    details: undefined,
  };
}

export function restoreTurnCheckpoint(
  blob: string,
  model: Pick<AgentRunModel, "provider" | "id">,
): TurnCheckpoint {
  const checkpoint = JSON.parse(blob) as TurnCheckpoint;
  if (
    checkpoint.version !== 1 ||
    typeof checkpoint.systemPrompt !== "string" ||
    typeof checkpoint.provider !== "string" ||
    typeof checkpoint.model !== "string" ||
    typeof checkpoint.pendingToolCallId !== "string" ||
    !Array.isArray(checkpoint.messages) ||
    (checkpoint.foundConnectorTools !== undefined &&
      (!Array.isArray(checkpoint.foundConnectorTools) ||
        !checkpoint.foundConnectorTools.every(
          (entry) =>
            Array.isArray(entry) &&
            entry.length === 2 &&
            typeof entry[0] === "string" &&
            typeof entry[1] === "string",
        ))) ||
    (checkpoint.toolResults !== undefined &&
      (!Array.isArray(checkpoint.toolResults) ||
        !checkpoint.toolResults.every(
          (entry) =>
            typeof entry?.callId === "string" &&
            typeof entry.id === "string" &&
            typeof entry.text === "string",
        )))
  ) {
    throw new Error("Unsupported turn checkpoint");
  }
  const kept = keptResultIds(checkpoint);
  const messages = checkpoint.messages.map((message) =>
    restoredMessage(message, checkpoint.toolResults, kept),
  );
  while (messages.at(-1)?.role === "assistant") {
    const tail = messages.at(-1)!;
    if (tail.role !== "assistant" || (tail.stopReason !== "aborted" && tail.stopReason !== "error"))
      break;
    messages.pop();
  }
  return {
    ...checkpoint,
    messages:
      checkpoint.provider === model.provider && checkpoint.model === model.id
        ? messages
        : withoutThinkingFrom(messages, 0),
  };
}

/** The calls a saved turn runs when it resumes: the pending one, or every unresolved one in turn. */
export function resumingTurnCheckpointCalls(checkpoint: TurnCheckpoint): ToolCall[] {
  const unresolved = unresolvedTurnCheckpointCalls(checkpoint.messages);
  return checkpoint.executionMode === "sequential"
    ? unresolved
    : unresolved.filter((call) => call.id === checkpoint.pendingToolCallId);
}

/** Match results in transcript order: wire IDs may repeat in later responses. */
export function unresolvedTurnCheckpointCalls(messages: Message[]): ToolCall[] {
  const pending = new Map<string, ToolCall>();
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const call of message.content) if (call.type === "toolCall") pending.set(call.id, call);
    } else if (message.role === "toolResult") {
      pending.delete(message.toolCallId);
    }
  }
  return [...pending.values()];
}
