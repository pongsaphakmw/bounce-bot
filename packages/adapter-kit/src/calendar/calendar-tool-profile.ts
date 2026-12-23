import type { AppCalendarEvent, AppEventDraft } from "@rakazo/contracts";
import type { DescribeOutcome, WriteReadBack } from "../connectors.js";
import type { McpOwnerCallOutcome } from "./mcp-owner-call.js";

/** One tool call on the owner's server. The service supplies it; a profile never reaches the server itself. */
export type CalendarToolCall = (
  tool: string,
  args: Record<string, unknown>,
) => Promise<McpOwnerCallOutcome>;

/**
 * Why a profile could not answer: the server's own refusal, or how the call itself ended.
 * `failed` is a tool error that names no refusal the others cover, or an answer the profile
 * could not read.
 */
export type CalendarToolFailure =
  | {
      reason:
        | "not_found"
        | "forbidden"
        | "read_only"
        | "invalid"
        | "rate_limited"
        | "unsupported"
        | "failed";
    }
  | { reason: "transport"; outcome: Exclude<McpOwnerCallOutcome, { status: "ok" }> };

export type ProfileResult<T> = { ok: true; data: T } | { ok: false; failure: CalendarToolFailure };

/** An event as the server holds it, before the service cuts text to the contract's limits. */
export interface ProfileEvent {
  id: string;
  title: string;
  timing: AppCalendarEvent["timing"];
  location?: string;
  notes?: string;
  /** Set when this is one occurrence of a repeating event, which has an id of its own. */
  occurrence?: NonNullable<AppCalendarEvent["occurrence"]>;
}

/**
 * How one kind of MCP server's calendar tools map to the Calendar page's shapes. A profile holds
 * no state and makes no call of its own: it builds arguments, reads results and follows the
 * server's paging through `call`.
 */
export interface CalendarToolProfile {
  /** Stored on the server's row. Opaque: never sent to a client and never branched on. */
  readonly id: string;
  /** Whether a fresh tool list belongs to this kind of server. Strict: a near miss is a no. */
  matches(tools: readonly { name: string; inputSchema?: unknown }[]): boolean;
  /** The longest range one read accepts; the service splits a longer one. */
  readonly maxWindowDays?: number;
  /** How a bot's own calls of these tools are read back, by tool name. */
  readonly readBacks?: Readonly<Record<string, WriteReadBack>>;
  /** What a bot's own calls of these tools do, by tool name. */
  readonly outcomes?: Readonly<Record<string, DescribeOutcome>>;
  readonly supports: { recurrence: boolean; editOccurrence: boolean; removeSeries: boolean };
  /** A server may list only an id and a name; `listEvents` says whether a calendar is writable. */
  listCalendars(
    call: CalendarToolCall,
  ): Promise<ProfileResult<Array<{ calendarId: string; name: string }>>>;
  /** `truncated` when the profile stopped following the server's pages before the end. */
  listEvents(
    call: CalendarToolCall,
    query: { calendarId: string; from: string; to: string; timeZone: string },
  ): Promise<ProfileResult<{ events: ProfileEvent[]; truncated: boolean; writable?: boolean }>>;
  /** The key is advisory: a server that takes no client-chosen id cannot honour it. */
  createEvent(
    call: CalendarToolCall,
    query: { calendarId: string; event: AppEventDraft; idempotencyKey: string },
  ): Promise<ProfileResult<ProfileEvent>>;
  updateEvent(
    call: CalendarToolCall,
    query: { calendarId: string; eventId: string; changes: Partial<AppEventDraft> },
  ): Promise<ProfileResult<ProfileEvent>>;
  removeEvent(
    call: CalendarToolCall,
    query: { calendarId: string; eventId: string },
  ): Promise<ProfileResult<void>>;
}
