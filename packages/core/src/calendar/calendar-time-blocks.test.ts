import { describe, expect, it } from "vitest";
import { placeEvents, timedEvent } from "./calendar.test-support.js";
import { dayTimeBlocks } from "./calendar-time-blocks.js";

const MIN = 15;

const blocks = (
  events: ReturnType<typeof timedEvent>[],
  day: string,
  zone = "UTC",
  minDuration = MIN,
) => dayTimeBlocks(placeEvents(events, zone), day, minDuration);

const shape = (result: ReturnType<typeof blocks>) =>
  result.map(({ event, start, end, column, columns }) => [
    event.ref.eventId,
    start,
    end,
    column,
    columns,
  ]);

describe("dayTimeBlocks", () => {
  it("gives an event alone the full width, and events that only touch each other too", () => {
    const result = blocks(
      [
        timedEvent("a", "2026-06-02T09:00:00Z", "2026-06-02T10:00:00Z"),
        timedEvent("b", "2026-06-02T10:00:00Z", "2026-06-02T11:00:00Z"),
      ],
      "2026-06-02",
    );
    expect(shape(result)).toEqual([
      ["a", 540, 600, 0, 1],
      ["b", 600, 660, 0, 1],
    ]);
  });

  it("puts three mutually overlapping events side by side", () => {
    const result = blocks(
      [
        timedEvent("c", "2026-06-02T09:20:00Z", "2026-06-02T10:30:00Z"),
        timedEvent("a", "2026-06-02T09:00:00Z", "2026-06-02T10:00:00Z"),
        timedEvent("b", "2026-06-02T09:10:00Z", "2026-06-02T10:15:00Z"),
      ],
      "2026-06-02",
    );
    expect(
      result.map(({ event, column, columns }) => [event.ref.eventId, column, columns]),
    ).toEqual([
      ["a", 0, 3],
      ["b", 1, 3],
      ["c", 2, 3],
    ]);
  });

  it("puts the longer of two events that start together in the first column", () => {
    const result = blocks(
      [
        timedEvent("a", "2026-06-02T09:00:00Z", "2026-06-02T09:30:00Z"),
        timedEvent("b", "2026-06-02T09:00:00Z", "2026-06-02T11:00:00Z"),
      ],
      "2026-06-02",
    );
    expect(
      result.map(({ event, column, columns }) => [event.ref.eventId, column, columns]),
    ).toEqual([
      ["b", 0, 2],
      ["a", 1, 2],
    ]);
  });

  it("reuses a column in a chain where the first and last events do not overlap", () => {
    const result = blocks(
      [
        timedEvent("a", "2026-06-02T09:00:00Z", "2026-06-02T10:00:00Z"),
        timedEvent("b", "2026-06-02T09:30:00Z", "2026-06-02T11:00:00Z"),
        timedEvent("c", "2026-06-02T10:00:00Z", "2026-06-02T11:30:00Z"),
        timedEvent("later", "2026-06-02T13:00:00Z", "2026-06-02T14:00:00Z"),
      ],
      "2026-06-02",
    );
    expect(
      result.map(({ event, column, columns }) => [event.ref.eventId, column, columns]),
    ).toEqual([
      ["a", 0, 2],
      ["b", 1, 2],
      ["c", 0, 2],
      ["later", 0, 1],
    ]);
  });

  it("makes a very short event as tall as the minimum, and judges overlap on that height", () => {
    const result = blocks(
      [
        timedEvent("a", "2026-06-02T09:00:00Z", "2026-06-02T09:02:00Z"),
        timedEvent("b", "2026-06-02T09:10:00Z", "2026-06-02T09:10:00Z"),
        timedEvent("c", "2026-06-02T12:00:00Z", "2026-06-02T11:00:00Z"),
      ],
      "2026-06-02",
      "UTC",
      30,
    );
    expect(shape(result)).toEqual([
      ["a", 540, 570, 0, 2],
      ["b", 550, 580, 1, 2],
      ["c", 720, 750, 0, 1],
    ]);
  });

  it("lifts an event near midnight so its minimum height still fits, and stops at midnight", () => {
    const result = blocks(
      [
        timedEvent("late", "2026-06-02T23:55:00Z", "2026-06-02T23:58:00Z"),
        timedEvent("until-midnight", "2026-06-02T22:00:00Z", "2026-06-03T00:00:00Z"),
      ],
      "2026-06-02",
    );
    expect(shape(result)).toEqual([
      ["until-midnight", 1320, 1440, 0, 2],
      ["late", 1425, 1440, 1, 2],
    ]);
  });

  it("measures minutes on the display zone's wall clock", () => {
    const result = blocks(
      [timedEvent("a", "2026-06-02T02:30:00Z", "2026-06-02T03:30:00Z")],
      "2026-06-02",
      "Asia/Bangkok",
    );
    expect(shape(result)).toEqual([["a", 570, 630, 0, 1]]);
  });

  it("leaves out events of other days, multi-day events and all-day events", () => {
    const result = blocks(
      [
        timedEvent("other", "2026-06-03T09:00:00Z", "2026-06-03T10:00:00Z"),
        timedEvent("overnight", "2026-06-02T22:00:00Z", "2026-06-03T02:00:00Z"),
        {
          ...timedEvent("all-day", "", ""),
          timing: { allDay: true as const, start: "2026-06-02", end: "2026-06-03" },
        },
      ],
      "2026-06-02",
    );
    expect(result).toEqual([]);
  });

  describe("on days the clocks change", () => {
    it("ends at midnight an event that ends when a skipped midnight is over", () => {
      const result = blocks(
        [timedEvent("a", "2026-03-07T22:00:00-05:00", "2026-03-08T05:00:00Z")],
        "2026-03-07",
        "America/Havana",
      );
      expect(shape(result)).toEqual([["a", 1320, 1440, 0, 1]]);
    });

    it("reads the wall clock after a spring-forward gap", () => {
      const result = blocks(
        [timedEvent("a", "2026-03-08T01:30:00-05:00", "2026-03-08T03:30:00-04:00")],
        "2026-03-08",
        "America/New_York",
      );
      expect(shape(result)).toEqual([["a", 90, 210, 0, 1]]);
    });

    it("keeps an event whose end reads earlier than its start after a fall-back, at the minimum height", () => {
      const result = blocks(
        [timedEvent("a", "2026-11-01T01:30:00-04:00", "2026-11-01T01:15:00-05:00")],
        "2026-11-01",
        "America/New_York",
      );
      expect(shape(result)).toEqual([["a", 90, 105, 0, 1]]);
    });

    it("keeps a block that runs across the repeated hour", () => {
      const result = blocks(
        [timedEvent("a", "2026-11-01T00:30:00-04:00", "2026-11-01T03:00:00-05:00")],
        "2026-11-01",
        "America/New_York",
      );
      expect(shape(result)).toEqual([["a", 30, 180, 0, 1]]);
    });
  });
});
