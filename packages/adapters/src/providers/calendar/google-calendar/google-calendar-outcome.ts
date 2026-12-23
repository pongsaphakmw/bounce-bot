import type { DescribeOutcome } from "@rakazo/adapter-kit";
import { isValidTimeZone } from "@rakazo/contracts";
import * as z from "zod";
import { eventOutcomeTime } from "../../../calendar/outcome-time.js";

const Any = z.unknown().optional();
const Email = z.email();
/** The format the tool's own description asks for. An offset beside a zone could disagree with it. */
const EventTime = z.iso.datetime({ local: true }).regex(/\d$/);

// Strict: an argument not listed here may add a guest or change what kind of event this is.
const CreatedEvent = z.strictObject({
  summary: z.string(),
  startTime: EventTime,
  endTime: EventTime,
  timeZone: z.string().refine(isValidTimeZone).optional(),
  allDay: z.boolean().default(false),
  // An out-of-office event declines meetings; the other types are no plain event either.
  eventType: z.enum(["DEFAULT", "EVENT_TYPE_UNSPECIFIED"]).optional(),
  recurrenceData: z.array(z.string()).default([]),
  attendees: z
    .array(
      z.strictObject({
        email: Email,
        displayName: Any,
        optionalAttendee: Any,
        additionalGuests: z.literal(0).optional(),
      }),
    )
    .default([]),
  attendeeEmails: z.array(Email).default([]),
  calendarId: Any,
  location: Any,
  description: Any,
  notificationLevel: Any,
  addGoogleMeetUrl: Any,
  googleMeetUrl: Any,
  availability: Any,
  colorId: Any,
  guestPermissions: Any,
  overrideReminders: Any,
  useDefaultReminders: Any,
  visibility: Any,
});

export const createdEventOutcome: DescribeOutcome = (args) => {
  const { data: event } = CreatedEvent.safeParse(args);
  // Without a zone the calendar's own applies, which nothing here knows.
  if (!event || !(event.allDay || event.timeZone)) return undefined;
  const when = eventOutcomeTime({
    start: event.startTime,
    end: event.endTime,
    allDay: event.allDay,
    timeZone: event.timeZone ?? "",
  });
  const guests = new Set([...event.attendees.map(({ email }) => email), ...event.attendeeEmails]);
  return (
    when && {
      kind: "create_event",
      title: event.summary,
      when,
      ...(event.recurrenceData.length ? { repeats: true } : {}),
      ...(guests.size ? { guests: [...guests] } : {}),
    }
  );
};
