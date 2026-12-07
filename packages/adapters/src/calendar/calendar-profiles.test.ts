import type { CalendarToolProfile } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import toolsList from "../providers/calendar/google-calendar/fixtures/tools-list.json" with {
  type: "json",
};
import { googleCalendarProfile } from "../providers/calendar/google-calendar/google-calendar-profile.js";
import {
  CALENDAR_PROFILES,
  matchCalendarProfile,
  matchedCalendarProfileId,
} from "./calendar-profiles.js";

const profile = (id: string, fits: boolean) =>
  ({ id, matches: () => fits }) as unknown as CalendarToolProfile;

describe("matchCalendarProfile", () => {
  it("knows the kinds of server the providers add, and no other", () => {
    expect(CALENDAR_PROFILES).toEqual([googleCalendarProfile]);
    expect(matchCalendarProfile([{ name: "list_events" }])).toBeUndefined();
  });

  it("names the profile a real tool list belongs to, as a probe stores it", () => {
    expect(matchedCalendarProfileId(toolsList)).toBe(googleCalendarProfile.id);
  });

  it("returns the first profile that fits", () => {
    const profiles = [profile("a", false), profile("b", true), profile("c", true)];
    expect(matchCalendarProfile([], profiles)?.id).toBe("b");
  });
});
