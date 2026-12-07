import { DAY_MS, validTimezoneOrUtc, wallTime } from "../primitives/time.js";

/** A calendar date as yyyy-mm-dd. Keys sort and compare as text. */
export type DayKey = string;

export const WEEK_DAYS = 7;
const MONTH_GRID_WEEKS = 6;

/** Day arithmetic runs on UTC midnights, which no clock change moves. */
function midnight(day: DayKey): number {
  return Date.parse(`${day}T00:00:00Z`);
}

/** The day key of a wall-clock reading, as wallTime returns it. */
export function dayOfWallTime(wall: number): DayKey {
  return new Date(wall).toISOString().slice(0, 10);
}

/** The day `instant` (epoch milliseconds) falls on in `timeZone`. With the current time it is today. */
export function dayKeyOf(instant: number, timeZone: string): DayKey {
  return dayOfWallTime(wallTime(instant, validTimezoneOrUtc(timeZone)));
}

export function addDays(day: DayKey, days: number): DayKey {
  return dayOfWallTime(midnight(day) + days * DAY_MS);
}

/** Days from `from` to `to`: negative when `to` is earlier. */
export function daysBetween(from: DayKey, to: DayKey): number {
  return (midnight(to) - midnight(from)) / DAY_MS;
}

export function compareDays(a: DayKey, b: DayKey): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function firstOfMonth(monthIndex: number): DayKey {
  const year = Math.floor(monthIndex / 12);
  const month = monthIndex - year * 12 + 1;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-01`;
}

/** The same day of the month `months` away, or that month's last day when it is shorter. */
export function addMonths(day: DayKey, months: number): DayKey {
  const monthIndex = Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1 + months;
  const first = firstOfMonth(monthIndex);
  const length = daysBetween(first, firstOfMonth(monthIndex + 1));
  const dayOfMonth = Math.min(Number(day.slice(8, 10)), length);
  return `${first.slice(0, 8)}${String(dayOfMonth).padStart(2, "0")}`;
}

/** `weekStart` is the first day of the week, 0 (Sunday) to 6. */
function startOfWeek(day: DayKey, weekStart: number): DayKey {
  const weekday = new Date(midnight(day)).getUTCDay();
  return addDays(day, -((((weekday - weekStart) % WEEK_DAYS) + WEEK_DAYS) % WEEK_DAYS));
}

export type MonthCell = { day: DayKey; inMonth: boolean };

export type MonthGrid = {
  /** The first visible day. */
  from: DayKey;
  /** The first day after the visible range: pass `from` and `to` to `calendar.events`. */
  to: DayKey;
  /** Six weeks of seven days, starting on `weekStart`. */
  weeks: MonthCell[][];
};

/** The six weeks that hold the month of `day`, so the grid never changes height. */
export function monthGrid(day: DayKey, weekStart = 0): MonthGrid {
  const month = day.slice(0, 7);
  const from = startOfWeek(`${month}-01`, weekStart);
  const weeks = Array.from({ length: MONTH_GRID_WEEKS }, (_, week) =>
    Array.from({ length: WEEK_DAYS }, (_, column) => {
      const cell = addDays(from, week * WEEK_DAYS + column);
      return { day: cell, inMonth: cell.startsWith(month) };
    }),
  );
  return { from, to: addDays(from, MONTH_GRID_WEEKS * WEEK_DAYS), weeks };
}

export type WeekRange = { from: DayKey; to: DayKey; days: DayKey[] };

/** The week of `day`. To step to the previous or next week, add or subtract 7 days. */
export function weekRange(day: DayKey, weekStart = 0): WeekRange {
  const from = startOfWeek(day, weekStart);
  return {
    from,
    to: addDays(from, WEEK_DAYS),
    days: Array.from({ length: WEEK_DAYS }, (_, column) => addDays(from, column)),
  };
}
