import { describe, expect, it } from "vitest";
import { allDayEvent, placeEvents, timedEvent } from "./calendar.test-support.js";
import { addDays } from "./calendar-days.js";
import { weekLanes } from "./calendar-lanes.js";
import { timedEventsOn } from "./calendar-placement.js";

const WEEK = "2026-03-08";

const lanesOf = (events: ReturnType<typeof allDayEvent>[], zone = "UTC") =>
  weekLanes(placeEvents(events, zone), WEEK);

const summary = (events: ReturnType<typeof allDayEvent>[]) =>
  lanesOf(events).segments.map(({ event, startColumn, endColumn, lane }) => [
    event.ref.eventId,
    startColumn,
    endColumn,
    lane,
  ]);

describe("weekLanes", () => {
  it("puts events that overlap on different lanes and lets a later one reuse a free lane", () => {
    const events = [
      allDayEvent("a", "2026-03-09", "2026-03-12"),
      allDayEvent("b", "2026-03-10", "2026-03-14"),
      allDayEvent("c", "2026-03-12", "2026-03-13"),
      allDayEvent("d", "2026-03-11", "2026-03-12"),
    ];
    expect(summary(events)).toEqual([
      ["a", 1, 3, 0],
      ["b", 2, 5, 1],
      ["d", 3, 3, 2],
      ["c", 4, 4, 0],
    ]);
    expect(lanesOf(events).laneCount).toBe(3);
  });

  it("clips an event to the week and says it continues on both sides", () => {
    const { segments } = lanesOf([allDayEvent("long", "2026-03-01", "2026-03-30")]);
    expect(segments).toEqual([
      expect.objectContaining({
        startColumn: 0,
        endColumn: 6,
        continuesBefore: true,
        continuesAfter: true,
        lane: 0,
      }),
    ]);
  });

  it("flags only the side an event runs over", () => {
    const { segments } = lanesOf([
      allDayEvent("in", "2026-03-04", "2026-03-10"),
      allDayEvent("out", "2026-03-13", "2026-03-20"),
    ]);
    expect(
      segments.map(({ continuesBefore, continuesAfter }) => [continuesBefore, continuesAfter]),
    ).toEqual([
      [true, false],
      [false, true],
    ]);
  });

  it("draws a timed event that crosses midnight, and not one inside a day", () => {
    const { segments } = lanesOf([
      timedEvent("overnight", "2026-03-10T22:00:00Z", "2026-03-11T02:00:00Z"),
      timedEvent("inside", "2026-03-10T10:00:00Z", "2026-03-10T11:00:00Z"),
    ]);
    expect(
      segments.map(({ event, startColumn, endColumn }) => [
        event.ref.eventId,
        startColumn,
        endColumn,
      ]),
    ).toEqual([["overnight", 2, 3]]);
  });

  it("leaves out an event outside the week, including one that only touches its edge", () => {
    const { segments, laneCount } = lanesOf([
      allDayEvent("before", "2026-03-01", "2026-03-08"),
      allDayEvent("after", "2026-03-15", "2026-03-17"),
    ]);
    expect(segments).toEqual([]);
    expect(laneCount).toBe(0);
  });

  it("orders by start, then longer first, then by event id, whatever order they arrive in", () => {
    const events = [
      allDayEvent("d", "2026-03-10", "2026-03-11"),
      allDayEvent("c", "2026-03-10", "2026-03-11"),
      allDayEvent("short", "2026-03-09", "2026-03-10"),
      allDayEvent("long", "2026-03-09", "2026-03-12"),
      allDayEvent("early", "2026-03-08", "2026-03-09"),
    ];
    const expected = ["early", "long", "short", "c", "d"];
    expect(summary(events).map(([id]) => id)).toEqual(expected);
    expect(summary([...events].reverse()).map(([id]) => id)).toEqual(expected);
    expect(summary([...events].reverse())).toEqual(summary(events));
  });

  it("clips an event that runs for thousands of years to the week", () => {
    const { segments } = lanesOf([allDayEvent("always", "0001-01-01", "9999-12-31")]);
    expect(segments).toHaveLength(1);
  });

  it("shows each event on a day exactly once, in the multi-day area or the day's own list", () => {
    const placed = placeEvents(
      [
        allDayEvent("holiday", "2026-03-10", "2026-03-11"),
        allDayEvent("trip", "2026-03-06", "2026-03-11"),
        timedEvent("meeting", "2026-03-10T09:00:00Z", "2026-03-10T10:00:00Z"),
        timedEvent("midnight", "2026-03-11T00:00:00Z", "2026-03-11T01:00:00Z"),
        timedEvent("overnight", "2026-03-10T22:00:00Z", "2026-03-11T02:00:00Z"),
        timedEvent("backwards", "2026-03-12T10:00:00Z", "2026-03-11T10:00:00Z"),
        timedEvent("empty", "2026-03-12T10:00:00Z", "2026-03-12T10:00:00Z"),
      ],
      "UTC",
    );
    const { segments } = weekLanes(placed, WEEK);
    for (let column = 0; column < 7; column++) {
      const day = addDays(WEEK, column);
      const shown = [
        ...segments
          .filter((segment) => segment.startColumn <= column && column <= segment.endColumn)
          .map(({ event }) => event.ref.eventId),
        ...timedEventsOn(placed, day).map((event) => event.ref.eventId),
      ].sort();
      const expected = placed
        .filter((item) => item.first <= day && day <= item.last)
        .map((item) => item.event.ref.eventId)
        .sort();
      expect(shown).toEqual(expected);
    }
  });
});
