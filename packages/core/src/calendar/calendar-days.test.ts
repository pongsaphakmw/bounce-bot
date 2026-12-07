import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { instantOfWallTime, zonedDateTime } from "../primitives/time.js";
import { localTime, zonedInstant } from "../primitives/time-zones.test-support.js";
import {
  addDays,
  addMonths,
  compareDays,
  dayKeyOf,
  daysBetween,
  monthGrid,
  weekRange,
} from "./calendar-days.js";

const instant = (value: string, zone: string) =>
  zonedDateTime(value, zone)?.getTime() ?? Number.NaN;

describe("dayKeyOf", () => {
  it("names the day an instant falls on in each zone", () => {
    const at = instant("2026-06-01T22:30:00Z", "UTC");
    expect(dayKeyOf(at, "Asia/Bangkok")).toBe("2026-06-02");
    expect(dayKeyOf(at, "UTC")).toBe("2026-06-01");
    expect(dayKeyOf(at, "America/Los_Angeles")).toBe("2026-06-01");
    expect(dayKeyOf(instant("2026-06-02T03:00:00Z", "UTC"), "America/Los_Angeles")).toBe(
      "2026-06-01",
    );
  });

  it("agrees with Intl at and around clock changes", () => {
    fc.assert(
      fc.property(zonedInstant, ({ timeZone, at }) => {
        const { year, month, day } = localTime(at, timeZone);
        const expected = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
        expect(dayKeyOf(at.getTime(), timeZone)).toBe(expected);
      }),
    );
  });

  it.each([
    ["America/New_York", "2026-03-08"],
    ["America/New_York", "2026-11-01"],
    ["Europe/Berlin", "2026-03-29"],
    ["Europe/Berlin", "2026-10-25"],
    ["America/Havana", "2026-03-08"],
    ["Asia/Beirut", "2026-10-25"],
  ])("neither skips nor repeats a day around the clock change in %s on %s", (zone, changeDay) => {
    for (let offset = -3; offset <= 3; offset++) {
      const day = addDays(changeDay, offset);
      const midnight = Date.parse(`${day}T00:00:00Z`);
      const noon = Date.parse(`${day}T12:00:00Z`);
      expect(dayKeyOf(instantOfWallTime(midnight, zone), zone)).toBe(day);
      expect(dayKeyOf(instantOfWallTime(noon, zone), zone)).toBe(day);
    }
  });
});

describe("day arithmetic", () => {
  it("steps across month and year ends and leap days", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2026-02-28", 1)).toBe("2026-03-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDays("2026-03-08", 0)).toBe("2026-03-08");
  });

  it("counts calendar days, not 24-hour spans, across a clock change", () => {
    expect(daysBetween("2026-03-07", "2026-03-09")).toBe(2);
    expect(daysBetween("2026-10-31", "2026-11-02")).toBe(2);
    expect(daysBetween("2026-03-09", "2026-03-07")).toBe(-2);
  });

  it("orders keys as text", () => {
    expect(compareDays("2026-02-09", "2026-10-01")).toBeLessThan(0);
    expect(compareDays("2026-02-09", "2026-02-09")).toBe(0);
    expect(compareDays("2027-01-01", "2026-12-31")).toBeGreaterThan(0);
  });

  it("moves a month and keeps to the last day of a shorter one", () => {
    expect(addMonths("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonths("2028-01-31", 1)).toBe("2028-02-29");
    expect(addMonths("2026-12-15", 1)).toBe("2027-01-15");
    expect(addMonths("2026-01-15", -1)).toBe("2025-12-15");
    expect(addMonths("2026-03-31", -13)).toBe("2025-02-28");
  });
});

describe("monthGrid", () => {
  it("starts a month that begins mid-week on the Sunday before", () => {
    const grid = monthGrid("2026-07-15");
    expect(grid.from).toBe("2026-06-28");
    expect(grid.to).toBe("2026-08-09");
    expect(grid.weeks[0]?.map(({ day, inMonth }) => [day, inMonth])).toEqual([
      ["2026-06-28", false],
      ["2026-06-29", false],
      ["2026-06-30", false],
      ["2026-07-01", true],
      ["2026-07-02", true],
      ["2026-07-03", true],
      ["2026-07-04", true],
    ]);
    expect(grid.weeks[5]?.[6]).toEqual({ day: "2026-08-08", inMonth: false });
  });

  it("starts the grid on the requested weekday", () => {
    expect(monthGrid("2026-07-15", 1).from).toBe("2026-06-29");
    expect(monthGrid("2026-07-15", 6).from).toBe("2026-06-27");
  });

  it("covers 42 days for a February that fits four weeks", () => {
    const grid = monthGrid("2026-02-10");
    expect(grid.from).toBe("2026-02-01");
    expect(grid.to).toBe("2026-03-15");
    expect(grid.weeks.flat().filter(({ inMonth }) => inMonth)).toHaveLength(28);
  });

  it("runs December into January", () => {
    const grid = monthGrid("2026-12-20");
    expect(grid.from).toBe("2026-11-29");
    expect(grid.to).toBe("2027-01-10");
    expect(grid.weeks[5]?.[0]).toEqual({ day: "2027-01-03", inMonth: false });
  });

  it.each([0, 1, 2, 3, 4, 5, 6])(
    "holds every day of every month with weeks starting on %i",
    (weekStart) => {
      for (const year of [2026, 2028]) {
        for (let month = 1; month <= 12; month++) {
          const key = `${year}-${String(month).padStart(2, "0")}-01`;
          const grid = monthGrid(key, weekStart);
          const days = grid.weeks.flat().map(({ day }) => day);
          expect(grid.weeks).toHaveLength(6);
          expect(days).toHaveLength(42);
          expect(daysBetween(grid.from, grid.to)).toBe(42);
          expect(new Date(`${grid.from}T00:00:00Z`).getUTCDay()).toBe(weekStart);
          expect(days.map((_day, index) => addDays(grid.from, index))).toEqual(days);
          const inMonth = grid.weeks.flat().filter((cell) => cell.inMonth);
          expect(inMonth).toHaveLength(daysBetween(key, addMonths(key, 1)));
        }
      }
    },
  );
});

describe("weekRange", () => {
  it("holds the seven days from the start of the week", () => {
    const week = weekRange("2026-03-11", 1);
    expect(week.from).toBe("2026-03-09");
    expect(week.to).toBe("2026-03-16");
    expect(week.days).toEqual([
      "2026-03-09",
      "2026-03-10",
      "2026-03-11",
      "2026-03-12",
      "2026-03-13",
      "2026-03-14",
      "2026-03-15",
    ]);
  });

  it("starts on a Sunday by default and steps by whole weeks", () => {
    expect(weekRange("2026-03-08").from).toBe("2026-03-08");
    expect(weekRange(addDays("2026-03-08", -7)).from).toBe("2026-03-01");
    expect(weekRange("2026-03-07").from).toBe("2026-03-01");
  });
});
