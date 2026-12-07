import type { DayKey } from "./calendar-days.js";
import { addDays, compareDays, daysBetween } from "./calendar-days.js";
import type { CalendarLayoutEvent, PlacedEvent } from "./calendar-placement.js";
import { compareByKey } from "./calendar-placement.js";

export type AgendaItem<T extends CalendarLayoutEvent> = {
  event: T;
  /** The event began on an earlier day or ends on a later one than this group's day. */
  continuesBefore: boolean;
  continuesAfter: boolean;
};

export type AgendaGroup<T extends CalendarLayoutEvent> = { day: DayKey; items: AgendaItem<T>[] };

/**
 * The days from `from` up to but not including `to` that hold events, in day order. An event
 * appears under each day it occupies in the range. Within a day all-day events come first, then
 * events by start, so one already under way leads.
 */
export function agendaGroups<T extends CalendarLayoutEvent>(
  placed: readonly PlacedEvent<T>[],
  from: DayKey,
  to: DayKey,
): AgendaGroup<T>[] {
  const lastDay = addDays(to, -1);
  const byDay = new Map<DayKey, PlacedEvent<T>[]>();
  for (const item of placed) {
    const start = item.first < from ? from : item.first;
    const end = compareDays(item.last, lastDay) > 0 ? lastDay : item.last;
    for (let offset = 0, days = daysBetween(start, end); offset <= days; offset++) {
      const day = addDays(start, offset);
      const items = byDay.get(day);
      if (items) items.push(item);
      else byDay.set(day, [item]);
    }
  }
  return [...byDay.keys()].sort(compareDays).map((day) => {
    const allDay = (item: PlacedEvent<T>) => (item.event.timing.allDay ? 0 : 1);
    const items = (byDay.get(day) ?? [])
      .sort((a, b) => allDay(a) - allDay(b) || a.startWall - b.startWall || compareByKey(a, b))
      .map((item) => ({
        event: item.event,
        continuesBefore: item.first < day,
        continuesAfter: item.last > day,
      }));
    return { day, items };
  });
}
