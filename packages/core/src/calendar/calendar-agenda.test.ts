import { describe, expect, it } from "vitest";
import { allDayEvent, placeEvents, timedEvent } from "./calendar.test-support.js";
import { agendaGroups } from "./calendar-agenda.js";

const agenda = (events: ReturnType<typeof timedEvent>[], from: string, to: string, zone = "UTC") =>
  agendaGroups(placeEvents(events, zone), from, to).map(({ day, items }) => [
    day,
    items.map(({ event }) => event.ref.eventId),
  ]);

describe("agendaGroups", () => {
  it("lists a multi-day event under each of its days inside the range, and skips empty days", () => {
    const events = [
      allDayEvent("trip", "2026-06-03", "2026-06-06"),
      timedEvent("meeting", "2026-06-08T09:00:00Z", "2026-06-08T10:00:00Z"),
    ];
    expect(agenda(events, "2026-06-01", "2026-06-10")).toEqual([
      ["2026-06-03", ["trip"]],
      ["2026-06-04", ["trip"]],
      ["2026-06-05", ["trip"]],
      ["2026-06-08", ["meeting"]],
    ]);
  });

  it("holds an event to the range, whether it starts before it or ends after it", () => {
    const events = [
      allDayEvent("before", "2026-05-29", "2026-06-03"),
      allDayEvent("after", "2026-06-09", "2026-06-20"),
      allDayEvent("outside", "2026-07-01", "2026-07-03"),
    ];
    expect(agenda(events, "2026-06-01", "2026-06-11")).toEqual([
      ["2026-06-01", ["before"]],
      ["2026-06-02", ["before"]],
      ["2026-06-09", ["after"]],
      ["2026-06-10", ["after"]],
    ]);
    expect(agenda(events, "2026-06-05", "2026-06-05")).toEqual([]);
  });

  it("says where an item continues from or to", () => {
    const groups = agendaGroups(
      placeEvents([allDayEvent("trip", "2026-06-03", "2026-06-06")], "UTC"),
      "2026-06-01",
      "2026-06-10",
    );
    expect(
      groups.map(({ day, items }) => [
        day,
        ...items.map(({ continuesBefore, continuesAfter }) => [continuesBefore, continuesAfter]),
      ]),
    ).toEqual([
      ["2026-06-03", [false, true]],
      ["2026-06-04", [true, true]],
      ["2026-06-05", [true, false]],
    ]);
  });

  it("orders a day's items all-day first, then by start, then by event id", () => {
    const events = [
      timedEvent("late", "2026-06-02T15:00:00Z", "2026-06-02T16:00:00Z"),
      timedEvent("tie-b", "2026-06-02T09:00:00Z", "2026-06-02T10:00:00Z"),
      allDayEvent("holiday-b", "2026-06-02", "2026-06-03"),
      timedEvent("tie-a", "2026-06-02T09:00:00Z", "2026-06-02T09:30:00Z"),
      allDayEvent("holiday-a", "2026-06-02", "2026-06-03"),
      timedEvent("overnight", "2026-06-01T22:00:00Z", "2026-06-02T08:00:00Z"),
    ];
    const expected = [
      ["2026-06-01", ["overnight"]],
      ["2026-06-02", ["holiday-a", "holiday-b", "overnight", "tie-a", "tie-b", "late"]],
    ];
    expect(agenda(events, "2026-06-01", "2026-06-03")).toEqual(expected);
    expect(agenda([...events].reverse(), "2026-06-01", "2026-06-03")).toEqual(expected);
  });

  it("groups by the day in the display zone", () => {
    const events = [timedEvent("a", "2026-06-02T20:00:00Z", "2026-06-02T21:00:00Z")];
    expect(agenda(events, "2026-06-01", "2026-06-05", "Asia/Bangkok")).toEqual([
      ["2026-06-03", ["a"]],
    ]);
  });

  it("clips an event that runs for thousands of years to the range", () => {
    expect(
      agenda([allDayEvent("always", "0001-01-01", "9999-12-31")], "2026-06-01", "2026-06-03"),
    ).toEqual([
      ["2026-06-01", ["always"]],
      ["2026-06-02", ["always"]],
    ]);
  });
});
