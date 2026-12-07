import { describe, expect, it, vi } from "vitest";
import { CalendarService } from "./calendar-service.js";
import { calendarWindow, inCalendarWindow } from "./calendar-window.js";

const timed = (start: string, end: string, timeZone = "UTC") =>
  ({ allDay: false, start, end, timeZone }) as const;
const allDay = (start: string, end: string) => ({ allDay: true, start, end }) as const;

describe("calendarWindow", () => {
  it("starts and ends the days at the reader's midnights across a clock change", () => {
    // New York moves its clocks forward on 8 March 2026, so that day lasts 23 hours.
    const window = calendarWindow({
      from: "2026-03-08",
      to: "2026-03-09",
      timeZone: "America/New_York",
    });
    expect(window.start.toISOString()).toBe("2026-03-08T05:00:00.000Z");
    expect(window.end.toISOString()).toBe("2026-03-09T04:00:00.000Z");
    expect(inCalendarWindow(timed("2026-03-09T03:30:00Z", "2026-03-09T03:45:00Z"), window)).toBe(
      true,
    );
    expect(inCalendarWindow(timed("2026-03-09T04:00:00Z", "2026-03-09T04:30:00Z"), window)).toBe(
      false,
    );
  });

  it("starts a day whose midnight the clocks skip when they move on", () => {
    // Havana's clocks go from midnight straight to one on 8 March 2026.
    const window = calendarWindow({
      from: "2026-03-08",
      to: "2026-03-09",
      timeZone: "America/Havana",
    });
    expect(window.start.toISOString()).toBe("2026-03-08T05:00:00.000Z");
    expect(inCalendarWindow(timed("2026-03-08T04:30:00Z", "2026-03-08T05:00:00Z"), window)).toBe(
      false,
    );
    expect(inCalendarWindow(timed("2026-03-08T04:30:00Z", "2026-03-08T05:01:00Z"), window)).toBe(
      true,
    );
  });

  it("reads days fourteen hours ahead of UTC", () => {
    const window = calendarWindow({
      from: "2026-12-07",
      to: "2026-12-08",
      timeZone: "Pacific/Kiritimati",
    });
    expect(window.start.toISOString()).toBe("2026-12-06T10:00:00.000Z");
    expect(window.end.toISOString()).toBe("2026-12-07T10:00:00.000Z");
    expect(inCalendarWindow(timed("2026-12-06T09:00:00Z", "2026-12-06T10:00:00Z"), window)).toBe(
      false,
    );
    expect(inCalendarWindow(timed("2026-12-07T09:30:00Z", "2026-12-07T11:00:00Z"), window)).toBe(
      true,
    );
  });

  it.each(["Pacific/Kiritimati", "Pacific/Pago_Pago", "America/New_York"])(
    "keeps an all-day event on its own dates for a reader in %s",
    (timeZone) => {
      const event = allDay("2026-12-07", "2026-12-08");
      const day = (from: string, to: string) => calendarWindow({ from, to, timeZone });
      expect(inCalendarWindow(event, day("2026-12-07", "2026-12-08"))).toBe(true);
      expect(inCalendarWindow(event, day("2026-12-06", "2026-12-07"))).toBe(false);
      expect(inCalendarWindow(event, day("2026-12-08", "2026-12-09"))).toBe(false);
    },
  );
});

describe("CalendarService", () => {
  const actor = { spaceId: "space-1", userId: "user-1" };
  const service = () => {
    const calendarEvent = {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      deleteMany: vi.fn(),
    };
    const publishSpaceChange = vi.fn(async () => {});
    return {
      calendarEvent,
      publishSpaceChange,
      calendar: new CalendarService({
        prisma: { calendarEvent } as never,
        events: { publishSpaceChange },
      }),
    };
  };

  it("reads no own events when the reader shows only connected calendars", async () => {
    const { calendar, calendarEvent } = service();
    const read = await calendar.events(actor, {
      from: "2026-12-07",
      to: "2026-12-14",
      timeZone: "UTC",
      calendars: [{ source: "connector", connectorId: "connector-1", calendarId: "work" }],
    });
    expect(read).toEqual({ events: [], sources: [] });
    expect(calendarEvent.findMany).not.toHaveBeenCalled();
  });

  it("refuses a whole series of own events before touching storage", async () => {
    const { calendar, calendarEvent, publishSpaceChange } = service();
    await expect(
      calendar.removeEvent(actor, {
        ref: { calendar: { source: "own" }, eventId: "event-1" },
        scope: "series",
      }),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST", code: "calendar_unsupported" });
    for (const method of Object.values(calendarEvent)) expect(method).not.toHaveBeenCalled();
    expect(publishSpaceChange).not.toHaveBeenCalled();
  });
});
