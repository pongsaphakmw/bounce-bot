import type { AppCalendarEvent } from "@rakazo/contracts";
import type { DayKey } from "@rakazo/core";
import { addDays, sameTimeZone, wallClock } from "@rakazo/core";

/** Day keys are dates, so they are formatted at UTC midnight and never slip a day. */
const dayDate = (day: DayKey) => new Date(`${day}T00:00:00Z`);

export function monthTitle(locale: string, day: DayKey): string {
  return new Intl.DateTimeFormat(locale, {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(dayDate(day));
}

/** `to` is the first day after the week. */
export function weekTitle(locale: string, from: DayKey, to: DayKey): string {
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).formatRange(dayDate(from), dayDate(addDays(to, -1)));
}

export function weekdayShort(locale: string, day: DayKey): string {
  return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(
    dayDate(day),
  );
}

/** "Monday, December 7", for names a screen reader announces. */
export function dayLong(locale: string, day: DayKey): string {
  return new Intl.DateTimeFormat(locale, {
    weekday: "long",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  }).format(dayDate(day));
}

export function dayOfMonth(day: DayKey): number {
  return Number(day.slice(8, 10));
}

export function timeOfDay(locale: string, instant: string, zone: string): string {
  return new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
    timeZone: zone,
  }).format(new Date(instant));
}

export function hourLabel(locale: string, hour: number): string {
  return new Intl.DateTimeFormat(locale, { hour: "numeric", timeZone: "UTC" }).format(
    Date.UTC(2000, 0, 1, hour),
  );
}

/** Minutes past midnight that `instant` reads in `zone`. */
export function minutesIntoDay(instant: number, zone: string): number {
  const clock = wallClock(new Date(instant), zone);
  return Number(clock.slice(11, 13)) * 60 + Number(clock.slice(14, 16));
}

/** When an event happens, read in `zone`; an all-day event's last day is the one before its end. */
export function eventWhen(
  locale: string,
  timing: AppCalendarEvent["timing"],
  zone: string,
  withZoneName = false,
): string {
  if (timing.allDay) {
    const last = timing.end > timing.start ? addDays(timing.end, -1) : timing.start;
    const format = new Intl.DateTimeFormat(locale, {
      weekday: "short",
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    });
    return last === timing.start
      ? format.format(dayDate(timing.start))
      : format.formatRange(dayDate(timing.start), dayDate(last));
  }
  const format = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: zone,
    ...(withZoneName ? { timeZoneName: "short" as const } : {}),
  });
  const start = Date.parse(timing.start);
  const end = Date.parse(timing.end);
  return end > start ? format.formatRange(start, end) : format.format(start);
}

/** The event's own zone, when it is not the one the page shows times in. */
export function eventOwnZone(timing: AppCalendarEvent["timing"], zone: string): string | null {
  return timing.allDay || sameTimeZone(timing.timeZone, zone) ? null : timing.timeZone;
}
