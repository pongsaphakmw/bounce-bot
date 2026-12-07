import { describe, expect, it } from "vitest";
import { allDayEvent, eventIds, placeEvents, timedEvent } from "./calendar.test-support.js";
import { calendarEventKey, placeCalendarEvents, timedEventsOn } from "./calendar-placement.js";

const place = (event: ReturnType<typeof timedEvent>, zone: string) => {
  const [placed] = placeEvents([event], zone);
  if (!placed) throw new Error("no event placed");
  return placed;
};

describe("placeCalendarEvents", () => {
  it("places an all-day event on its dates with an exclusive end, in any zone", () => {
    for (const zone of ["Asia/Bangkok", "America/Los_Angeles"]) {
      const placed = place(allDayEvent("a", "2026-03-10", "2026-03-13"), zone);
      expect([placed.first, placed.last, placed.allDayRow]).toEqual([
        "2026-03-10",
        "2026-03-12",
        true,
      ]);
    }
  });

  it("keeps a one-day all-day event on its day, in the multi-day area", () => {
    const placed = place(allDayEvent("a", "2026-03-10", "2026-03-11"), "UTC");
    expect([placed.first, placed.last, placed.allDayRow]).toEqual([
      "2026-03-10",
      "2026-03-10",
      true,
    ]);
  });

  it("puts a timed event on the days its start and end fall on in the display zone", () => {
    const event = timedEvent("a", "2026-06-01T22:00:00+07:00", "2026-06-02T02:00:00+07:00");
    const ahead = place(event, "Asia/Bangkok");
    expect([ahead.first, ahead.last, ahead.allDayRow]).toEqual(["2026-06-01", "2026-06-02", true]);
    const behind = place(event, "America/Los_Angeles");
    expect([behind.first, behind.last, behind.allDayRow]).toEqual([
      "2026-06-01",
      "2026-06-01",
      false,
    ]);
  });

  it("reads an event written in another zone in the display zone", () => {
    const event = timedEvent("a", "2026-06-02T01:00:00+09:00", "2026-06-02T02:00:00+09:00");
    expect(place(event, "Asia/Bangkok").first).toBe("2026-06-01");
    expect(place(event, "Asia/Tokyo").first).toBe("2026-06-02");
  });

  it("does not let an event that ends at midnight occupy the next day", () => {
    const placed = place(
      timedEvent("a", "2026-06-01T20:00:00+07:00", "2026-06-02T00:00:00+07:00"),
      "Asia/Bangkok",
    );
    expect([placed.first, placed.last, placed.allDayRow]).toEqual([
      "2026-06-01",
      "2026-06-01",
      false,
    ]);
    const wholeDay = place(
      timedEvent("b", "2026-06-02T00:00:00+07:00", "2026-06-03T00:00:00+07:00"),
      "Asia/Bangkok",
    );
    expect([wholeDay.first, wholeDay.last]).toEqual(["2026-06-02", "2026-06-02"]);
  });

  it.each([
    ["a zero-length", timedEvent("a", "2026-06-02T10:00:00Z", "2026-06-02T10:00:00Z")],
    ["an inverted", timedEvent("a", "2026-06-02T10:00:00Z", "2026-06-01T09:00:00Z")],
    ["a zero-length all-day", allDayEvent("a", "2026-06-02", "2026-06-02")],
    ["an inverted all-day", allDayEvent("a", "2026-06-02", "2026-05-30")],
  ])("occupies only the start day for %s event", (_name, event) => {
    const placed = place(event, "UTC");
    expect(placed.first).toBe("2026-06-02");
    expect(placed.last).toBe("2026-06-02");
  });

  it("places a skipped midnight's day without holding the event over into it", () => {
    const placed = place(
      timedEvent("a", "2026-03-07T22:00:00-05:00", "2026-03-08T05:00:00Z"),
      "America/Havana",
    );
    expect([placed.first, placed.last, placed.allDayRow]).toEqual([
      "2026-03-07",
      "2026-03-07",
      false,
    ]);
  });

  it("lays out anything with a timing, keyed however the caller says", () => {
    const draft = {
      id: "draft",
      timing: timedEvent("x", "2026-06-02T10:00:00Z", "2026-06-02T11:00:00Z").timing,
    };
    const [placed] = placeCalendarEvents([draft], "UTC", ({ id }) => id);
    expect([placed?.key, placed?.first]).toEqual(["draft", "2026-06-02"]);
  });

  it("tells one occurrence of a series from the next", () => {
    const base = timedEvent("series", "2026-06-02T10:00:00Z", "2026-06-02T11:00:00Z");
    const first = { ...base, ref: { ...base.ref, occurrenceStart: "2026-06-02T10:00:00Z" } };
    const second = { ...base, ref: { ...base.ref, occurrenceStart: "2026-06-09T10:00:00Z" } };
    expect(new Set([first, second, base].map(calendarEventKey)).size).toBe(3);
    const connector = {
      ...base,
      ref: {
        ...base.ref,
        calendar: { source: "connector" as const, connectorId: "c1", calendarId: "own" },
      },
    };
    expect(calendarEventKey(connector)).not.toBe(calendarEventKey(base));
  });
});

describe("timedEventsOn", () => {
  it("lists the single-day timed events of a day in start order", () => {
    const placed = placeEvents(
      [
        timedEvent("late", "2026-06-02T15:00:00Z", "2026-06-02T16:00:00Z"),
        timedEvent("tie-b", "2026-06-02T09:00:00Z", "2026-06-02T10:00:00Z"),
        timedEvent("tie-a", "2026-06-02T09:00:00Z", "2026-06-02T09:30:00Z"),
        timedEvent("other-day", "2026-06-03T09:00:00Z", "2026-06-03T10:00:00Z"),
        timedEvent("overnight", "2026-06-02T22:00:00Z", "2026-06-03T02:00:00Z"),
        allDayEvent("all-day", "2026-06-02", "2026-06-03"),
      ],
      "UTC",
    );
    expect(eventIds(timedEventsOn(placed, "2026-06-02"))).toEqual(["tie-a", "tie-b", "late"]);
  });
});
