import * as z from "zod";
import { TimeZoneSchema } from "../account/preferences.js";
import { Id } from "../ids.js";
import { Day, EventTiming, EventTimingInput, Instant } from "./calendar-time.js";

const key = z.string().min(1).max(512);
const name = z.string().max(512);

export const CALENDAR_EVENTS_MAX_DAYS = 42;
export const CALENDAR_EVENTS_MAX_CALENDARS = 50;
export const CALENDAR_TITLE_MAX_LENGTH = 300;
export const CALENDAR_LOCATION_MAX_LENGTH = 500;
/** Plain text. Whatever markup a connector sends is stripped before it reaches a client. */
export const CALENDAR_NOTES_MAX_LENGTH = 8_000;

const MS_PER_DAY = 86_400_000;

/** The calendar an event lives in: this account's own, or one a connector serves. */
export const AppCalendarRef = z.discriminatedUnion("source", [
  z.strictObject({ source: z.literal("own") }),
  z.strictObject({ source: z.literal("connector"), connectorId: Id, calendarId: key }),
]);
export type AppCalendarRef = z.infer<typeof AppCalendarRef>;

const OccurrenceStart = z.union([Instant, Day]);

export const AppEventRef = z.strictObject({
  calendar: AppCalendarRef,
  eventId: key,
  occurrenceStart: OccurrenceStart.optional(),
});
export type AppEventRef = z.infer<typeof AppEventRef>;

export const AppCalendarSummary = z.object({
  ref: AppCalendarRef,
  /** Empty for the account's own calendar, which each client labels itself. */
  name,
  /** `null` until a read of the calendar's events says whether this account may write to it. */
  writable: z.boolean().nullable(),
  defaultVisible: z.boolean(),
  supports: z.object({
    recurrence: z.boolean(),
    editOccurrence: z.boolean(),
    removeSeries: z.boolean(),
  }),
});
export type AppCalendarSummary = z.infer<typeof AppCalendarSummary>;

export const CALENDAR_SOURCE_STATUSES = ["ok", "needs_sign_in", "not_working", "checking"] as const;
const SourceStatus = z.enum(CALENDAR_SOURCE_STATUSES);
export type CalendarSourceStatus = z.infer<typeof SourceStatus>;

/** Where calendars come from: this account itself, or one connector. Only a connector has a status. */
export const AppCalendarSource = z.discriminatedUnion("source", [
  z.object({ source: z.literal("own"), calendars: z.array(AppCalendarSummary).max(1) }),
  z.object({
    source: z.literal("connector"),
    connectorId: Id,
    name,
    status: SourceStatus,
    calendars: z.array(AppCalendarSummary).max(200),
  }),
]);
export type AppCalendarSource = z.infer<typeof AppCalendarSource>;

/** An event as read. Its end need not follow its start, as a connector may hold such an event; text over these limits must be cut before it is returned. */
export const AppCalendarEvent = z.object({
  ref: AppEventRef,
  title: z.string().max(CALENDAR_TITLE_MAX_LENGTH),
  timing: EventTiming,
  location: z.string().max(CALENDAR_LOCATION_MAX_LENGTH).optional(),
  notes: z.string().max(CALENDAR_NOTES_MAX_LENGTH).optional(),
  /** Set when this is one occurrence of a series. */
  occurrence: z.object({ seriesId: key, start: OccurrenceStart }).optional(),
  editable: z.boolean(),
});
export type AppCalendarEvent = z.infer<typeof AppCalendarEvent>;

export const AppEventDraft = z.strictObject({
  title: z.string().trim().min(1).max(CALENDAR_TITLE_MAX_LENGTH),
  timing: EventTimingInput,
  location: z.string().max(CALENDAR_LOCATION_MAX_LENGTH).optional(),
  notes: z.string().max(CALENDAR_NOTES_MAX_LENGTH).optional(),
});
export type AppEventDraft = z.infer<typeof AppEventDraft>;

const scope = z.enum(["this", "series"]);

export const CalendarSourcesInput = z.object({ refresh: z.boolean().optional() });
export const CalendarSourcesOutput = z.object({ sources: z.array(AppCalendarSource) });
export type CalendarSourcesOutput = z.infer<typeof CalendarSourcesOutput>;

export const CalendarEventsInput = z
  .object({
    from: Day,
    /** The first day after the range. */
    to: Day,
    timeZone: TimeZoneSchema,
    calendars: z.array(AppCalendarRef).max(CALENDAR_EVENTS_MAX_CALENDARS).optional(),
  })
  .refine(({ from, to }) => {
    const days = (Date.parse(to) - Date.parse(from)) / MS_PER_DAY;
    return days > 0 && days <= CALENDAR_EVENTS_MAX_DAYS;
  }, `Choose a range of 1 to ${CALENDAR_EVENTS_MAX_DAYS} days.`);
export type CalendarEventsInput = z.infer<typeof CalendarEventsInput>;

export const CalendarEventsOutput = z.object({
  events: z.array(AppCalendarEvent),
  sources: z
    .array(
      z.object({
        connectorId: Id,
        status: SourceStatus,
        truncated: z.boolean(),
        /** What the read learned about each calendar it covered. */
        calendars: z.array(z.object({ calendarId: key, writable: z.boolean() })).max(200),
      }),
    )
    .max(50),
});
export type CalendarEventsOutput = z.infer<typeof CalendarEventsOutput>;

export const CreateCalendarEventInput = z.object({
  calendar: AppCalendarRef,
  event: AppEventDraft,
  clientNonce: z.string().min(1).max(200),
});
export type CreateCalendarEventInput = z.infer<typeof CreateCalendarEventInput>;

export const UpdateCalendarEventInput = z.object({
  ref: AppEventRef,
  scope,
  /** Only the fields that changed; an empty location or notes clears it. */
  changes: AppEventDraft.partial().refine(
    (changes) => Object.keys(changes).length > 0,
    "Change at least one field.",
  ),
});
export type UpdateCalendarEventInput = z.infer<typeof UpdateCalendarEventInput>;

export const RemoveCalendarEventInput = z.object({ ref: AppEventRef, scope });
export type RemoveCalendarEventInput = z.infer<typeof RemoveCalendarEventInput>;
