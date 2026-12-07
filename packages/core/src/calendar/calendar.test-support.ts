import type { AppCalendarEvent } from "@rakazo/contracts";
import { calendarEventKey, placeCalendarEvents } from "./calendar-placement.js";

type TestEvent = Pick<AppCalendarEvent, "ref" | "timing">;

export function timedEvent(id: string, start: string, end: string): TestEvent {
  return {
    ref: { calendar: { source: "own" }, eventId: id },
    timing: { allDay: false, start, end, timeZone: "UTC" },
  };
}

/** `end` is the first day after the event, as in the contract. */
export function allDayEvent(id: string, start: string, end: string): TestEvent {
  return {
    ref: { calendar: { source: "own" }, eventId: id },
    timing: { allDay: true, start, end },
  };
}

export function placeEvents(events: readonly TestEvent[], timeZone: string) {
  return placeCalendarEvents(events, timeZone, calendarEventKey);
}

export function eventIds(events: readonly TestEvent[]): string[] {
  return events.map(({ ref }) => ref.eventId);
}
