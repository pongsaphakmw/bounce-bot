import type { McpToolResult, WriteReadBack } from "@rakazo/adapter-kit";
import { isRecord, zonedDateTime } from "@rakazo/core";
import { toProfileEvent } from "./google-calendar-events.js";
import {
  answeredResult,
  EventsPage,
  readEvent,
  readResult,
  WireEvent,
} from "./google-calendar-results.js";

/** The server's own largest page. */
const PAGE_SIZE = 250;

/** The connector hands on the server's own result. */
function toolAnswer(answer: unknown) {
  const { content, structuredContent, isError } = isRecord(answer) ? answer : {};
  const result: McpToolResult = {
    content: Array.isArray(content) ? content : [],
    ...(isRecord(structuredContent) && { structuredContent }),
    isError: isError === true,
  };
  return answeredResult({ status: "ok", result });
}

function eventIn(result: unknown): WireEvent | undefined {
  const answered = toolAnswer(result);
  return answered.ok ? readResult(answered.data, WireEvent) : undefined;
}

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

/** The calendar the write named, or none for the server's default, so the read looks there too. */
const calendarOf = ({ calendarId }: Record<string, unknown>) =>
  text(calendarId) ? { calendarId } : {};

/** Only an event with one start can be told apart by it. */
function singleEvent(write: Record<string, unknown>) {
  const title = text(write.summary);
  const start = text(write.startTime);
  const end = text(write.endTime);
  const repeats = Array.isArray(write.recurrenceData) && write.recurrenceData.length > 0;
  return title && start && end && start !== end && !repeats
    ? { title, start, end, timeZone: text(write.timeZone), allDay: write.allDay === true }
    : undefined;
}

/** The id the server gave is the event's own key, so an event it does not have is not there. */
export const createdEventReadBack: WriteReadBack = {
  tool: "get_event",
  args(write, answer) {
    const event = eventIn(answer);
    return event && { eventId: event.id, ...calendarOf(write) };
  },
  there(read, _write, answer) {
    const answered = toolAnswer(read);
    if (!answered.ok) return answered.failure.reason === "not_found" ? false : undefined;
    const event = readResult(answered.data, WireEvent);
    if (!event || event.id !== eventIn(answer)?.id) return undefined;
    // A deleted event keeps its id.
    return event.status !== "cancelled";
  },
  lost: {
    tool: "list_events",
    args(write) {
      const event = singleEvent(write);
      return (
        event && {
          ...calendarOf(write),
          startTime: event.start,
          endTime: event.end,
          ...(event.timeZone ? { timeZone: event.timeZone } : {}),
          pageSize: PAGE_SIZE,
        }
      );
    },
    matches(read, write) {
      const wanted = singleEvent(write);
      const answered = toolAnswer(read);
      const page = answered.ok ? readResult(answered.data, EventsPage) : undefined;
      const fallback = wanted?.timeZone ?? page?.timeZone;
      if (!wanted || !page || page.nextPageToken || !fallback) return undefined;
      const start = wanted.allDay
        ? wanted.start.slice(0, 10)
        : zonedDateTime(wanted.start, fallback)?.getTime();
      let count = 0;
      for (const item of page.events) {
        const wire = readEvent(item);
        if (wire?.status === "cancelled") continue;
        const event = wire && toProfileEvent(wire, { calendar: page.timeZone, fallback });
        if (!event) return undefined;
        const { timing } = event;
        const at = timing.allDay ? timing.start : Date.parse(timing.start);
        if (event.title === wanted.title && at === start) count += 1;
      }
      return count;
    },
  },
};
