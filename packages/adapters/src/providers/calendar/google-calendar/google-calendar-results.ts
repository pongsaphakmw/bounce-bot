import type {
  CalendarToolFailure,
  McpOwnerCallOutcome,
  McpToolResult,
  ProfileResult,
} from "@rakazo/adapter-kit";
import * as z from "zod";

/** A field the profile can do without: anything but a string reads as absent. */
const optionalText = z
  .string()
  .nullish()
  .catch(undefined)
  .transform((value) => value ?? undefined);

const WireTime = z.object({
  date: optionalText,
  dateTime: optionalText,
  timeZone: optionalText,
});

/** One event as the server's output schema describes it, cut down to what the page shows. */
export const WireEvent = z.object({
  id: z.string().min(1),
  status: optionalText,
  summary: optionalText,
  description: optionalText,
  location: optionalText,
  start: WireTime,
  end: WireTime.optional().catch(undefined),
  recurringEventId: optionalText,
  originalStartTime: WireTime.optional().catch(undefined),
  /** The rules of a series, present on the series itself when the list does not expand it. */
  recurrence: z.array(z.unknown()).optional().catch(undefined),
});
export type WireEvent = z.infer<typeof WireEvent>;

/** A server that omits empty arrays sends no `events`; each event is read on its own. */
export const EventsPage = z.object({
  events: z.array(z.unknown()).catch([]),
  nextPageToken: optionalText,
  accessRole: optionalText,
  timeZone: optionalText,
});

const WireCalendar = z.object({ id: z.string().min(1), summary: optionalText });
export type WireCalendar = z.infer<typeof WireCalendar>;

export const CalendarsPage = z.object({
  calendars: z.array(z.unknown()).catch([]),
  nextPageToken: optionalText,
});

export function readCalendar(value: unknown): WireCalendar | undefined {
  const parsed = WireCalendar.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function readEvent(value: unknown): WireEvent | undefined {
  const parsed = WireEvent.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** What a result carries, most trusted first: `structuredContent`, then JSON in text blocks. */
function* payloads(result: McpToolResult): Generator<unknown> {
  if (isRecord(result.structuredContent)) yield result.structuredContent;
  if (!Array.isArray(result.content)) return;
  for (const block of result.content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      const parsed = parseJson(block.text);
      if (parsed !== undefined) yield parsed;
    }
  }
}

/** The first payload the schema accepts, or undefined when the result holds none. */
export function readResult<T>(result: McpToolResult, schema: z.ZodType<T>): T | undefined {
  for (const payload of payloads(result)) {
    const parsed = schema.safeParse(payload);
    if (parsed.success) return parsed.data;
  }
  return undefined;
}

type RefusalReason = "not_found" | "forbidden" | "invalid" | "rate_limited";

const REASON_BY_STATUS: Record<string, RefusalReason> = {
  INVALID_ARGUMENT: "invalid",
  NOT_FOUND: "not_found",
  PERMISSION_DENIED: "forbidden",
  RESOURCE_EXHAUSTED: "rate_limited",
};

const REASON_BY_CODE: Record<number, RefusalReason> = {
  400: "invalid",
  403: "forbidden",
  404: "not_found",
  429: "rate_limited",
};

function refusalIn(payload: unknown): RefusalReason | undefined {
  const error = isRecord(payload) && isRecord(payload.error) ? payload.error : payload;
  if (!isRecord(error)) return undefined;
  const { status, code } = error;
  if (typeof status === "string" && Object.hasOwn(REASON_BY_STATUS, status)) {
    return REASON_BY_STATUS[status];
  }
  if (typeof code === "number" && Object.hasOwn(REASON_BY_CODE, code)) return REASON_BY_CODE[code];
  return undefined;
}

/**
 * Why a tool answered with an error. Only a status or code field in structured or JSON content
 * counts: the wording of the message is never read, and anything else is a plain failure.
 */
export function toolErrorFailure(result: McpToolResult): CalendarToolFailure {
  for (const payload of payloads(result)) {
    const reason = refusalIn(payload);
    if (reason) return { reason };
  }
  return { reason: "failed" };
}

/** The result of a call that reached the server and did not report an error, or why not. */
export function answeredResult(outcome: McpOwnerCallOutcome): ProfileResult<McpToolResult> {
  if (outcome.status !== "ok") return { ok: false, failure: { reason: "transport", outcome } };
  if (outcome.result.isError) return { ok: false, failure: toolErrorFailure(outcome.result) };
  return { ok: true, data: outcome.result };
}
