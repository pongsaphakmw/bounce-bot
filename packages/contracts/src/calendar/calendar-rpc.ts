import { oc } from "@orpc/contract";
import * as z from "zod";
import {
  AppCalendarEvent,
  CalendarEventsInput,
  CalendarEventsOutput,
  CalendarSourcesInput,
  CalendarSourcesOutput,
  CreateCalendarEventInput,
  RemoveCalendarEventInput,
  UpdateCalendarEventInput,
} from "./calendar.js";

/** Flat on purpose: the web app re-reads a procedure by the last two parts of its path. */
export const calendarRpc = {
  calendar: {
    sources: oc.input(CalendarSourcesInput).output(CalendarSourcesOutput),
    events: oc.input(CalendarEventsInput).output(CalendarEventsOutput),
    createEvent: oc.input(CreateCalendarEventInput).output(AppCalendarEvent),
    updateEvent: oc.input(UpdateCalendarEventInput).output(AppCalendarEvent),
    removeEvent: oc.input(RemoveCalendarEventInput).output(z.object({ ok: z.literal(true) })),
  },
};
