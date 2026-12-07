import type { DayKey } from "./calendar-days.js";
import type { CalendarLayoutEvent, PlacedEvent } from "./calendar-placement.js";
import { compareByKey } from "./calendar-placement.js";

const MINUTE_MS = 60_000;
const DAY_MINUTES = 24 * 60;

export type TimeBlock<T extends CalendarLayoutEvent> = {
  event: T;
  /** Minutes from midnight on the display zone's wall clock, `start` before `end`, both within 0 to 1440. */
  start: number;
  end: number;
  /** Events that overlap share the width: this block is column `column` of `columns`. */
  column: number;
  columns: number;
};

/**
 * Blocks for the timed events inside `day`. Each is at least `minDuration` minutes (above 0) tall,
 * lifted when needed so it still ends by midnight, and overlaps are judged on those visible
 * extents. Minutes follow the wall clock, so on a day the clocks change a block can sit an hour
 * off the event's real duration.
 */
export function dayTimeBlocks<T extends CalendarLayoutEvent>(
  placed: readonly PlacedEvent<T>[],
  day: DayKey,
  minDuration: number,
): TimeBlock<T>[] {
  const midnight = Date.parse(`${day}T00:00:00Z`);
  const minutes = (wall: number) =>
    Math.min(DAY_MINUTES, Math.max(0, (wall - midnight) / MINUTE_MS));
  const sorted = placed
    .filter((item) => !item.allDayRow && item.first === day)
    .map((item) => {
      const start = Math.min(minutes(item.startWall), DAY_MINUTES - minDuration);
      const end = Math.max(minutes(item.endWall), start + minDuration);
      return { event: item.event, key: item.key, start, end };
    })
    .sort((a, b) => a.start - b.start || b.end - a.end || compareByKey(a, b));

  const blocks: TimeBlock<T>[] = [];
  let group: TimeBlock<T>[] = [];
  let columnEnds: number[] = [];
  let groupEnd = Number.NEGATIVE_INFINITY;
  const closeGroup = () => {
    for (const block of group) block.columns = columnEnds.length;
    blocks.push(...group);
    group = [];
    columnEnds = [];
    groupEnd = Number.NEGATIVE_INFINITY;
  };
  for (const { event, start, end } of sorted) {
    if (start >= groupEnd) closeGroup();
    let column = columnEnds.findIndex((columnEnd) => columnEnd <= start);
    if (column === -1) column = columnEnds.length;
    columnEnds[column] = end;
    groupEnd = Math.max(groupEnd, end);
    group.push({ event, start, end, column, columns: 0 });
  }
  closeGroup();
  return blocks;
}
