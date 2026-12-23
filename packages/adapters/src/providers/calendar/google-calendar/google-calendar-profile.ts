import type {
  CalendarToolFailure,
  CalendarToolProfile,
  McpOwnerCallOutcome,
  ProfileEvent,
  ProfileResult,
} from "@rakazo/adapter-kit";
import type { AppEventDraft } from "@rakazo/contracts";
import { wallClock } from "@rakazo/core";
import { timeArguments, toProfileEvent } from "./google-calendar-events.js";
import { createdEventOutcome } from "./google-calendar-outcome.js";
import { createdEventReadBack } from "./google-calendar-read-back.js";
import {
  answeredResult,
  CalendarsPage,
  EventsPage,
  readCalendar,
  readEvent,
  readResult,
  WireEvent,
} from "./google-calendar-results.js";
import { callTool, EVENT_NOTIFICATION_LEVEL, hasEveryTool } from "./google-calendar-tools.js";

/** The server's own largest page. */
const PAGE_SIZE = 250;
const MAX_EVENTS = 500;
const MAX_EVENT_PAGES = 10;
const MAX_CALENDAR_PAGES = 5;
const WRITABLE_ROLES = new Set(["owner", "writer"]);

const UNREADABLE_READ: ProfileResult<never> = { ok: false, failure: { reason: "failed" } };
const INVALID: ProfileResult<never> = { ok: false, failure: { reason: "invalid" } };

/** A write the server answered without an event this profile can read: it may have happened. */
const UNREADABLE_WRITE: CalendarToolFailure = {
  reason: "transport",
  outcome: {
    status: "uncertain",
    message: "The server answered without an event this profile can read.",
  },
};

/** An event written by a tool, read from its answer. `zone` reads a time the answer gives none. */
function writtenEvent(outcome: McpOwnerCallOutcome, zone: string): ProfileResult<ProfileEvent> {
  const answered = answeredResult(outcome);
  if (!answered.ok) return answered;
  const wire = readResult(answered.data, WireEvent);
  const event = wire && toProfileEvent(wire, { fallback: zone });
  return event ? { ok: true, data: event } : { ok: false, failure: UNREADABLE_WRITE };
}

/** A written event's zone when the draft names none: UTC, which only labels the instants. */
function zoneOf(timing: AppEventDraft["timing"] | undefined): string {
  return timing && !timing.allDay ? timing.timeZone : "UTC";
}

/**
 * Google's calendar tools, as the public tool list describes them (nine tools, of which the
 * profile calls five). Times go out as local time with no offset beside a top-level `timeZone`,
 * the format the tools' own descriptions ask for. Nothing here was run against an account.
 */
export const googleCalendarProfile: CalendarToolProfile = {
  id: "google-calendar",
  matches: hasEveryTool,
  readBacks: { create_event: createdEventReadBack },
  outcomes: { create_event: createdEventOutcome },
  // An event instance has its own id beside `recurringEventId`, but the tool list does not say
  // whether the list expands a series or what an update does to an instance id.
  supports: { recurrence: false, editOccurrence: false, removeSeries: false },

  async listCalendars(call) {
    const calendars: Array<{ calendarId: string; name: string }> = [];
    const tokens = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 1; page <= MAX_CALENDAR_PAGES; page += 1) {
      const answered = answeredResult(
        await callTool(call, "list_calendars", { pageSize: PAGE_SIZE, pageToken }),
      );
      if (!answered.ok) return answered;
      const data = readResult(answered.data, CalendarsPage);
      if (!data) return UNREADABLE_READ;
      for (const item of data.calendars) {
        const calendar = readCalendar(item);
        if (calendar)
          calendars.push({ calendarId: calendar.id, name: calendar.summary || calendar.id });
      }
      if (!data.nextPageToken || tokens.has(data.nextPageToken)) break;
      tokens.add(data.nextPageToken);
      pageToken = data.nextPageToken;
    }
    return { ok: true, data: calendars };
  },

  async listEvents(call, { calendarId, from, to, timeZone }) {
    const start = new Date(from);
    const end = new Date(to);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return INVALID;
    const window = {
      calendarId,
      startTime: wallClock(start, timeZone),
      endTime: wallClock(end, timeZone),
      timeZone,
      orderBy: "startTime",
      pageSize: PAGE_SIZE,
    };
    const events: ProfileEvent[] = [];
    const tokens = new Set<string>();
    let pageToken: string | undefined;
    let accessRole: string | undefined;
    let calendarZone: string | undefined;
    let fetched = 0;
    let truncated = false;
    for (let page = 1; ; page += 1) {
      const answered = answeredResult(
        await callTool(call, "list_events", { ...window, pageToken }),
      );
      if (!answered.ok) return answered;
      const data = readResult(answered.data, EventsPage);
      if (!data) return UNREADABLE_READ;
      accessRole ??= data.accessRole;
      calendarZone ??= data.timeZone;
      fetched += data.events.length;
      for (const item of data.events) {
        const wire = readEvent(item);
        const event = wire && toProfileEvent(wire, { calendar: calendarZone, fallback: timeZone });
        if (event) events.push(event);
      }
      const next = data.nextPageToken;
      if (!next) break;
      if (fetched >= MAX_EVENTS || page >= MAX_EVENT_PAGES || tokens.has(next)) {
        truncated = true;
        break;
      }
      tokens.add(next);
      pageToken = next;
    }
    const writable = accessRole === undefined ? undefined : WRITABLE_ROLES.has(accessRole);
    return { ok: true, data: { events, truncated, writable } };
  },

  async createEvent(call, { calendarId, event }) {
    const { title, timing, location, notes } = event;
    const time = timeArguments(timing);
    const outcome = await callTool(call, "create_event", {
      calendarId,
      summary: title,
      ...time,
      allDay: time.allDay || undefined,
      location: location || undefined,
      description: notes || undefined,
      notificationLevel: EVENT_NOTIFICATION_LEVEL,
    });
    return writtenEvent(outcome, zoneOf(timing));
  },

  async updateEvent(call, { calendarId, eventId, changes }) {
    const { title, timing, location, notes } = changes;
    const outcome = await callTool(call, "update_event", {
      eventId,
      calendarId,
      summary: title,
      location,
      description: notes,
      ...(timing && timeArguments(timing)),
      notificationLevel: EVENT_NOTIFICATION_LEVEL,
    });
    return writtenEvent(outcome, zoneOf(timing));
  },

  async removeEvent(call, { calendarId, eventId }) {
    const answered = answeredResult(
      await callTool(call, "delete_event", {
        eventId,
        calendarId,
        notificationLevel: EVENT_NOTIFICATION_LEVEL,
      }),
    );
    return answered.ok ? { ok: true, data: undefined } : answered;
  },
};
