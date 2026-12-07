import type { AppCalendarEvent, AppEventDraft } from "@rakazo/contracts";
import type { DayKey } from "@rakazo/core";
import { addDays, daysBetween, wallClock, zonedDateTime } from "@rakazo/core";

/**
 * What the event form edits. Dates and times are read in the page's zone, and an all-day
 * event's `endDay` is its last day, which the wire sends as the day after.
 */
export type EventForm = {
  title: string;
  allDay: boolean;
  startDay: DayKey;
  startTime: string;
  endDay: DayKey;
  endTime: string;
  location: string;
  notes: string;
};

const MINUTE_MS = 60_000;
const HOUR_MINUTES = 60;

/** A wall-clock reading as plain milliseconds, for moving dates and times by a whole amount. */
function wallMs(day: DayKey, time: string): number {
  return Date.parse(`${day}T${time}:00Z`);
}

function fromWallMs(wall: number): { day: DayKey; time: string } {
  const iso = new Date(wall).toISOString();
  return { day: iso.slice(0, 10), time: iso.slice(11, 16) };
}

function minutesText(minutes: number): string {
  const hours = Math.floor(minutes / HOUR_MINUTES);
  return `${String(hours).padStart(2, "0")}:${String(minutes % HOUR_MINUTES).padStart(2, "0")}`;
}

/** A blank event of one hour from `minute` past midnight on `day`, or all day on `day`. */
export function newEventForm(day: DayKey, start: { allDay: true } | { minute: number }): EventForm {
  const minute = "minute" in start ? start.minute : 9 * HOUR_MINUTES;
  const begin = wallMs(day, minutesText(minute));
  const end = fromWallMs(begin + HOUR_MINUTES * MINUTE_MS);
  return {
    title: "",
    allDay: "allDay" in start,
    startDay: day,
    startTime: minutesText(minute),
    endDay: "allDay" in start ? day : end.day,
    endTime: end.time,
    location: "",
    notes: "",
  };
}

export function eventForm(event: AppCalendarEvent, zone: string): EventForm {
  const { timing } = event;
  const text = { title: event.title, location: event.location ?? "", notes: event.notes ?? "" };
  if (timing.allDay) {
    const last = timing.end > timing.start ? addDays(timing.end, -1) : timing.start;
    return { ...newEventForm(timing.start, { allDay: true }), ...text, endDay: last };
  }
  const start = wallClock(new Date(timing.start), zone);
  const end = wallClock(new Date(timing.end), zone);
  return {
    ...text,
    allDay: false,
    startDay: start.slice(0, 10),
    startTime: start.slice(11, 16),
    endDay: end.slice(0, 10),
    endTime: end.slice(11, 16),
  };
}

/** Moves the start and keeps the event as long as it was. */
export function moveStart(form: EventForm, startDay: DayKey, startTime: string): EventForm {
  if (!startDay || !startTime) return { ...form, startDay, startTime };
  const days = daysBetween(form.startDay, form.endDay);
  if (form.allDay || !form.endTime) {
    return { ...form, startDay, startTime, endDay: addDays(startDay, days) };
  }
  const length = wallMs(form.endDay, form.endTime) - wallMs(form.startDay, form.startTime);
  const end = fromWallMs(wallMs(startDay, startTime) + length);
  return { ...form, startDay, startTime, endDay: end.day, endTime: end.time };
}

/** The timing the form describes, or null while its end does not follow its start. */
export function formTiming(
  form: EventForm,
  zone: string,
  eventZone = zone,
): AppEventDraft["timing"] | null {
  if (form.allDay) {
    if (!form.startDay || !form.endDay || form.endDay < form.startDay) return null;
    return { allDay: true, start: form.startDay, end: addDays(form.endDay, 1) };
  }
  const start = zonedDateTime(`${form.startDay}T${form.startTime}`, zone);
  const end = zonedDateTime(`${form.endDay}T${form.endTime}`, zone);
  if (!start || !end || end <= start) return null;
  return {
    allDay: false,
    start: start.toISOString(),
    end: end.toISOString(),
    timeZone: eventZone,
  };
}

export function eventDraft(form: EventForm, timing: AppEventDraft["timing"]): AppEventDraft {
  return {
    title: form.title.trim(),
    timing,
    ...(form.location.trim() ? { location: form.location } : {}),
    ...(form.notes.trim() ? { notes: form.notes } : {}),
  };
}

/**
 * Only what the form changed since it opened. Comparing against the opened form, not the
 * event, keeps a time the form shows to the minute from counting as a change.
 */
export function eventChanges(
  opened: EventForm,
  form: EventForm,
  timing: AppEventDraft["timing"],
): Partial<AppEventDraft> {
  const timingChanged =
    form.allDay !== opened.allDay ||
    form.startDay !== opened.startDay ||
    form.endDay !== opened.endDay ||
    (!form.allDay && (form.startTime !== opened.startTime || form.endTime !== opened.endTime));
  return {
    ...(form.title !== opened.title ? { title: form.title.trim() } : {}),
    ...(timingChanged ? { timing } : {}),
    ...(form.location !== opened.location ? { location: form.location } : {}),
    ...(form.notes !== opened.notes ? { notes: form.notes } : {}),
  };
}
