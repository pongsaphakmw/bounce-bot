import type { ProfileEvent } from "@rakazo/adapter-kit";
import type { AppEventDraft } from "@rakazo/contracts";
import { AppCalendarEvent, isValidTimeZone } from "@rakazo/contracts";
import { addDays, wallClock, zonedDateTime } from "@rakazo/core";
import * as z from "zod";
import { plainTextFromHtml } from "./description-text.js";
import type { WireEvent } from "./google-calendar-results.js";

const Day = z.iso.date();
const LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}T/;

/** The zones an event is read in, tried in order: its own, then the calendar's, then the caller's. */
export interface EventZones {
  calendar?: string | undefined;
  fallback: string;
}

function firstZone(candidates: Array<string | undefined>): string | undefined {
  return candidates.find((zone) => zone !== undefined && isValidTimeZone(zone));
}

/** An instant written as the zone's offset shows it, such as `2026-12-01T10:00:00+07:00`. */
function formatInstant(instant: Date, zone: string): string {
  const wall = wallClock(instant, zone);
  const seconds = Math.floor(instant.getTime() / 1000) * 1000;
  const minutes = Math.round((Date.parse(`${wall}Z`) - seconds) / 60_000);
  const offset = Math.abs(minutes);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${wall}${minutes < 0 ? "-" : "+"}${pad(Math.floor(offset / 60))}:${pad(offset % 60)}`;
}

/**
 * A server's date-time as an instant in `zone`. One that carries an offset is taken as written;
 * one without is read as that zone's wall clock. Undefined when it is not a date-time.
 */
function instantIn(value: string, zone: string): string | undefined {
  if (!LOCAL_DATE_TIME.test(value)) return undefined;
  const instant = zonedDateTime(value, zone);
  return instant && Number.isFinite(instant.getTime()) ? formatInstant(instant, zone) : undefined;
}

function timingOf(wire: WireEvent, zones: EventZones): ProfileEvent["timing"] | undefined {
  const { start, end } = wire;
  if (start.dateTime) {
    if (end?.date) return undefined;
    const zone =
      firstZone([start.timeZone, end?.timeZone, zones.calendar, zones.fallback]) ?? "UTC";
    const from = instantIn(start.dateTime, zone);
    const to = end?.dateTime ? instantIn(end.dateTime, zone) : from;
    return from && to ? { allDay: false, start: from, end: to, timeZone: zone } : undefined;
  }
  if (!start.date || end?.dateTime || !Day.safeParse(start.date).success) return undefined;
  return { allDay: true, start: start.date, end: end?.date ?? addDays(start.date, 1) };
}

/**
 * Set for anything that belongs to a series, so the page never treats it as a single event it can
 * change: an instance, and also the series itself when the list returns it unexpanded. An
 * instance that names no original start is placed at its own start.
 */
function occurrenceOf(wire: WireEvent, timing: ProfileEvent["timing"]): ProfileEvent["occurrence"] {
  const { recurringEventId, originalStartTime } = wire;
  const seriesId = recurringEventId ?? (wire.recurrence?.length ? wire.id : undefined);
  if (!seriesId) return undefined;
  const zone = timing.allDay ? undefined : timing.timeZone;
  const original = originalStartTime?.dateTime
    ? zone && instantIn(originalStartTime.dateTime, firstZone([originalStartTime.timeZone]) ?? zone)
    : originalStartTime?.date;
  const occurrence = AppCalendarEvent.shape.occurrence.safeParse({
    seriesId,
    start: (recurringEventId && original) || timing.start,
  });
  return occurrence.success ? occurrence.data : undefined;
}

/**
 * An event as the page shows it, or undefined for one it cannot: cancelled, or with no start it
 * can place. Descriptions become plain text; the service cuts text to the contract's limits.
 */
export function toProfileEvent(wire: WireEvent, zones: EventZones): ProfileEvent | undefined {
  if (wire.status === "cancelled") return undefined;
  const timing = timingOf(wire, zones);
  if (!timing || !AppCalendarEvent.shape.timing.safeParse(timing).success) return undefined;
  const event: ProfileEvent = { id: wire.id, title: wire.summary ?? "", timing };
  if (wire.location) event.location = wire.location;
  const notes = wire.description ? plainTextFromHtml(wire.description) : "";
  if (notes) event.notes = notes;
  const occurrence = occurrenceOf(wire, timing);
  if (occurrence) event.occurrence = occurrence;
  return event;
}

/**
 * The time arguments of a create or update. The tools take local time with no offset beside a
 * top-level zone; an all-day event is midnight timestamps with `allDay`, the end the day after
 * the last day, which is what the draft's exclusive end already is.
 */
export function timeArguments(timing: AppEventDraft["timing"]) {
  if (timing.allDay) {
    return {
      startTime: `${timing.start}T00:00:00`,
      endTime: `${timing.end}T00:00:00`,
      allDay: true,
    };
  }
  return {
    startTime: wallClock(new Date(timing.start), timing.timeZone),
    endTime: wallClock(new Date(timing.end), timing.timeZone),
    timeZone: timing.timeZone,
    allDay: false,
  };
}
