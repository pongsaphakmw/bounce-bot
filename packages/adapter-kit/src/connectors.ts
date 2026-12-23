import type { ApprovalOutcomeAction, ConnectionCatalogItem } from "@rakazo/contracts";
import type { AdapterContext, AdapterDescriptor } from "./types.js";

export interface ConnectorTool {
  name: string;
  /** Offer this built-in through find_tool even when normally listed up front. */
  deferred?: boolean;
  /** Name before the registry qualified a collision between providers. */
  providerName?: string;
  /** Former name retained for matching saved approval rules. */
  previousName?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Editable, fully previewable outgoing arguments selected by the adapter. */
  outgoingDraft?: OutgoingDraftDescriptor;
  /** Declared effect. `false` forces approval; `true` never relaxes the name-based gate. */
  readOnly?: boolean;
  /** Set on a write whose item can be read back; see WriteReadBack. */
  readBack?: WriteReadBack;
  /** Set on a write whose arguments settle what it does; see DescribeOutcome. */
  outcome?: DescribeOutcome;
  /** Set only by the registry for providers that vet tool effects. */
  readOnlyVetted?: boolean;
  /** Set for adapter-owned tool-discovery / schema-lookup helpers that neither read nor change user data. */
  toolDiscovery?: boolean;
  /** Set when each call confirms a distinct underlying action and cannot be auto-reviewed or always allowed. */
  explicitApproval?: boolean;
  /** Set when the tool runs other actions named in its arguments; see ToolBatch. */
  batch?: ToolBatch;
  /** What the person sees for a call, when the name the model uses would read badly. */
  label?: string;
  /** In-process routing metadata. It is never exposed to the model. */
  route?: ConnectorRoute;
  /** The `ui://` resource an MCP server shows this tool's result with (MCP Apps). */
  appResourceUri?: string;
}

export type OutgoingDraftDescriptor = {
  source: string;
  defaults?: Record<string, string | boolean | readonly []>;
  /** Non-editable context arguments (such as a reply thread id) kept untouched when approved. */
  preservedKeys?: readonly string[];
} & (
  | {
      kind: "email" | "message";
      keys: { to: string; body: string; subject?: string };
      recipientAlias?: string;
    }
  | {
      kind: "post";
      keys: { body: string; replyTo?: string };
      /** A post's https page before its id, so a reply's card can open the post it answers. */
      postLink?: string;
    }
);

/**
 * What a call with these arguments does, for its approval card. A provider declares it only for a
 * tool whose arguments it knows. Undefined when they leave the action, its target or its count
 * open, or hold an argument the provider doesn't know: a wrong line is worse than none.
 */
export type DescribeOutcome = (args: Record<string, unknown>) => ApprovalOutcomeAction | undefined;

/**
 * How to learn whether the service really holds the one item a write made: a read on the same
 * connection, built from the write's arguments and its answer. A provider declares it only where
 * the answer is certain. Tools go by the provider's own names.
 */
export interface WriteReadBack {
  tool: string;
  /** Undefined when the answer names no item to read. */
  args(write: Record<string, unknown>, answer: unknown): Record<string, unknown> | undefined;
  /**
   * What the read's answer shows. False only when the service would show the item by now; undefined
   * when the answer does not settle it. An error with the reason `not_found` counts as false.
   */
  there(read: unknown, write: Record<string, unknown>, answer: unknown): boolean | undefined;
  /** For a write whose answer never came, and so named no item: an exact search for it. */
  lost?: {
    tool: string;
    /** `since` is when the write started. Undefined when the write is too vague to match. */
    args(write: Record<string, unknown>, since: Date): Record<string, unknown> | undefined;
    /** How many items are exactly the one written; undefined when the read may not show them all. */
    matches(read: unknown, write: Record<string, unknown>, since: Date): number | undefined;
  };
}

/**
 * Where a batch tool's arguments name the actions it runs: `args[items][i][action]`, each with
 * its own arguments at `args[items][i][arguments]`. Approval rules and the read/write check judge
 * those actions, never the batch tool, so allowing one action cannot allow the rest.
 */
