import type { AppCalendarEvent } from "@rakazo/contracts";
import { validTimezoneOrUtc, wallTime } from "../primitives/time.js";
import type { DayKey } from "./calendar-days.js";
import { dayOfWallTime } from "./calendar-days.js";

/** What layout needs of an event: an AppCalendarEvent fits as it is. */
export type CalendarLayoutEvent = Pick<AppCalendarEvent, "timing">;

/** Tells one event or occurrence from another across calendars: the `keyOf` for an AppCalendarEvent. */
export function calendarEventKey({ ref }: Pick<AppCalendarEvent, "ref">): string {
  const calendar =
    ref.calendar.source === "own" ? ["own"] : [ref.calendar.connectorId, ref.calendar.calendarId];
  return JSON.stringify([...calendar, ref.eventId, ref.occurrenceStart ?? null]);
}

export type PlacedEvent<T extends CalendarLayoutEvent> = {
  event: T;
  key: string;
  /** Wall-clock readings in the display zone, as wallTime returns them. An all-day event's dates read as midnights. */
  startWall: number;
  endWall: number;
  first: DayKey;
  /** The first day again for a zero-length or inverted event. */
  last: DayKey;
  /** Belongs in the multi-day area: an all-day event, or a timed event that spans more than one day. */
  allDayRow: boolean;
};

export function compareByKey(a: { key: string }, b: { key: string }): number {
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/**
 * Reads every event once in the display zone. The layout functions take the result, so a screen
 * does this once per events or zone change. An all-day event keeps its dates in every zone.
 * `keyOf` gives each event a unique key: layouts break ties on it, so their order does not depend
 * on the order the events arrive in.
 */
export function placeCalendarEvents<T extends CalendarLayoutEvent>(
  events: readonly T[],
  timeZone: string,
  keyOf: (event: T) => string,
): PlacedEvent<T>[] {
  const zone = validTimezoneOrUtc(timeZone);
  return events.map((event) => {
    const { timing } = event;
    let startWall: number;
    let endWall: number;
    if (timing.allDay) {
      startWall = Date.parse(`${timing.start}T00:00:00Z`);
      endWall = Date.parse(`${timing.end}T00:00:00Z`);
    } else {
      const start = Date.parse(timing.start);
      const end = Date.parse(timing.end);
      startWall = wallTime(start, zone);
      // Read the last moment the event holds, so one that ends at midnight leaves the next day.
      endWall = end > start ? wallTime(end - 1, zone) + 1 : startWall;
    }
    const first = dayOfWallTime(startWall);
    const last = endWall > startWall ? dayOfWallTime(endWall - 1) : first;
    return {
      event,
      key: keyOf(event),
      startWall,
      endWall,
      first,
      last,
      allDayRow: timing.allDay || last !== first,
    };
  });
}

/** The events drawn inside `day` rather than in the multi-day area, in start order. */
export function timedEventsOn<T extends CalendarLayoutEvent>(
  placed: readonly PlacedEvent<T>[],
  day: DayKey,
): T[] {
  return placed
    .filter((item) => !item.allDayRow && item.first === day)
    .sort((a, b) => a.startWall - b.startWall || compareByKey(a, b))
    .map((item) => item.event);
}
