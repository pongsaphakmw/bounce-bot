import { describe, expect, it } from "vitest";
import {
  AppCalendarEvent,
  AppCalendarRef,
  AppCalendarSummary,
  AppEventDraft,
  CalendarEventsInput,
  UpdateCalendarEventInput,
} from "./calendar.js";

const connector = { source: "connector", connectorId: "server-1", calendarId: "work" } as const;
const timed = {
  allDay: false,
  start: "2026-03-01T09:00:00+07:00",
  end: "2026-03-01T10:00:00+07:00",
  timeZone: "Asia/Bangkok",
} as const;

describe("calendar refs", () => {
  it("names a connector's calendar and refuses a partial or padded ref", () => {
    expect(AppCalendarRef.safeParse({ source: "own" }).success).toBe(true);
    expect(AppCalendarRef.safeParse(connector).success).toBe(true);
    expect(AppCalendarRef.safeParse({ source: "connector", connectorId: "server-1" }).success).toBe(
      false,
    );
    expect(AppCalendarRef.safeParse({ source: "own", calendarId: "work" }).success).toBe(false);
  });
});

describe("event timing", () => {
  const draft = (timing: unknown) => AppEventDraft.safeParse({ title: "Lunch", timing });

  it("ends an all-day event on the day after its last day", () => {
    const allDay = { allDay: true, start: "2026-03-01", end: "2026-03-02" };
    expect(draft(allDay).success).toBe(true);
    expect(draft({ ...allDay, end: "2026-03-01" }).success).toBe(false);
  });

  it("ends a timed event after it starts, in a known zone", () => {
    expect(draft(timed).success).toBe(true);
    expect(draft({ ...timed, end: timed.start }).success).toBe(false);
    expect(draft({ ...timed, timeZone: "Mars/Olympus" }).success).toBe(false);
  });

  it("lets a read event be empty in length, which a draft is not", () => {
    const event = {
      ref: { calendar: connector, eventId: "e1" },
      title: "",
      timing: { ...timed, end: timed.start },
      editable: false,
    };
    expect(AppCalendarEvent.safeParse(event).success).toBe(true);
  });
});

describe("events range", () => {
  const range = (to: string, extra: object = {}) =>
    CalendarEventsInput.safeParse({ from: "2026-03-01", to, timeZone: "Asia/Bangkok", ...extra });

  it("takes 1 to 42 days, the last day exclusive", () => {
    expect(range("2026-03-02").success).toBe(true);
    expect(range("2026-04-12").success).toBe(true);
    expect(range("2026-04-13").success).toBe(false);
    expect(range("2026-03-01").success).toBe(false);
  });

  it("takes at most 50 calendars", () => {
    expect(range("2026-03-02", { calendars: Array(50).fill(connector) }).success).toBe(true);
    expect(range("2026-03-02", { calendars: Array(51).fill(connector) }).success).toBe(false);
  });
});

describe("calendar writes", () => {
  it("changes only the fields sent and refuses an empty change", () => {
    const update = (changes: unknown) =>
      UpdateCalendarEventInput.safeParse({
        ref: { calendar: { source: "own" }, eventId: "e1" },
        scope: "this",
        changes,
      });
    expect(update({ location: "" }).success).toBe(true);
    expect(update({}).success).toBe(false);
  });

  it("leaves writable open until a read of the calendar's events settles it", () => {
    const summary = {
      ref: connector,
      name: "Work",
      writable: null,
      defaultVisible: true,
      supports: { recurrence: false, editOccurrence: false, removeSeries: false },
    };
    expect(AppCalendarSummary.safeParse(summary).success).toBe(true);
  });
});