export interface ToolBatch {
  items: string;
  action: string;
  arguments: string;
  /** The same wrapper may accept one action object in place of an array. */
  acceptsSingle?: boolean;
  /** Resolve exact actions before approval and scope saved rules to this connection. */
  approvalScope?: {
    connectionId: string;
    connectionName: string;
    connectionRevision?: number;
    resolve: (paths: readonly string[], signal: AbortSignal) => Promise<object | undefined>;
  };
  outgoingDrafts?: Readonly<Record<string, OutgoingDraftDescriptor>>;
  /** What one entry of each action does, by action. */
  outcomes?: Readonly<Record<string, DescribeOutcome>>;
  /**
   * How a call with these arguments is read back when it runs exactly one action: through this
   * batch tool, with the one read in it, on the account the write named. Undefined for more actions.
   */
  readBack?(args: Record<string, unknown>): WriteReadBack | undefined;
}

export interface ConnectorRoute {
  connectorId: string;
  toolName: string;
  resourceId?: string;
  resourceRevision?: string | number;
  /** Authorized local connection selected by this tool. Never fall back to another account. */
  connectionId?: string;
  /** Source label for lazy catalog name indexes. Never exposed as a model schema field. */
  catalogGroup?: string;
  /** The `ui://` resource that shows this tool's result; see ConnectorApp. */
  appResourceUri?: string;
}

export interface ConnectorCall {
  tool: string;
  args: Record<string, unknown>;
  connectionId?: string;
  executionId: string;
  route?: ConnectorRoute;
  /** Opaque adapter binding for the connection that resolved the approved actions. */
  approvalBinding?: object;
  /** Read the tool's app after a successful call. Only a caller that shows it asks. */
  withApp?: boolean;
  /** Include selected schemas in an internal catalog search. */
  withCatalogSchemas?: boolean;
}

/**
 * An MCP server's app for one successful call (MCP Apps): HTML the client shows sandboxed with
 * the call's input and result. Declared domains are already narrowed to the ones allowed.
 */
export interface ConnectorApp {
  server: string;
  html: string;
  csp: { connectDomains?: string[]; resourceDomains?: string[] };
  prefersBorder?: boolean;
}

export type ConnectorEvent =
  | { type: "log"; message: string }
  | { type: "result"; data: unknown }
  /** Follows the call's `result` when its tool has an app. */
  | { type: "app"; app: ConnectorApp }
  | {
      type: "error";
      message: string;
      logIds?: string[];
      /**
       * `not_found`: the service said the item asked for does not exist. `no_answer`: the call
       * reached the service and its answer never came, so it may have run.
       */
      reason?: "not_found" | "no_answer";
    };

export interface ConnectorCapabilities {
  discover: boolean;
  oauth: boolean;
  secretsBrokered: boolean;
  vetsToolEffects?: boolean;
}

export type ConnectorCatalogItem = ConnectionCatalogItem;

export interface ConnectorProvider {
  describe(): AdapterDescriptor<ConnectorCapabilities>;
  discoverTools(context: AdapterContext): Promise<ConnectorTool[]>;
  /** Resolve a lazy catalog call to its authoritative authorized tool before approval. */
  resolveCall?(
    call: ConnectorCall,
    context: AdapterContext,
  ): Promise<{ call: ConnectorCall; tool: ConnectorTool } | undefined>;
  execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent>;
  /**
   * The actions a batch call names (see ToolBatch) that this provider declares read-only. Read
   * only from a provider whose descriptor sets `vetsToolEffects`.
   */
  declaredReads?(
    call: ConnectorCall,
    actions: readonly string[],
    context: AdapterContext,
  ): Promise<ReadonlySet<string>>;
  /** Release run-scoped state (open sessions) of a run that ended for good on
   * this worker. A run that ended elsewhere is bounded by the provider itself. */
  endRun?(runId: string): void;
}
