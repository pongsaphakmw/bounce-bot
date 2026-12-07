import type { DayKey } from "./calendar-days.js";
import { addDays, compareDays, daysBetween, WEEK_DAYS } from "./calendar-days.js";
import type { CalendarLayoutEvent, PlacedEvent } from "./calendar-placement.js";
import { compareByKey } from "./calendar-placement.js";

export type LaneSegment<T extends CalendarLayoutEvent> = {
  event: T;
  /** Columns within the week, 0 to 6, both included. */
  startColumn: number;
  endColumn: number;
  continuesBefore: boolean;
  continuesAfter: boolean;
  lane: number;
};

export type WeekLanes<T extends CalendarLayoutEvent> = {
  segments: LaneSegment<T>[];
  laneCount: number;
};

/**
 * The multi-day area of the week starting on `weekFirst`: each event in it, clipped to the week,
 * on the first lane that is free for its columns. Earlier starts come first, then longer events.
 */
export function weekLanes<T extends CalendarLayoutEvent>(
  placed: readonly PlacedEvent<T>[],
  weekFirst: DayKey,
): WeekLanes<T> {
  const weekLast = addDays(weekFirst, WEEK_DAYS - 1);
  const inWeek = placed
    .filter((item) => item.allDayRow && item.first <= weekLast && item.last >= weekFirst)
    .sort(
      (a, b) =>
        compareDays(a.first, b.first) ||
        daysBetween(b.first, b.last) - daysBetween(a.first, a.last) ||
        compareByKey(a, b),
    );
  const laneEnds: number[] = [];
  const segments = inWeek.map((item) => {
    const startColumn = Math.max(0, daysBetween(weekFirst, item.first));
    const endColumn = Math.min(WEEK_DAYS - 1, daysBetween(weekFirst, item.last));
    let lane = laneEnds.findIndex((end) => end < startColumn);
    if (lane === -1) lane = laneEnds.length;
    laneEnds[lane] = endColumn;
    return {
      event: item.event,
      startColumn,
      endColumn,
      continuesBefore: item.first < weekFirst,
      continuesAfter: item.last > weekLast,
      lane,
    };
  });
  return { segments, laneCount: laneEnds.length };
}
