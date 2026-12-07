import * as z from "zod";
import { TimeZoneSchema } from "../account/preferences.js";

export const Instant = z.iso.datetime({ offset: true });
export const Day = z.iso.date();

/**
 * When an event happens. A timed event is two instants read in its own zone. An all-day event is
 * dates with an exclusive end and no zone, so it stays on the same days for every viewer.
 */
export const EventTiming = z.discriminatedUnion("allDay", [
  z.strictObject({
    allDay: z.literal(false),
    start: Instant,
    end: Instant,
    timeZone: TimeZoneSchema,
  }),
  z.strictObject({ allDay: z.literal(true), start: Day, end: Day }),
]);

/** What a person may save. Events read from a connector are not held to this. */
export const EventTimingInput = EventTiming.refine(
  ({ allDay, start, end }) => (allDay ? start < end : Date.parse(start) < Date.parse(end)),
  "The end must follow the start. All-day end dates are exclusive.",
);
