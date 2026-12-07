import type { AppCalendarEvent } from "@rakazo/contracts";
import { addDays, ClientError, compareDays, daysBetween, zonedDateTime } from "@rakazo/core";

type EventTiming = AppCalendarEvent["timing"];

/** The days asked for, and the instants they start and end at in the reader's zone. */
export type CalendarWindow = { from: string; to: string; start: Date; end: Date };

export function calendarWindow(input: { from: string; to: string; timeZone: string }) {
  const start = zonedDateTime(input.from, input.timeZone);
  const end = zonedDateTime(input.to, input.timeZone);
  if (!start || !end) throw new ClientError("BAD_REQUEST", "Choose a valid range of days.");
  return { from: input.from, to: input.to, start, end } satisfies CalendarWindow;
}

/** A timed event that overlaps the window's instants, or an all-day event on one of its days. */
export function inCalendarWindow(timing: EventTiming, window: CalendarWindow): boolean {
  if (timing.allDay) return timing.start < window.to && timing.end > window.from;
  return (
    Date.parse(timing.start) < window.end.getTime() &&
    Date.parse(timing.end) > window.start.getTime()
  );
}

/** The window in runs of at most `maxDays` of the reader's days, for a server that reads no more at once. */
export function splitCalendarWindow(
  window: CalendarWindow,
  timeZone: string,
  maxDays: number | undefined,
): CalendarWindow[] {
  const days = Math.max(1, Math.floor(maxDays ?? Number.POSITIVE_INFINITY));
  if (daysBetween(window.from, window.to) <= days) return [window];
  const parts: CalendarWindow[] = [];
  for (let from = window.from; from < window.to; ) {
    const next = addDays(from, days);
    const to = compareDays(next, window.to) < 0 ? next : window.to;
    parts.push(calendarWindow({ from, to, timeZone }));
    from = to;
  }
  return parts;
}
